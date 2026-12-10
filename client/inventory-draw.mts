import type { InventoryDraw } from './types/inventory_draw';
import type { SignedQuote } from './coin-nft.mjs';
import { type IdlAccounts, Program } from '@anchor-lang/core';
import { sha256 } from '@noble/hashes/sha256';
import { Buffer } from 'buffer';
import {
  type Connection,
  Ed25519Program,
  PublicKey,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
} from '@solana/web3.js';
import {
  associatedTokenAddress,
  coreProgram,
  decodeQuote,
  encodeQuote,
  nativeMint,
  paidConfigAddress,
} from './coin-nft.mjs';
import idl from './idl/inventory_draw.json' with { type: 'json' };

export const inventoryProgram = new PublicKey(idl.address);
export const oraoProgram = new PublicKey('VRFzZoJdhFWL8rkvu87LpKM3RbcVezpMEc6X5GVDr7y');
type Bytes = string | Uint8Array | number[];
const bytes = (value: Bytes) => (typeof value === 'string' ? Buffer.from(value) : Buffer.from(value));
const pda = (program: PublicKey, ...seeds: Uint8Array[]) =>
  PublicKey.findProgramAddressSync(seeds, program)[0];
export const poolAddress = pda(inventoryProgram, bytes('pool'));
export const collectionAddress = pda(inventoryProgram, bytes('collection'));
export const oracleNetwork = pda(oraoProgram, bytes('orao-vrf-network-configuration'));
export const inventorySize = 100;
const program = (connection: Connection) => new Program<InventoryDraw>(idl, { connection });
export const digest = (...parts: Bytes[]) => Buffer.from(sha256(Buffer.concat(parts.map(bytes))));

export function assetAddress(serial: number) {
  if (!Number.isInteger(serial) || serial < 1 || serial > inventorySize)
    throw new RangeError('Invalid inventory serial');
  return pda(inventoryProgram, bytes('coin'), bytes([serial]));
}

export function receiptAddress(buyer: PublicKey, requestId: Uint8Array) {
  if (!(requestId instanceof Uint8Array) || requestId.length !== 16)
    throw new RangeError('Expected 16 request bytes');
  return pda(inventoryProgram, bytes('request'), buyer.toBuffer(), requestId);
}

export function oracleAddress(root: Uint8Array | number[], receipt: PublicKey) {
  const seed = digest('luster-v3/request', root, receipt.toBuffer());
  return { seed, randomness: pda(oraoProgram, bytes('orao-vrf-randomness-request'), seed) };
}

export function appendInventoryHash(root: Uint8Array | number[], serial: number, metadataHash: Uint8Array) {
  return digest('luster-v3/inventory', root, [serial], assetAddress(serial).toBytes(), metadataHash);
}

export function selectSerial(
  output: Uint8Array,
  available: bigint | IdlAccounts<InventoryDraw>['pool']['available'],
) {
  const mask = BigInt(available.toString());
  const live = Array.from({ length: inventorySize }, (_, i) => i + 1).filter(
    (i) => (mask & (1n << BigInt(i - 1))) !== 0n,
  );
  if (!live.length) throw new RangeError('No available inventory');
  const threshold = 2 ** 32 % live.length;
  for (let round = 0; ; round++) {
    const counter = Buffer.alloc(4);
    counter.writeUInt32LE(round);
    const hash = digest('luster-v3/select', output, counter);
    for (let i = 0; i < 32; i += 4) {
      const value = hash.readUInt32LE(i);
      if (value >= threshold) return live[value % live.length];
    }
  }
}

export function encodeInventoryQuote(fields: Parameters<typeof encodeQuote>[0]) {
  const quote = encodeQuote(fields);
  inventoryProgram.toBuffer().copy(quote, 8);
  return quote;
}

const le64 = (n: bigint) => {
  const encoded = Buffer.alloc(8);
  encoded.writeBigUInt64LE(n);
  return encoded;
};

export const machineAddress = (id: bigint) => pda(inventoryProgram, bytes('machine'), le64(id));
export function machinePrize(pool: PublicKey, tier: number, position: number) {
  if (
    !Number.isInteger(tier) ||
    tier < 0 ||
    tier >= 4 ||
    !Number.isInteger(position) ||
    position < 0 ||
    position >= 128
  )
    throw new RangeError('Invalid prize slot');
  return pda(inventoryProgram, bytes('prize'), pool.toBytes(), bytes([tier]), bytes([position]));
}
export function machineTicket(pool: PublicKey, buyer: PublicKey, id: Uint8Array) {
  if (id.length !== 16) throw new RangeError('Expected 16 request bytes');
  return pda(inventoryProgram, bytes('ticket'), pool.toBytes(), buyer.toBytes(), id);
}
export function machineOracle(receipt: PublicKey, version: bigint) {
  const seed = digest('luster-machine/v1/request', receipt.toBytes(), le64(version));
  return { seed, randomness: pda(oraoProgram, bytes('orao-vrf-randomness-request'), seed) };
}

export function encodeBuybackOffer(
  receipt: PublicKey,
  ticket: Pick<IdlAccounts<InventoryDraw>['ticket'], 'pool' | 'buyer' | 'asset' | 'buybackAmount'>,
  currencyMint: PublicKey,
  expiresSlot: bigint,
) {
  return digest(
    'luster-machine/v1/buyback',
    inventoryProgram.toBytes(),
    ticket.pool.toBytes(),
    receipt.toBytes(),
    ticket.buyer.toBytes(),
    ticket.asset.toBytes(),
    currencyMint.toBytes(),
    le64(BigInt(ticket.buybackAmount.toString())),
    le64(expiresSlot),
  );
}
export function encodeMachineQuote(
  pool: PublicKey,
  state: Pick<IdlAccounts<InventoryDraw>['machine'], 'version' | 'currencyMint' | 'decimals' | 'price'>,
  fields: Omit<Parameters<typeof encodeQuote>[0], 'treasury' | 'requestId'> & { requestId: Uint8Array },
) {
  const treasury = machineTicket(pool, fields.buyer, fields.requestId);
  const commitment = digest(
    'luster-machine/v1/quote',
    pool.toBytes(),
    fields.requestId,
    le64(BigInt(state.version.toString())),
    state.currencyMint.toBytes(),
    [state.decimals],
    le64(BigInt(state.price.toString())),
  );
  return encodeInventoryQuote({ ...fields, treasury, requestId: commitment.subarray(0, 16) });
}

/** Replay the two independent rejection samples using the receipt's pre-draw inventory. */
export function replayMachineDraw(
  output: Uint8Array,
  ticket: Pick<IdlAccounts<InventoryDraw>['ticket'], 'availableBefore' | 'weights'>,
) {
  if (output.length !== 64) throw new RangeError('Expected 64 ORAO bytes');
  const sample = (domain: string, bound: number) => {
    const n = BigInt(bound),
      threshold = (1n << 64n) % n;
    const hash = digest('luster-machine/v1/select', domain, output);
    for (let i = 0; i < 32; i += 8) {
      const value = hash.readBigUInt64LE(i);
      if (value >= threshold) return Number(value % n);
    }
    throw new Error('Sampling exhausted');
  };
  const masks = ticket.availableBefore.map((m) => BigInt(m.toString()));
  const sum = ticket.weights.reduce((n, w, i) => n + (masks[i] ? w : 0), 0);
  if (!sum) throw new RangeError('Empty machine');
  let roll = sample('tier', sum);
  for (const [tier, mask] of masks.entries()) {
    if (!mask) continue;
    if (roll < ticket.weights[tier]) {
      const positions = Array.from({ length: 128 }, (_, i) => i).filter((i) => mask & (1n << BigInt(i)));
      return { tier, position: positions[sample('position', positions.length)] };
    }
    roll -= ticket.weights[tier];
  }
  throw new Error('Invalid machine weights');
}

export function readPool(connection: Connection) {
  return program(connection).account.pool.fetchNullable(poolAddress);
}
export function readReceipt(connection: Connection, receipt: PublicKey) {
  return program(connection).account.receipt.fetchNullable(receipt);
}

export function initializeInventory(connection: Connection, admin: PublicKey) {
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  return program(connection)
    .methods.initialize()
    .accountsStrict({
      admin,
      pool: poolAddress,
      collection: collectionAddress,
      program: inventoryProgram,
      programData: pda(loader, inventoryProgram.toBuffer()),
      coreProgram,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
}

export function seedInstruction(
  connection: Connection,
  admin: PublicKey,
  serial: number,
  name: string,
  metadataHash: Uint8Array,
) {
  return program(connection)
    .methods.seed(serial, name, Array.from(metadataHash))
    .accountsStrict({
      admin,
      pool: poolAddress,
      asset: assetAddress(serial),
      collection: collectionAddress,
      coreProgram,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
}

/** Omit paid for a free draw. Paid is {quote, signature, quoteSigner, tokenProgram?}. */
export async function requestInstructions(
  connection: Connection,
  buyer: PublicKey,
  requestId: Uint8Array,
  paid?: SignedQuote | null,
) {
  const [pool, network] = await Promise.all([readPool(connection), connection.getAccountInfo(oracleNetwork)]);
  if (pool?.seeded !== inventorySize || !network?.owner.equals(oraoProgram))
    throw new Error('Inventory or ORAO unavailable');
  const receipt = receiptAddress(buyer, requestId);
  const { randomness } = oracleAddress(pool.root, receipt);
  const quote = paid && decodeQuote(paid.quote);
  if (
    quote &&
    (!quote.program.equals(inventoryProgram) ||
      !quote.buyer.equals(buyer) ||
      !bytes(quote.requestId).equals(bytes(requestId)))
  )
    throw new Error('Quote belongs to another draw');
  const spl = quote && !quote.mint.equals(nativeMint);
  if (spl && !paid?.tokenProgram) throw new Error('SPL quote requires mint token program');
  const instructions = paid
    ? [
        Ed25519Program.createInstructionWithPublicKey({
          publicKey: paid.quoteSigner.toBytes(),
          message: bytes(paid.quote),
          signature: bytes(paid.signature),
        }),
      ]
    : [];
  instructions.push(
    await program(connection)
      .methods.request(Array.from(requestId), paid ? bytes(paid.quote) : null)
      .accountsStrict({
        buyer,
        pool: poolAddress,
        receipt,
        randomness,
        network: oracleNetwork,
        oracleTreasury: new PublicKey(network.data.subarray(40, 72)),
        vrfProgram: oraoProgram,
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
        systemProgram: SystemProgram.programId,
        config: paid ? paidConfigAddress : null,
        paymentTreasury: quote?.treasury ?? null,
        paymentMint: spl ? quote.mint : null,
        tokenProgram: spl ? paid!.tokenProgram! : null,
        buyerToken: spl ? associatedTokenAddress(buyer, quote.mint, paid!.tokenProgram!) : null,
        treasuryToken: spl ? associatedTokenAddress(quote.treasury, quote.mint, paid!.tokenProgram!) : null,
      })
      .instruction(),
  );
  return instructions;
}

/** Read and validate ORAO RandomnessV2. Null while validators are still collecting signatures. */
export async function readOracleOutput(
  connection: Connection,
  receipt: Pick<IdlAccounts<InventoryDraw>['receipt'], 'randomness' | 'buyer' | 'seed'>,
) {
  const info = await connection.getAccountInfo(receipt.randomness);
  if (
    !info?.owner.equals(oraoProgram) ||
    !info.data.subarray(0, 8).equals(digest('account:RandomnessV2').subarray(0, 8)) ||
    !info.data.subarray(9, 41).equals(receipt.buyer.toBuffer()) ||
    !info.data.subarray(41, 73).equals(bytes(receipt.seed))
  )
    throw new Error('Unexpected ORAO account');
  if (info.data[8] === 0) return null;
  if (info.data[8] !== 1 || info.data.length < 137) throw new Error('Invalid ORAO fulfillment');
  return info.data.subarray(73, 137);
}

/** Help the oldest pending request regardless of who bought it. Null means wait or queue empty. */
export async function nextSettlement(connection: Connection, payer: PublicKey) {
  const pool = await readPool(connection);
  const address = pool?.queue[pool.settled];
  if (!address) return null;
  const receipt = await readReceipt(connection, address);
  if (!receipt) throw new Error('Queued receipt is unavailable');
  const output = await readOracleOutput(connection, receipt);
  if (!output) return null;
  const serial = selectSerial(output, pool.available);
  const asset = assetAddress(serial);
  const instruction = await program(connection)
    .methods.settle()
    .accountsStrict({
      payer,
      pool: poolAddress,
      receipt: address,
      buyer: receipt.buyer,
      randomness: receipt.randomness,
      asset,
      collection: collectionAddress,
      coreProgram,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
  return { receipt: address, serial, asset, instruction };
}
