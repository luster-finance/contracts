import {
  ComputeBudgetProgram,
  Connection,
  type Keypair,
  sendAndConfirmTransaction,
  Transaction,
  type TransactionInstruction,
} from '@solana/web3.js';
import assert from 'node:assert/strict';
import { gachaProgram, initializeInventory, readPool, seedInstruction } from '../client/gacha.mjs';
import { type Approval, MAX_POOL_COST, sol, verify } from './deploy-gacha.ts';

const BATCH = 5;
const TRANSACTION_FEE = 5_000;
const POOL_BYTES = 3_294;
const COLLECTION_BYTES = 49;
const COIN_BYTES = 75;
/** Metaplex Core keeps this fee for each created asset. */
const CORE_FEE = 1_500_000;

type Metadata = { name: string; uri: string };
export interface PoolPlan {
  collection: Metadata;
  coins: (Metadata & { serial: number; metadataSha256: string })[];
}

/** The cost of the whole plan and of what is missing after `seeded` coins. No pool exists at null. */
export function poolCost(plan: PoolPlan, seeded: number | null, rent: (bytes: number) => number) {
  const size = ({ name, uri }: Metadata) => Buffer.byteLength(name) + Buffer.byteLength(uri);
  const coins = (from: number) =>
    plan.coins.slice(from).reduce((sum, coin) => sum + rent(COIN_BYTES + size(coin)) + CORE_FEE, 0) +
    Math.ceil((plan.coins.length - from) / BATCH) * TRANSACTION_FEE;
  const pool = rent(POOL_BYTES) + rent(COLLECTION_BYTES + size(plan.collection)) + TRANSACTION_FEE;
  return { total: pool + coins(0), remaining: seeded === null ? pool + coins(0) : coins(seeded) };
}

/** Every transaction for the pool goes through here: it needs the handover, the approved bytes and the budget. */
async function approve(approval: Approval, admin: Keypair, plan: PoolPlan) {
  assert.ok(admin.publicKey.equals(approval.admin), 'The payer is not the approved admin');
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
