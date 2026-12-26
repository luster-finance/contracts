import {
  ComputeBudgetProgram,
  Connection,
  type Keypair,
  type PublicKey,
  sendAndConfirmTransaction,
  Transaction,
  type TransactionInstruction,
} from '@solana/web3.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  appendInventoryHash,
  gachaProgram,
  initializeInventory,
  readPool,
  seedInstruction,
} from '../client/gacha.mjs';
import { type Approval, MAX_POOL_COST, sol, verify } from './deploy-gacha.ts';

const BATCH = 5;
const TRANSACTION_FEE = 5_000;
const POOL_BYTES = 3_294;
const COLLECTION_BYTES = 49;
const COIN_BYTES = 75;
/** More than the journal of a full pool needs: 101 signatures of up to 88 characters with their keys. */
const JOURNAL_BYTES = 16_384;
/** Metaplex Core keeps this fee for each created asset. */
const CORE_FEE = 1_500_000;

type Metadata = { name: string; uri: string };
export interface PoolPlan {
  collection: Metadata;
  coins: (Metadata & { serial: number; metadataSha256: string })[];
  /** The approved hash over every coin, in hex. */
  inventoryHash: string;
}

export const inventoryHash = (coins: PoolPlan['coins']) =>
  coins
    .reduce<Uint8Array>(
      (root, { serial, metadataSha256 }) =>
        appendInventoryHash(root, serial, Buffer.from(metadataSha256, 'hex')),
      Buffer.alloc(32),
    )
    .toHex();

/** Compare the coins with the approved hash. It needs no network. */
export const checkInventory = (plan: PoolPlan) =>
  assert.equal(
    inventoryHash(plan.coins),
    plan.inventoryHash,
    'The metadata is not the approved inventory. Nothing was sent',
  );

function readJournal(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  try {
    const saved: unknown = JSON.parse(readFileSync(path, 'utf8'));
    assert.ok(saved && typeof saved === 'object' && !Array.isArray(saved), 'It is not a JSON object');
    return saved as Record<string, string>;
  } catch (error) {
    throw new Error(
      `Cannot read the creation signatures in ${path}: ${error}. Nothing was sent. Move this file to another folder, keep it and run the command again. seed reads the missing signatures from the chain when it writes the public record. If the RPC no longer has those transactions, seed stops there, and only the file that you kept can have the signatures`,
    );
  }
}

/**
 * Open the operator's record of the creation signatures. Each cluster and program has its own coins, so each pair has
 * its own file, and the signatures of another deployment are never read. Only a command that sends may open it, because
 * opening checks that the folder can be written to. The record itself stays as it is until `save`.
 */
export function openMintJournal(directory: string, genesisHash: string, program: PublicKey) {
  const path = join(directory, 'inventory-mints', `${genesisHash}-${program.toBase58()}.json`);
  const signatures = readJournal(path);
  const save = () => {
    writeFileSync(path + '.tmp', JSON.stringify(signatures, null, 2));
    renameSync(path + '.tmp', path);
  };
  // Before anything is sent, because a signature that cannot be saved is noticed too late. Another command may use the
  // record or its .tmp file at the same time, so the trial file belongs to this process alone.
  const trial = `${path}.${process.pid}.trial`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    try {
      writeFileSync(trial, ' '.repeat(JOURNAL_BYTES));
    } finally {
      rmSync(trial, { force: true });
    }
  } catch (error) {
    throw new Error(
      `Cannot save the creation signatures: ${error}. Nothing was sent. Make ${dirname(path)} a writable folder with free space and run the command again`,
    );
  }
  return { signatures, save };
}

/** The cost of the whole plan and of what is missing after `seeded` coins. No pool exists at null. */
export function poolCost(
  plan: Omit<PoolPlan, 'inventoryHash'>,
  seeded: number | null,
  rent: (bytes: number) => number,
) {
  const size = ({ name, uri }: Metadata) => Buffer.byteLength(name) + Buffer.byteLength(uri);
  const coins = (from: number) =>
    plan.coins.slice(from).reduce((sum, coin) => sum + rent(COIN_BYTES + size(coin)) + CORE_FEE, 0) +
    Math.ceil((plan.coins.length - from) / BATCH) * TRANSACTION_FEE;
  const pool = rent(POOL_BYTES) + rent(COLLECTION_BYTES + size(plan.collection)) + TRANSACTION_FEE;
  return { total: pool + coins(0), remaining: seeded === null ? pool + coins(0) : coins(seeded) };
}

/** Every transaction for the pool goes through here: the approved coins and program, the handover and the budget. */
async function approve(approval: Approval, admin: Keypair, plan: PoolPlan) {
  assert.ok(admin.publicKey.equals(approval.admin), 'The payer is not the approved admin');
  checkInventory(plan);
  await verify(approval, gachaProgram);
  const connection = new Connection(approval.rpc, 'confirmed');
  const [empty, byte] = await Promise.all(
    [0, 1].map((bytes) => connection.getMinimumBalanceForRentExemption(bytes)),
  );
  const pool = await readPool(connection);
  const { total, remaining } = poolCost(
    plan,
    pool?.seeded ?? null,
    (bytes) => empty + bytes * (byte - empty),
  );
  const balance = await connection.getBalance(approval.admin);
  console.log(
    'Pool and coins',
    sol(total),
    'of which',
    sol(remaining),
    'remain. The payer holds',
    sol(balance),
  );
  assert.ok(total <= MAX_POOL_COST, `The pool would cost more than ${sol(MAX_POOL_COST)}. Nothing was sent`);
  assert.ok(balance > remaining, 'The payer cannot cover the pool. Nothing was sent');
  const send = (...instructions: TransactionInstruction[]) =>
    sendAndConfirmTransaction(
      connection,
      new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 900_000 }), ...instructions),
      [admin],
      { commitment: 'confirmed', preflightCommitment: 'confirmed' },
    );
  const reportSpending = async () =>
    console.log('Spent', sol(balance - (await connection.getBalance(approval.admin))));
  return { connection, pool, send, reportSpending };
}

/** Create the pool once. It returns null when the pool exists. */
export async function createPool(approval: Approval, admin: Keypair, plan: PoolPlan) {
  const { connection, pool, send, reportSpending } = await approve(approval, admin, plan);
  if (pool) return null;
  const signature = await send(await initializeInventory(connection, admin.publicKey));
  await reportSpending();
  return signature;
}

/** Mint the coins that the pool does not have yet. */
export async function seedCoins(
  approval: Approval,
  admin: Keypair,
  plan: PoolPlan,
  minted: (serials: number[], signature: string) => void,
) {
  const { connection, pool, send, reportSpending } = await approve(approval, admin, plan);
  assert.ok(pool, 'The pool does not exist. Run initialize first');
  for (let start = pool.seeded; start < plan.coins.length; start += BATCH) {
    const batch = plan.coins.slice(start, start + BATCH);
    const instructions = batch.map(({ serial, name, metadataSha256 }) =>
      seedInstruction(connection, admin.publicKey, serial, name, Buffer.from(metadataSha256, 'hex')),
    );
    const signature = await send(...(await Promise.all(instructions)));
    minted(
      batch.map(({ serial }) => serial),
      signature,
    );
  }
  await reportSpending();
}
