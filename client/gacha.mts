import type { Gacha } from './types/gacha';
import type { SignedQuote } from './payments.mjs';
import {
  type BN,
  BorshCoder,
  convertIdlToCamelCase,
  type IdlAccounts,
  type IdlEvents,
  Program,
} from '@anchor-lang/core';
import { verifyVRF, vrfProofToHash } from '@collectorcrypt/ecvrf';
import { deserializeAssetV1, Key } from '@metaplex-foundation/mpl-core';
import { lamports, publicKey as umiPublicKey } from '@metaplex-foundation/umi';
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import bs58 from 'bs58';
import { Buffer } from 'buffer';
import {
  type AccountInfo,
  type Connection,
  Ed25519Program,
  type Finality,
  PublicKey,
  SolanaJSONRPCErrorCode,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SYSVAR_SLOT_HASHES_PUBKEY,
  type VersionedTransactionResponse,
} from '@solana/web3.js';
import {
  associatedTokenAddress,
  coreProgram,
  decodeQuote,
  encodeQuote,
  nativeMint,
  paidConfigAddress,
  QUOTE_LENGTH,
  readPaidConfig,
} from './payments.mjs';
import idl from './idl/gacha.json' with { type: 'json' };
import paymentsIdl from './idl/payments.json' with { type: 'json' };

export const gachaProgram = new PublicKey(idl.address);
type Bytes = string | Uint8Array | number[];
const bytes = (value: Bytes) => (typeof value === 'string' ? Buffer.from(value) : Buffer.from(value));
const pda = (program: PublicKey, ...seeds: Uint8Array[]) =>
  PublicKey.findProgramAddressSync(seeds, program)[0];
export const poolAddress = pda(gachaProgram, bytes('pool'));
export const collectionAddress = pda(gachaProgram, bytes('collection'));
export const inventorySize = 100;
const program = (connection: Connection) => new Program<Gacha>(idl, { connection });
export const digest = (...parts: Bytes[]) => Buffer.from(sha256(Buffer.concat(parts.map(bytes))));

export function assetAddress(serial: number) {
  if (!Number.isInteger(serial) || serial < 1 || serial > inventorySize)
    throw new RangeError('Invalid inventory serial');
  return pda(gachaProgram, bytes('coin'), bytes([serial]));
}

export function appendInventoryHash(root: Uint8Array | number[], serial: number, metadataHash: Uint8Array) {
  return digest('luster-inventory/inventory', root, [serial], assetAddress(serial).toBytes(), metadataHash);
}

export function selectSerial(
  output: Uint8Array,
  available: bigint | IdlAccounts<Gacha>['pool']['available'],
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
    const hash = digest('luster-inventory/select', output, counter);
    for (let i = 0; i < 32; i += 4) {
      const value = hash.readUInt32LE(i);
      if (value >= threshold) return live[value % live.length];
    }
  }
}

export function encodeInventoryQuote(fields: Parameters<typeof encodeQuote>[1]) {
  return encodeQuote(gachaProgram, fields);
}

const le64 = (n: bigint) => {
  const encoded = Buffer.alloc(8);
  encoded.writeBigUInt64LE(n);
  return encoded;
};

export const machineAddress = (id: bigint) => pda(gachaProgram, bytes('machine'), le64(id));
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
  return pda(gachaProgram, bytes('prize'), pool.toBytes(), bytes([tier]), bytes([position]));
}
export function machineTicket(pool: PublicKey, buyer: PublicKey, id: Uint8Array) {
  if (id.length !== 16) throw new RangeError('Expected 16 request bytes');
  return pda(gachaProgram, bytes('ticket'), pool.toBytes(), buyer.toBytes(), id);
}

/** Encode the PDA nonce before requesting a quote with the same expiry. */
export function encodeTimedRequestId(expiresAt: bigint | number, random: Uint8Array) {
  if (random.length !== 8) throw new RangeError('Expected eight random request bytes');
  if (typeof expiresAt === 'number' && !Number.isSafeInteger(expiresAt))
    throw new RangeError('Expected an exact Unix timestamp');
  const id = Buffer.alloc(16);
  id.writeBigInt64LE(BigInt(expiresAt));
  id.set(random, 8);
  return id;
}

export function encodeBuybackOffer(
  receipt: PublicKey,
  ticket: Pick<IdlAccounts<Gacha>['ticket'], 'pool' | 'buyer' | 'asset' | 'buybackAmount'>,
  currencyMint: PublicKey,
  expiresSlot: bigint,
) {
  return digest(
    'luster-machine/buyback',
    gachaProgram.toBytes(),
    ticket.pool.toBytes(),
    receipt.toBytes(),
    ticket.buyer.toBytes(),
    ticket.asset.toBytes(),
    currencyMint.toBytes(),
    le64(BigInt(ticket.buybackAmount.toString())),
    le64(expiresSlot),
  );
}

/** Replay the two independent rejection samples using the receipt's pre-draw inventory. */
export function replayMachineDraw(
  output: Uint8Array,
  ticket: { availableBefore: readonly (bigint | { toString(): string })[]; weights: readonly number[] },
) {
  if (output.length !== 32) throw new RangeError('Expected 32 selection bytes');
  function sample(domain: string, bound: number) {
    const n = BigInt(bound),
      threshold = (1n << 64n) % n;
    let hash = digest('luster-machine/select', domain, output);
    for (;;) {
      for (let i = 0; i < 32; i += 8) {
        const value = hash.readBigUInt64LE(i);
        if (value >= threshold) return Number(value % n);
      }
      hash = digest('luster-machine/magic-retry', hash);
    }
  }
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

export function initializeInventory(connection: Connection, admin: PublicKey) {
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  return program(connection)
    .methods.initialize()
    .accountsStrict({
      admin,
      pool: poolAddress,
      collection: collectionAddress,
      program: gachaProgram,
      programData: pda(loader, gachaProgram.toBuffer()),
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

export async function claimTicketInstruction(connection: Connection, receipt: PublicKey) {
  const p = program(connection),
    ticket = await p.account.ticket.fetch(receipt);
  const recipient = 'refunded' in ticket.state ? ticket.buyer : ticket.treasury;
  const mint = ticket.paymentMint.equals(nativeMint) ? null : ticket.paymentMint;
  const tokenProgram = mint ? (await connection.getAccountInfo(mint))?.owner : null;
  if (mint && !tokenProgram) throw new Error('Missing escrow mint');
  return p.methods
    .claimPayment()
    .accountsStrict({
      pool: ticket.pool,
      receipt,
      buyer: ticket.buyer,
      recipient,
      paymentMint: mint,
      escrowToken: mint ? associatedTokenAddress(receipt, mint, tokenProgram!) : null,
      recipientToken: mint ? associatedTokenAddress(recipient, mint, tokenProgram!) : null,
      tokenProgram: tokenProgram ?? null,
    })
    .instruction();
}

export const ecvrfConfigAddress = (pool: PublicKey) =>
  pda(gachaProgram, bytes('ecvrf-config'), pool.toBytes());
export const ecvrfRecordAddress = (receipt: PublicKey) =>
  pda(gachaProgram, bytes('ecvrf-record'), receipt.toBytes());

/** Names the digest formats and checks below. A draw recorded under another name needs another SDK version. */
export const ecvrfReplayRule = 'ecvrf-2';

type EcvrfSnapshot = {
  kind: 'inventory' | 'weighted';
  root: string;
  oddsVersion: string;
  masks: string[];
  weights: number[];
};

type EcvrfQuoteContext = EcvrfSnapshot & {
  deployment: string;
  pool: string;
  ticket: string;
  buyer: string;
  nonce: string;
  publicKey: string;
  proceeds: string;
  timeout: string;
  poolMint: string;
  poolPrice: string;
};

/** Admission from the finalized request and its program-owned ticket and record. */
export type EcvrfAdmission = EcvrfQuoteContext & {
  program: string;
  acceptedSlot: string;
  deadlineSlot: string;
  snapshot: string;
  quoteBinding: string;
  quoteDigest: string;
  quote: string;
  quoteSigner: string;
  quoteSignature: string;
  /** `Ticket.seed`. The VRF input also needs the hash of the accepted slot, which settlement records. */
  seed: string;
  currency: string;
  amount: string;
  signature: string;
};

export type EcvrfCandidate = { tier: number; position: number; prize: string; asset: string };

export type EcvrfDelivery = EcvrfCandidate & {
  proof: string;
  output: string;
  commitment: string;
  slotHash: string;
  record: string;
  signature: string;
  slot: number;
};

function fixedHex(hex: string, length: number) {
  if (hex.length !== 2 * length || !/^[0-9a-f]+$/.test(hex)) throw new Error('Invalid canonical hex');
  return Buffer.from(hex, 'hex');
}

function integer(value: string) {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error('Invalid canonical unsigned integer');
  return BigInt(value);
}

function snapshotDigest(draw: EcvrfSnapshot) {
  const fixed = draw.kind === 'inventory';
  if (
    (draw.kind !== 'inventory' && draw.kind !== 'weighted') ||
    draw.masks.length !== 4 ||
    draw.weights.length !== 4 ||
    draw.weights.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffffffff)
  )
    throw new Error('Invalid snapshot dimensions');
  const masks = draw.masks.map(integer);
  if (!masks.some((mask, tier) => mask > 0n && draw.weights[tier] > 0)) throw new Error('Empty snapshot');
  if (
    fixed
      ? masks[0] >> 100n ||
        masks.slice(1).some(Boolean) ||
        draw.weights.join() !== '1,0,0,0' ||
        draw.oddsVersion !== '0'
      : draw.root !== '0'.repeat(64)
  )
    throw new Error('Snapshot does not match pool kind');
  const packedMasks = masks.map((mask) => {
    const b = Buffer.alloc(16);
    b.writeBigUInt64LE(mask & ((1n << 64n) - 1n));
    b.writeBigUInt64LE(mask >> 64n, 8);
    return b;
  });
  const weights = Buffer.alloc(16);
  draw.weights.forEach((weight, i) => weights.writeUInt32LE(weight, i * 4));
  return digest(
    'luster/gacha/ecvrf/snapshot/1',
    [Number(!fixed)],
    fixedHex(draw.root, 32),
    le64(integer(draw.oddsVersion)),
    ...packedMasks,
    weights,
  );
}

function ecvrfQuoteBinding(draw: EcvrfQuoteContext, snapshot: Buffer) {
  const key = (address: string) => new PublicKey(address).toBytes();
  return digest(
    'luster/gacha/ecvrf/quote/1',
    gachaProgram.toBytes(),
    fixedHex(draw.deployment, 32),
    key(draw.pool),
    key(draw.ticket),
    key(draw.buyer),
    fixedHex(draw.nonce, 16),
    fixedHex(draw.publicKey, 32),
    snapshot,
    key(draw.proceeds),
    le64(integer(draw.timeout)),
    key(draw.poolMint),
    le64(integer(draw.poolPrice)),
  );
}

/** Derive the values that Gacha computes when it admits a purchase. */
function ecvrfCommitments(draw: EcvrfQuoteContext, quoteDigest: Buffer, acceptedSlot: bigint) {
  const snapshot = snapshotDigest(draw);
  const binding = ecvrfQuoteBinding(draw, snapshot);
  const seed = digest('luster/gacha/ecvrf/admission/2', binding, quoteDigest, le64(acceptedSlot));
  return {
    snapshot: snapshot.toString('hex'),
    quoteBinding: binding.toString('hex'),
    quoteDigest: quoteDigest.toString('hex'),
    seed: seed.toString('hex'),
    acceptedSlot: String(acceptedSlot),
    deadlineSlot: String(acceptedSlot + integer(draw.timeout)),
  };
}

export function verifyEcvrfAdmission(draw: EcvrfAdmission) {
  const pool = new PublicKey(draw.pool);
  const buyer = new PublicKey(draw.buyer);
  const ticket = machineTicket(pool, buyer, fixedHex(draw.nonce, 16));
  if (
    draw.program !== gachaProgram.toBase58() ||
    draw.ticket !== ticket.toBase58() ||
    pool.equals(poolAddress) !== (draw.kind === 'inventory') ||
    (draw.kind === 'inventory' &&
      (draw.timeout !== '96' || draw.poolMint !== PublicKey.default.toBase58() || draw.poolPrice !== '0'))
  )
    throw new Error('Admission ticket or pool mismatch');
  const quote = fixedHex(draw.quote, 168);
  const q = decodeQuote(quote);
  const expected = ecvrfCommitments(draw, digest(quote), integer(draw.acceptedSlot));
  if (
    !q.program.equals(gachaProgram) ||
    !q.buyer.equals(buyer) ||
    !q.treasury.equals(ticket) ||
    q.mint.toBase58() !== draw.currency ||
    q.amount !== integer(draw.amount) ||
    q.amount <= 0n ||
    (draw.kind === 'weighted' && draw.currency === draw.poolMint && q.amount !== integer(draw.poolPrice)) ||
    !expected.quoteBinding.startsWith(bytes(q.requestId).toString('hex')) ||
    !ed25519.verify(fixedHex(draw.quoteSignature, 64), quote, new PublicKey(draw.quoteSigner).toBytes(), {
      zip215: false,
    })
  )
    throw new Error('Invalid ECVRF purchase quote');
  if (
    expected.snapshot !== draw.snapshot ||
    expected.quoteBinding !== draw.quoteBinding ||
    expected.quoteDigest !== draw.quoteDigest ||
    expected.seed !== draw.seed ||
    expected.deadlineSlot !== draw.deadlineSlot
  )
    throw new Error('Admission commitment does not match');
  return Buffer.from(expected.seed, 'hex');
}

/** Combine an admission seed with the bank hash of its accepted slot, both as lowercase hex. */
export function ecvrfInput(seed: string, slotHash: string) {
  return digest('luster/gacha/ecvrf/input/2', fixedHex(seed, 32), fixedHex(slotHash, 32));
}

export function ecvrfWinner(snapshot: EcvrfSnapshot, output: Uint8Array) {
  if (output.length !== 64) throw new Error('Invalid RFC 9381 output length');
  const seed = digest('luster/gacha/ecvrf/selection/1', output);
  return snapshot.kind === 'inventory'
    ? { tier: 0, position: selectSerial(seed, integer(snapshot.masks[0])) }
    : replayMachineDraw(seed, { availableBefore: snapshot.masks.map(integer), weights: snapshot.weights });
}

function verifyEcvrfAward(draw: EcvrfAdmission, delivered: EcvrfDelivery): EcvrfCandidate {
  verifyEcvrfAdmission(draw);
  return replayEcvrfAward(draw, delivered);
}

type EcvrfAwardContext = EcvrfQuoteContext &
  Pick<EcvrfAdmission, 'seed' | 'snapshot' | 'acceptedSlot' | 'deadlineSlot'>;

/** Verify the proof for this slot hash and derive the rest of the delivery from its output. */
function ecvrfAward(
  draw: EcvrfAwardContext,
  { proof: encoded, slotHash, asset, slot }: Pick<EcvrfDelivery, 'proof' | 'slotHash' | 'asset' | 'slot'>,
): Omit<EcvrfDelivery, 'signature'> {
  const input = ecvrfInput(draw.seed, slotHash);
  const ticket = new PublicKey(draw.ticket);
  const pool = new PublicKey(draw.pool);
  const publicKey = fixedHex(draw.publicKey, 32);
  const proof = fixedHex(encoded, 80);
  if (!verifyVRF(publicKey, input, proof)) throw new Error('Invalid RFC 9381 proof');
  const output = bytes(vrfProofToHash(proof));
  const { tier, position } = ecvrfWinner(draw, output);
  const fixed = draw.kind === 'inventory';
  const prize = (fixed ? assetAddress(position) : machinePrize(pool, tier, position)).toBase58();
  if (
    (fixed && asset !== prize) ||
    !Number.isSafeInteger(slot) ||
    BigInt(slot) <= integer(draw.acceptedSlot) ||
    BigInt(slot) >= integer(draw.deadlineSlot)
  )
    throw new Error('ECVRF result does not match delivered prize');
  const commitment = digest(
    'luster/gacha/ecvrf/commit/2',
    gachaProgram.toBytes(),
    fixedHex(draw.deployment, 32),
    pool.toBytes(),
    ticket.toBytes(),
    publicKey,
    input,
    fixedHex(draw.snapshot, 32),
    proof,
    output,
    [tier],
    [position],
    new PublicKey(asset).toBytes(),
  ).toString('hex');
  return {
    tier,
    position,
    prize,
    asset,
    proof: encoded,
    output: output.toString('hex'),
    commitment,
    slotHash,
    record: ecvrfRecordAddress(ticket).toBase58(),
    slot,
  };
}

function replayEcvrfAward(
  draw: EcvrfAwardContext,
  delivered: Omit<EcvrfDelivery, 'signature'>,
): EcvrfCandidate {
  const award = ecvrfAward(draw, delivered);
  const { tier, position, prize, asset } = award;
  if (
    prize !== delivered.prize ||
    tier !== delivered.tier ||
    position !== delivered.position ||
    award.output !== delivered.output ||
    award.record !== delivered.record
  )
    throw new Error('ECVRF result does not match delivered prize');
  if (award.commitment !== delivered.commitment) throw new Error('ECVRF delivery commitment mismatch');
  return { tier, position, prize, asset };
}

/** Replay a delivery against an independently fetched finalized admission and registry snapshot. */
export function verifyEcvrfDelivery(
  draw: EcvrfAdmission,
  delivered: EcvrfDelivery,
  candidates: readonly EcvrfCandidate[],
) {
  const winner = verifyEcvrfAward(draw, delivered);
  const remaining = draw.masks.map(integer);
  const pool = new PublicKey(draw.pool);
  const fixed = draw.kind === 'inventory';
  const assetKeys = new Set<string>();
  for (const candidate of candidates) {
    const asset = new PublicKey(candidate.asset).toBase58();
    const prize = fixed
      ? assetAddress(candidate.position)
      : machinePrize(pool, candidate.tier, candidate.position);
    const bit = 1n << BigInt(candidate.position - Number(fixed));
    if (
      (fixed && (candidate.tier !== 0 || candidate.asset !== candidate.prize)) ||
      (remaining[candidate.tier] & bit) === 0n ||
      candidate.prize !== prize.toBase58() ||
      assetKeys.has(asset)
    )
      throw new Error('Invalid or duplicate snapshot candidate');
    if (candidate.tier === winner.tier && candidate.position === winner.position && asset !== winner.asset)
      throw new Error('ECVRF result does not match delivered prize');
    remaining[candidate.tier] ^= bit;
    assetKeys.add(asset);
  }
  if (remaining.some(Boolean)) throw new Error('Incomplete snapshot candidates');
  return winner;
}

export function readEcvrfRecord(connection: Connection, receipt: PublicKey) {
  return program(connection).account.ecvrfRecord.fetch(ecvrfRecordAddress(receipt), 'finalized');
}

export type EcvrfSlotHashLookup =
  | { status: 'found'; slotHash: string }
  | { status: 'missing' | 'expired' | 'pending' }
  | { status: 'malformed' };

/**
 * Find the bank hash of `acceptedSlot` in the data of a SlotHashes account. The data holds a u64
 * count and then up to 512 rows of a u64 slot and its 32-byte hash, newest first.
 */
export function findEcvrfSlotHash(data: Uint8Array, acceptedSlot: string): EcvrfSlotHashLookup {
  const accepted = integer(acceptedSlot);
  const rows = 512;
  const account = bytes(data);
  if (account.length !== 8 + rows * 40) return { status: 'malformed' };
  const count = account.readBigUInt64LE(0);
  if (count > BigInt(rows)) return { status: 'malformed' };
  let slotHash: string | undefined;
  let newest = -1n;
  let oldest = -1n;
  for (let row = 0; row < Number(count); row++) {
    const at = 8 + row * 40;
    const slot = account.readBigUInt64LE(at);
    if (row === 0) newest = slot;
    else if (slot >= oldest) return { status: 'malformed' };
    oldest = slot;
    if (slot === accepted) slotHash = account.toString('hex', at + 8, at + 40);
  }
  if (slotHash) return { status: 'found', slotHash };
  if (accepted > newest) return { status: 'pending' };
  // Rows are evicted only once the account is full.
  if (accepted < oldest && count === BigInt(rows)) return { status: 'expired' };
  return { status: 'missing' };
}

const sysvarOwner = new PublicKey('Sysvar1111111111111111111111111111111111111');

function lookupSlotHash(account: AccountInfo<Buffer> | null, acceptedSlot: string): EcvrfSlotHashLookup {
  return account?.owner.equals(sysvarOwner)
    ? findEcvrfSlotHash(account.data, acceptedSlot)
    : { status: 'malformed' };
}

/** What one RPC source returned for the accepted slot. */
export type EcvrfSlotHashRead = { name: string } & (
  | { contextSlot: number; status: 'found'; slotHash: string }
  | { contextSlot: number; status: 'missing' | 'expired' | 'pending' }
  | { contextSlot: number | null; status: 'unreadable'; reason: 'rateLimit' | 'transport' | 'format' }
);

export type EcvrfSlotHashCheck = { sources: EcvrfSlotHashRead[] } & (
  | { status: 'found'; slotHash: string }
  | { status: 'mismatch' | 'conflict' | 'expired' | 'pending' | 'unreadable' }
);

async function readSlotHashSource(
  { name, connection }: { name: string; connection: Connection },
  acceptedSlot: string,
): Promise<EcvrfSlotHashRead> {
  try {
    const { context, value } = await connection.getAccountInfoAndContext(
      SYSVAR_SLOT_HASHES_PUBKEY,
      'finalized',
    );
    const found = lookupSlotHash(value, acceptedSlot);
    const read = { name, contextSlot: context.slot };
    return found.status === 'malformed'
      ? { ...read, status: 'unreadable', reason: 'format' }
      : { ...read, ...found };
  } catch (error) {
    // web3.js reports an HTTP failure as "<status> <text>" and a response of another shape as StructError.
    const { code, message, name: kind } = error as { code?: number; message?: string; name?: string };
    const limited = code === 429 || code === -32429 || message?.startsWith('429 ');
    const reason = limited ? 'rateLimit' : kind === 'StructError' ? 'format' : 'transport';
    return { name, contextSlot: null, status: 'unreadable', reason };
  }
}

/**
 * Compare the hash recorded by a settlement with the SlotHashes accounts of at least two RPC sources.
 * The rows last about 512 slots after the admission. RPC failures are results, and only wrong arguments
 * throw. Each source is read once. Create its `Connection` with `disableRetryOnRateLimit: true`, because
 * web3.js otherwise repeats a rate-limited request.
 *
 * - `found`: every source returned the same hash, equal to `recorded` when it is given.
 * - `mismatch`: every source agrees on a hash other than `recorded`, or that the slot has no row.
 * - `conflict`: two sources disagree on the row. One faulty source can cause it.
 * - `expired` or `pending`: every source has dropped the row, or does not have it yet.
 * - `unreadable`: any other combination, including one source that did not answer.
 */
export async function readEcvrfSlotHash(
  sources: readonly { name: string; connection: Connection }[],
  acceptedSlot: string,
  recorded?: string,
): Promise<EcvrfSlotHashCheck> {
  const distinct = (values: string[]) => new Set(values).size === sources.length;
  if (
    sources.length < 2 ||
    !distinct(sources.map(({ name }) => name)) ||
    !distinct(sources.map(({ connection }) => new URL(connection.rpcEndpoint).href))
  )
    throw new RangeError('Compare at least two different RPC sources');
  integer(acceptedSlot);
  if (recorded !== undefined) fixedHex(recorded, 32);

  const reads = await Promise.all(sources.map((source) => readSlotHashSource(source, acceptedSlot)));
  const rows = reads.flatMap((read) =>
    read.status === 'found' ? [read.slotHash] : read.status === 'missing' ? [null] : [],
  );
  if (new Set(rows).size > 1) return { status: 'conflict', sources: reads };
  const [first] = reads;
  if (reads.some(({ status }) => status !== first.status)) return { status: 'unreadable', sources: reads };
  if (first.status === 'missing') return { status: 'mismatch', sources: reads };
  if (first.status !== 'found') return { status: first.status, sources: reads };
  if (recorded !== undefined && recorded !== first.slotHash) return { status: 'mismatch', sources: reads };
  return { status: 'found', slotHash: first.slotHash, sources: reads };
}

/** Read the self-contained signature format required by Payments. */
export function ecvrfQuoteSignature(verifier: Buffer, quote: Buffer, signer: Uint8Array) {
  if (
    quote.length !== 168 ||
    verifier.length < 16 ||
    verifier[0] !== 1 ||
    [4, 8, 14].some((offset) => verifier.readUInt16LE(offset) !== 0xffff)
  )
    throw new Error('Invalid ECVRF quote instruction');
  const signature = verifier.subarray(verifier.readUInt16LE(2), verifier.readUInt16LE(2) + 64);
  const keyAt = verifier.readUInt16LE(6);
  const messageAt = verifier.readUInt16LE(10);
  const length = verifier.readUInt16LE(12);
  if (
    signature.length !== 64 ||
    !verifier.subarray(keyAt, keyAt + 32).equals(bytes(signer)) ||
    length !== quote.length ||
    !verifier.subarray(messageAt, messageAt + length).equals(quote)
  )
    throw new Error('ECVRF quote instruction does not match admission');
  return signature;
}

type TraceInstruction = { program: string | undefined; accounts: (string | undefined)[]; data: Buffer };
/**
 * Anchor selects an instruction by its first bytes and ignores what follows its arguments. Anyone can append
 * bytes to a close or refund, so compare only the part that the program reads.
 */
const hasPrefix = (data: Buffer, prefix: Uint8Array) => data.subarray(0, prefix.length).equals(prefix);
const closeTag = digest('global:close_ecvrf_ticket').subarray(0, 8);
const closedTag = Buffer.concat([
  Buffer.from('e445a52e51cb9a1d', 'hex'),
  digest('event:EcvrfTicketClosed').subarray(0, 8),
]);
const eventAuthority = pda(gachaProgram, bytes('__event_authority'));
const historyCoder = new BorshCoder(convertIdlToCamelCase(idl as unknown as Gacha));

export function closeEcvrfTicketInstruction(connection: Connection, receipt: PublicKey, buyer: PublicKey) {
  return program(connection)
    .methods.closeEcvrfTicket()
    .accountsStrict({
      receipt,
      record: ecvrfRecordAddress(receipt),
      buyer,
      eventAuthority,
      program: gachaProgram,
    })
    .instruction();
}

/** Decode the self-CPI of a close instruction from a successful execution trace. */
export function decodeEcvrfCloseEvent(packet: TraceInstruction, parent?: TraceInstruction) {
  const gacha = gachaProgram.toBase58();
  if (
    packet.program !== gacha ||
    packet.accounts.length !== 1 ||
    packet.accounts[0] !== eventAuthority.toBase58() ||
    !hasPrefix(packet.data, closedTag) ||
    parent?.program !== gacha ||
    !hasPrefix(parent.data, closeTag)
  )
    return null;
  const data = packet.data;
  if (
    data.length !== 919 ||
    data[16] !== 1 ||
    data.readUInt32LE(17) !== 381 ||
    data.readUInt32LE(402) !== 505
  )
    return null;
  try {
    const ticket = historyCoder.accounts.decode<IdlAccounts<Gacha>['ticket']>(
      'ticket',
      data.subarray(21, 402),
    );
    const record = historyCoder.accounts.decode<IdlAccounts<Gacha>['ecvrfRecord']>(
      'ecvrfRecord',
      data.subarray(406, 911),
    );
    const receipt = machineTicket(ticket.pool, ticket.buyer, bytes(ticket.requestId));
    const recordAddress = ecvrfRecordAddress(receipt);
    if (
      !receipt.equals(record.receipt) ||
      !recordAddress.equals(ticket.randomness) ||
      parent.accounts[0] !== receipt.toBase58() ||
      parent.accounts[1] !== recordAddress.toBase58() ||
      parent.accounts[2] !== ticket.buyer.toBase58() ||
      parent.accounts[3] !== eventAuthority.toBase58() ||
      parent.accounts[4] !== gacha ||
      !ticket.claimed ||
      (!('won' in ticket.state || 'boughtBack' in ticket.state) && !('refunded' in ticket.state)) ||
      !!record.settlement === 'refunded' in ticket.state
    )
      return null;
    return { receipt, ticket, record, returnedLamports: data.readBigUInt64LE(911) };
  } catch {
    return null;
  }
}

/** The newest transaction version that this client reads. */
export const maxTransactionVersion = 1;

/** Whether the RPC found the transaction, and its version is newer than `maxTransactionVersion`. */
export const isNewerTransaction = (error: unknown) =>
  errorCode(error) === SolanaJSONRPCErrorCode.JSON_RPC_SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION;

/**
 * Read one transaction in any version up to `maxTransactionVersion`, or null if the RPC does not have it.
 * Throws the error of the RPC, which `isNewerTransaction` recognizes for a newer version.
 */
export function readTransaction(
  connection: Connection,
  signature: string,
  commitment: Finality = 'finalized',
) {
  return connection.getTransaction(signature, {
    commitment,
    maxSupportedTransactionVersion: maxTransactionVersion,
  });
}

function executedInstructions(tx: VersionedTransactionResponse) {
  const message = tx.transaction.message;
  const keys = message.getAccountKeys({ accountKeysFromLookups: tx.meta?.loadedAddresses });
  const top = message.compiledInstructions.map((ix) => ({
    program: keys.get(ix.programIdIndex),
    accounts: ix.accountKeyIndexes.map((index) => keys.get(index)?.toBase58()),
    data: bytes(ix.data),
  }));
  const inner = new Map((tx.meta?.innerInstructions ?? []).map((ix) => [ix.index, ix.instructions]));
  return top.flatMap((ix, index) => {
    const stack = [ix];
    return [
      ix,
      ...(inner.get(index) ?? []).map((cpi) => ({
        program: keys.get(cpi.programIdIndex),
        accounts: cpi.accounts.map((account) => keys.get(account)?.toBase58()),
        data: bytes(bs58.decode(cpi.data)),
        height: (cpi as { stackHeight?: number }).stackHeight,
      })),
    ].map((instruction) => {
      const height = 'height' in instruction ? instruction.height : 1;
      const validHeight =
        typeof height === 'number' && Number.isInteger(height) && height >= 1 && height <= stack.length + 1;
      const parent = validHeight && height > 1 ? stack[height - 2] : undefined;
      if (validHeight) {
        stack.length = height - 1;
        stack.push(instruction);
      } else {
        stack.length = 1;
      }
      return { ...instruction, parent, predecessor: top[index - 1] };
    });
  });
}

const trace = (ix: { program?: PublicKey; accounts: (string | undefined)[]; data: Buffer }) => ({
  ...ix,
  program: ix.program?.toBase58(),
});

/** Read authenticated closures in one finalized transaction. */
export function decodeEcvrfClosures(tx: VersionedTransactionResponse) {
  if (!tx.meta) return { status: 'unknown' as const };
  if (tx.meta.err !== null) return { status: 'known' as const, events: [] };
  if (!tx.meta.innerInstructions) return { status: 'unknown' as const };
  const events = [];
  let closed = 0;
  for (const ix of executedInstructions(tx)) {
    if (!ix.program?.equals(gachaProgram)) continue;
    if (hasPrefix(ix.data, closeTag)) closed++;
    if (!hasPrefix(ix.data, closedTag)) continue;
    if (!ix.parent) return { status: 'unknown' as const };
    const event = decodeEcvrfCloseEvent(trace(ix), trace(ix.parent));
    if (event) events.push(event);
  }
  if (events.length !== closed) return { status: 'unknown' as const };
  return { status: 'known' as const, events };
}

/** Anyone can send lamports to a closed address, which leaves an empty system account there. */
function openAccount(account: AccountInfo<Buffer> | null) {
  return account?.owner.equals(SystemProgram.programId) && account.data.length === 0 ? null : account;
}

async function readAdmission(connection: Connection, draw: EcvrfAdmission, sysvars: PublicKey[]) {
  const seed = verifyEcvrfAdmission(draw);
  const address = new PublicKey(draw.ticket);
  const recordAddress = ecvrfRecordAddress(address);
  const pool = new PublicKey(draw.pool);
  const [{ context, value: accounts }, tx] = await Promise.all([
    connection.getMultipleAccountsInfoAndContext(
      [address, recordAddress, ecvrfConfigAddress(pool), ...sysvars],
      'finalized',
    ),
    readTransaction(connection, draw.signature),
  ]);
  const [ticketAccount, recordAccount] = accounts.slice(0, 2).map(openAccount);
  const [configAccount, ...extra] = accounts.slice(2);
  if (!ticketAccount && !recordAccount)
    throw new EcvrfReadError('ticketNotFound', `Missing finalized ticket ${address}`);
  if (
    !ticketAccount?.owner.equals(gachaProgram) ||
    !recordAccount?.owner.equals(gachaProgram) ||
    !configAccount?.owner.equals(gachaProgram)
  )
    throw new Error('Missing program-owned ECVRF admission accounts');
  const coder = program(connection).coder.accounts;
  const ticket = coder.decode<IdlAccounts<Gacha>['ticket']>('ticket', ticketAccount.data);
  const record = coder.decode<IdlAccounts<Gacha>['ecvrfRecord']>('ecvrfRecord', recordAccount.data);
  const config = coder.decode<IdlAccounts<Gacha>['ecvrfConfig']>('ecvrfConfig', configAccount.data);
  const quote = fixedHex(draw.quote, 168);
  const length = Buffer.alloc(4);
  length.writeUInt32LE(quote.length);
  const request = Buffer.concat([
    digest('global:request_ecvrf').subarray(0, 8),
    pool.toBuffer(),
    fixedHex(draw.nonce, 16),
    length,
    quote,
  ]);
  const accepted =
    tx &&
    executedInstructions(tx).find(
      (ix) =>
        ix.program?.equals(gachaProgram) &&
        ix.accounts[0] === draw.buyer &&
        ix.accounts[1] === draw.ticket &&
        ix.accounts[2] === recordAddress.toBase58() &&
        hasPrefix(ix.data, request) &&
        ix.predecessor?.program?.equals(Ed25519Program.programId),
    );
  if (
    !accepted?.predecessor ||
    tx?.meta?.err !== null ||
    String(tx.slot) !== draw.acceptedSlot ||
    ecvrfQuoteSignature(accepted.predecessor.data, quote, new PublicKey(draw.quoteSigner).toBytes()).toString(
      'hex',
    ) !== draw.quoteSignature ||
    !record.receipt.equals(address) ||
    !ticket.randomness.equals(recordAddress) ||
    ticket.pool.toBase58() !== draw.pool ||
    ticket.buyer.toBase58() !== draw.buyer ||
    ticket.paymentMint.toBase58() !== draw.currency ||
    ticket.treasury.toBase58() !== draw.proceeds ||
    ticket.amount.toString() !== draw.amount ||
    ticket.deadlineSlot.toString() !== draw.deadlineSlot ||
    !bytes(ticket.seed).equals(seed) ||
    bytes(record.publicKey).toString('hex') !== draw.publicKey ||
    bytes(config.publicKey).toString('hex') !== draw.publicKey ||
    bytes(record.deployment).toString('hex') !== draw.deployment ||
    bytes(config.deployment).toString('hex') !== draw.deployment ||
    bytes(record.snapshot).toString('hex') !== draw.snapshot ||
    bytes(record.quoteDigest).toString('hex') !== draw.quoteDigest ||
    record.acceptedSlot.toString() !== draw.acceptedSlot
  )
    throw new Error('ECVRF witness differs from finalized account state');
  return { state: { seed, ticket, record }, contextSlot: context.slot, extra };
}

/** Match the canonical witness against program-owned state from finalized RPC. */
export async function readEcvrfAdmissionState(connection: Connection, draw: EcvrfAdmission) {
  return (await readAdmission(connection, draw, [])).state;
}

/**
 * Read what a prover needs in one finalized account response, so the ticket and the slot hash come from
 * the same fork. `slotHash` is `pending` until a block after the accepted slot is final.
 */
export async function readEcvrfProverState(connection: Connection, draw: EcvrfAdmission) {
  const { state, contextSlot, extra } = await readAdmission(connection, draw, [SYSVAR_SLOT_HASHES_PUBKEY]);
  const slotHash: EcvrfSlotHashLookup =
    BigInt(contextSlot) <= integer(draw.acceptedSlot)
      ? { status: 'pending' }
      : lookupSlotHash(extra[0], draw.acceptedSlot);
  return { ...state, slotHash };
}

export async function verifyEcvrfFinalizedDelivery(
  connection: Connection,
  draw: EcvrfAdmission,
  delivered: EcvrfDelivery,
  candidates: readonly EcvrfCandidate[],
) {
  const winner = verifyEcvrfDelivery(draw, delivered, candidates);
  await verifyEcvrfDeliveryState(connection, draw, delivered);
  return winner;
}

/** Verify the on-chain winner when the full historical asset mapping is unavailable. */
export async function verifyEcvrfFinalizedAward(
  connection: Connection,
  draw: EcvrfAdmission,
  delivered: EcvrfDelivery,
) {
  const award = verifyEcvrfAward(draw, delivered);
  await verifyEcvrfDeliveryState(connection, draw, delivered);
  return { award, candidateInventory: 'unavailable' as const };
}

async function verifyEcvrfDeliveryState(
  connection: Connection,
  draw: EcvrfAdmission,
  delivered: EcvrfDelivery,
) {
  let state: Awaited<ReturnType<typeof readEcvrfAdmissionState>>;
  try {
    state = await readEcvrfAdmissionState(connection, draw);
  } catch (error) {
    if (!(error instanceof EcvrfReadError) || error.code !== 'ticketNotFound') throw error;
    const history = await restoreEcvrfProof(connection, {
      ticket: new PublicKey(draw.ticket),
      purchaseSignature: draw.signature,
      settlementSignature: delivered.signature,
    });
    if (!sameProof(draw, history.admission) || !sameProof(delivered, history.outcome.settlement))
      throw new EcvrfReadError('transactionMismatch', 'The ECVRF delivery differs from finalized history');
    return;
  }
  const { ticket, record } = state;
  const settled = record.settlement;
  const tx = await readTransaction(connection, delivered.signature);
  const settleTag = digest('global:settle_ecvrf').subarray(0, 8);
  if (
    !settled ||
    ticket.asset.toBase58() !== delivered.asset ||
    ticket.tier !== delivered.tier ||
    ticket.position !== delivered.position ||
    settled.prize.toBase58() !== delivered.prize ||
    settled.slot.toString() !== String(delivered.slot) ||
    bytes(settled.proof).toString('hex') !== delivered.proof ||
    bytes(settled.output).toString('hex') !== delivered.output ||
    bytes(settled.commitment).toString('hex') !== delivered.commitment ||
    bytes(settled.slotHash).toString('hex') !== delivered.slotHash ||
    tx?.slot !== delivered.slot ||
    tx.meta?.err !== null ||
    !executedInstructions(tx).some(
      (ix) =>
        ix.program?.equals(gachaProgram) &&
        hasPrefix(ix.data, Buffer.concat([settleTag, fixedHex(delivered.proof, 80)])) &&
        ix.accounts[1] === draw.ticket &&
        ix.accounts[2] === delivered.record &&
        ix.accounts[8] === delivered.asset &&
        (draw.kind === 'inventory' || ix.accounts[6] === delivered.prize),
    )
  )
    throw new Error('ECVRF delivery differs from finalized receipt and transaction');
}

export function configureEcvrfInstruction(
  connection: Connection,
  admin: PublicKey,
  pool: PublicKey,
  deployment: string,
  publicKey: string,
) {
  const fixed = pool.equals(poolAddress);
  return program(connection)
    .methods.configureEcvrf(Array.from(fixedHex(deployment, 32)), Array.from(fixedHex(publicKey, 32)))
    .accountsStrict({
      admin,
      pool,
      ecvrfConfig: ecvrfConfigAddress(pool),
      inventory: fixed ? pool : null,
      machine: fixed ? null : pool,
      systemProgram: SystemProgram.programId,
    })
    .instruction();
}

/** Read the current pool snapshot for the quote issuer. Stale quotes fail atomically at admission. */
export async function encodeEcvrfQuote(
  connection: Connection,
  pool: PublicKey,
  fields: Omit<Parameters<typeof encodeInventoryQuote>[0], 'treasury'>,
) {
  const fixed = pool.equals(poolAddress);
  const sdk = program(connection);
  const [config, machine, inventory, payments] = await Promise.all([
    sdk.account.ecvrfConfig.fetch(ecvrfConfigAddress(pool)),
    fixed ? null : sdk.account.machine.fetch(pool),
    fixed ? readPool(connection) : null,
    fixed ? readPaidConfig(connection) : null,
  ]);
  const proceeds = machine?.treasury ?? payments?.treasury;
  if (!proceeds || (fixed && !inventory)) throw new Error('Missing ECVRF pool configuration');
  const ticket = machineTicket(pool, fields.buyer, fields.requestId);
  const draw: EcvrfQuoteContext = {
    kind: fixed ? 'inventory' : 'weighted',
    deployment: bytes(config.deployment).toString('hex'),
    publicKey: bytes(config.publicKey).toString('hex'),
    pool: pool.toBase58(),
    ticket: ticket.toBase58(),
    buyer: fields.buyer.toBase58(),
    nonce: bytes(fields.requestId).toString('hex'),
    root: bytes(inventory?.root ?? Buffer.alloc(32)).toString('hex'),
    masks: machine?.available.map(String) ?? [String(inventory?.available), '0', '0', '0'],
    weights: machine?.policy.weights ?? [1, 0, 0, 0],
    oddsVersion: String(machine?.version ?? 0),
    proceeds: proceeds.toBase58(),
    timeout: String(machine?.policy.timeoutSlots ?? 96),
    poolMint: (machine?.currencyMint ?? PublicKey.default).toBase58(),
    poolPrice: String(machine?.price ?? 0),
  };
  return encodeInventoryQuote({
    ...fields,
    treasury: ticket,
    requestId: ecvrfQuoteBinding(draw, snapshotDigest(draw)).subarray(0, 16),
  });
}

export async function requestEcvrfInstructions(
  connection: Connection,
  pool: PublicKey,
  buyer: PublicKey,
  requestId: Uint8Array,
  paid: SignedQuote,
) {
  const receipt = machineTicket(pool, buyer, requestId);
  const q = decodeQuote(paid.quote);
  if (!q.program.equals(gachaProgram) || !q.treasury.equals(receipt) || !q.buyer.equals(buyer))
    throw new Error('Quote belongs to another ticket');
  const tokenProgram = q.mint.equals(nativeMint) ? null : paid.tokenProgram;
  if (!q.mint.equals(nativeMint) && !tokenProgram) throw new Error('SPL quote requires mint token program');
  const fixed = pool.equals(poolAddress);
  return [
    Ed25519Program.createInstructionWithPublicKey({
      publicKey: paid.quoteSigner.toBytes(),
      message: paid.quote,
      signature: paid.signature,
    }),
    await program(connection)
      .methods.requestEcvrf(pool, Array.from(requestId), bytes(paid.quote))
      .accountsStrict({
        buyer,
        receipt,
        record: ecvrfRecordAddress(receipt),
        ecvrfConfig: ecvrfConfigAddress(pool),
        inventory: fixed ? pool : null,
        config: fixed ? paidConfigAddress : null,
        machine: fixed ? null : pool,
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
        systemProgram: SystemProgram.programId,
        paymentMint: tokenProgram ? q.mint : null,
        buyerToken: tokenProgram ? associatedTokenAddress(buyer, q.mint, tokenProgram) : null,
        escrowToken: tokenProgram ? associatedTokenAddress(receipt, q.mint, tokenProgram) : null,
        tokenProgram: tokenProgram ?? null,
      })
      .instruction(),
  ];
}

export async function settleEcvrfInstruction(
  connection: Connection,
  payer: PublicKey,
  receipt: PublicKey,
  proof: Uint8Array,
  collection: PublicKey | null = null,
) {
  const sdk = program(connection);
  const recordAddress = ecvrfRecordAddress(receipt);
  const [ticketAccount, recordAccount, slotHashes] = await connection.getMultipleAccountsInfo(
    [receipt, recordAddress, SYSVAR_SLOT_HASHES_PUBKEY],
    'finalized',
  );
  if (!ticketAccount?.owner.equals(gachaProgram) || !recordAccount?.owner.equals(gachaProgram))
    throw new Error('Missing program-owned ECVRF ticket or record');
  const ticket = sdk.coder.accounts.decode<IdlAccounts<Gacha>['ticket']>('ticket', ticketAccount.data);
  const record = sdk.coder.accounts.decode<IdlAccounts<Gacha>['ecvrfRecord']>(
    'ecvrfRecord',
    recordAccount.data,
  );
  if (!record.receipt.equals(receipt) || !ticket.randomness.equals(recordAddress))
    throw new Error('ECVRF record belongs to another ticket');
  if (record.settlement) {
    if (!bytes(record.settlement.proof).equals(bytes(proof)))
      throw new Error('Different proof already delivered');
    return null;
  }
  if (!('pending' in ticket.state)) throw new Error('Ticket is no longer pending');
  const entropy = lookupSlotHash(slotHashes, record.acceptedSlot.toString());
  if (entropy.status !== 'found') throw new Error(`ECVRF admission slot hash is ${entropy.status}`);
  const input = ecvrfInput(bytes(ticket.seed).toString('hex'), entropy.slotHash);
  if (!verifyVRF(bytes(record.publicKey), input, proof)) throw new Error('Invalid RFC 9381 proof');
  const fixed = ticket.pool.equals(poolAddress);
  const { tier, position } = ecvrfWinner(
    {
      kind: fixed ? 'inventory' : 'weighted',
      root: bytes(record.root).toString('hex'),
      oddsVersion: String(ticket.oddsVersion),
      masks: ticket.availableBefore.map(String),
      weights: ticket.weights,
    },
    vrfProofToHash(proof),
  );
  const prize = fixed ? null : machinePrize(ticket.pool, tier, position);
  const slot = prize ? await sdk.account.prize.fetch(prize, 'finalized') : null;
  const asset = slot?.asset ?? assetAddress(position);
  let prizeCollection: PublicKey | null = collectionAddress;
  if (slot) {
    const account = await connection.getAccountInfo(asset, 'finalized');
    if (!account?.owner.equals(coreProgram)) throw new Error('Missing Core prize asset');
    const core = deserializeAssetV1({
      data: account.data,
      executable: account.executable,
      publicKey: umiPublicKey(asset.toBase58()),
      owner: umiPublicKey(account.owner.toBase58()),
      lamports: lamports(account.lamports),
    });
    if (core.key !== Key.AssetV1 || core.owner !== ticket.pool.toBase58())
      throw new Error('Prize asset is outside pool custody');
    const member = core.updateAuthority.type === 'Collection' ? core.updateAuthority.address : null;
    if (collection && collection.toBase58() !== member) throw new Error('Prize collection mismatch');
    prizeCollection = member ? new PublicKey(member) : null;
  }
  return sdk.methods
    .settleEcvrf(Array.from(proof))
    .accountsStrict({
      payer,
      receipt,
      record: recordAddress,
      buyer: ticket.buyer,
      inventory: fixed ? ticket.pool : null,
      machine: fixed ? null : ticket.pool,
      prize,
      rentPayer: slot?.rentPayer ?? null,
      core: {
        asset,
        collection: prizeCollection,
        coreProgram,
      },
      systemProgram: SystemProgram.programId,
    })
    .instruction();
}

export function refundEcvrfInstruction(connection: Connection, pool: PublicKey, receipt: PublicKey) {
  const fixed = pool.equals(poolAddress);
  return program(connection)
    .methods.refundEcvrf()
    .accountsStrict({
      receipt,
      record: ecvrfRecordAddress(receipt),
      inventory: fixed ? pool : null,
      machine: fixed ? null : pool,
    })
    .instruction();
}

export type FixedEcvrfAdmission =
  | { open: true; reason: null }
  | { open: false; reason: 'unconfigured' | 'unsealed' | 'soldOut' | 'pending' };

export function fixedEcvrfAdmission({
  configured,
  sealed,
  inStock,
  requested,
  settled,
}: {
  configured: boolean;
  sealed: boolean;
  inStock: boolean;
  requested: number;
  settled: number;
}): FixedEcvrfAdmission {
  if (!configured) return { open: false, reason: 'unconfigured' };
  if (!sealed) return { open: false, reason: 'unsealed' };
  if (!inStock) return { open: false, reason: 'soldOut' };
  if (requested !== settled) return { open: false, reason: 'pending' };
  return { open: true, reason: null };
}

type EcvrfReadCode =
  | 'rateLimited'
  | 'rpcError'
  | 'transactionNotFound'
  | 'transactionMismatch'
  | 'historyUnavailable'
  | 'ticketNotFound'
  | 'invalidAccount'
  | 'unsupportedTicket';

export class EcvrfReadError extends Error {
  readonly code: EcvrfReadCode;
  constructor(code: EcvrfReadCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'EcvrfReadError';
    this.code = code;
  }
}

const errorCode = (error: unknown) => (error instanceof Error && 'code' in error ? error.code : null);

async function ecvrfRpc<T>(request: Promise<T>) {
  try {
    return await request;
  } catch (cause) {
    // web3.js reports an HTTP status only in the message.
    const limited = errorCode(cause) === 429 || (cause instanceof Error && /^429\b/.test(cause.message));
    throw new EcvrfReadError(limited ? 'rateLimited' : 'rpcError', 'Finalized ECVRF RPC read failed', {
      cause,
    });
  }
}

function decodeEcvrfAccount<N extends keyof IdlAccounts<Gacha>>(
  coder: ReturnType<typeof program>['coder']['accounts'],
  name: N,
  account: Awaited<ReturnType<Connection['getAccountInfo']>>,
) {
  if (!account?.owner.equals(gachaProgram))
    throw new EcvrfReadError('invalidAccount', `Missing program-owned ${name} account`);
  try {
    return coder.decode<IdlAccounts<Gacha>[N]>(name, account.data);
  } catch (cause) {
    throw new EcvrfReadError('invalidAccount', `Invalid ${name} account`, { cause });
  }
}

type RecordFields<T> = {
  [K in keyof T]: T[K] extends number[] ? string : T[K] extends PublicKey ? string : number;
};

/** Write every decoded IDL field in the JSON form of `EcvrfDelivery`. */
function recordFields<T extends Record<string, number | number[] | PublicKey | BN>>(record: T) {
  return Object.fromEntries(
    Object.entries(record).map(([name, value]) => [
      name,
      typeof value === 'number'
        ? value
        : Array.isArray(value)
          ? bytes(value).toString('hex')
          : 'toBase58' in value
            ? value.toBase58()
            : value.toNumber(),
    ]),
  ) as RecordFields<T>;
}

/** Read the fixed pool's admission status from one finalized RPC snapshot. */
export async function readFixedEcvrfAdmission(connection: Connection): Promise<FixedEcvrfAdmission> {
  const coder = program(connection).coder.accounts;
  const {
    value: [poolAccount, configRead],
  } = await ecvrfRpc(
    connection.getMultipleAccountsInfoAndContext([poolAddress, ecvrfConfigAddress(poolAddress)], 'finalized'),
  );
  const pool = decodeEcvrfAccount(coder, 'pool', poolAccount);
  const configAccount = openAccount(configRead);
  if (configAccount) decodeEcvrfAccount(coder, 'ecvrfConfig', configAccount);
  return fixedEcvrfAdmission({
    configured: configAccount !== null,
    sealed: pool.seeded === inventorySize,
    inStock: !pool.available.isZero(),
    requested: pool.queue.length,
    settled: pool.settled,
  });
}

type EcvrfPayment = { mint: string; amount: string };
type EcvrfClaim = {
  recipient: string;
  payment: EcvrfPayment;
  refunded: boolean;
  signature: string;
  slot: number;
};
type FixedEcvrfDrawBase = {
  provider: 'ecvrf';
  replayRule: typeof ecvrfReplayRule;
  id: string;
  pool: string;
  buyer: string;
  requestId: string;
  randomness: string;
  seed: string;
  deadlineSlot: string;
  payment: EcvrfPayment;
  requestSlot: number;
  updatedSlot: number;
  signature: string;
};
type FixedEcvrfWitness = {
  admission: EcvrfAdmission & { kind: 'inventory' };
  candidates: EcvrfCandidate[];
};
export type FixedEcvrfDraw = FixedEcvrfDrawBase &
  (
    | {
        status: 'pending';
        asset: null;
        output: null;
        ecvrf: FixedEcvrfWitness & { settlement: null };
        claim?: never;
      }
    | {
        status: 'refunded';
        asset: null;
        output: null;
        ecvrf: FixedEcvrfWitness & { settlement: null };
        claim?: EcvrfClaim;
      }
    | {
        status: 'settled';
        asset: string;
        output: string;
        ecvrf: FixedEcvrfWitness & { settlement: EcvrfDelivery };
        claim?: EcvrfClaim;
      }
  );
export type ReadEcvrfDrawOptions = {
  ticket: PublicKey;
  /**
   * A saved purchase signature. If finalized history returns no transaction, the SDK cannot tell
   * whether it arrived or was pruned. Use your saved confirmation to make that distinction.
   */
  purchaseSignature?: string;
  settlementSignature?: string;
  refundSignature?: string;
  claimSignature?: string;
  closeSignature?: string;
};
export type FixedEcvrfDrawSnapshot = { finalized: { slot: number }; data: FixedEcvrfDraw };

type ExecutedInstruction = ReturnType<typeof executedInstructions>[number];
type EcvrfTransaction = {
  slot: number;
  instructions: ExecutedInstruction[];
  logs?: string[] | null;
  missingTrace?: boolean;
  /** The answer of the RPC about a transaction with a version that this client does not read. */
  newer?: unknown;
};

function ecvrfTransactions(
  connection: Connection,
  ticket: PublicKey,
  finalizedSlot: number,
  checkSignature = true,
) {
  const transactions = new Map<string, EcvrfTransaction | null>();
  const history: Awaited<ReturnType<Connection['getSignaturesForAddress']>> = [];
  let moreHistory = true;

  async function fetchTransaction(signature: string): Promise<EcvrfTransaction | null> {
    let tx: VersionedTransactionResponse | null;
    try {
      tx = await ecvrfRpc(readTransaction(connection, signature));
    } catch (error) {
      if (error instanceof EcvrfReadError && isNewerTransaction(error.cause))
        return { slot: -1, instructions: [], missingTrace: true, newer: error.cause };
      throw error;
    }
    if (!tx) return null;
    if (checkSignature && tx.transaction.signatures?.[0] !== signature)
      return { slot: tx.slot, instructions: [] };
    try {
      return {
        slot: tx.slot,
        instructions: tx.meta?.err === null ? executedInstructions(tx) : [],
        logs: tx.meta?.logMessages,
        missingTrace: !tx.meta || (tx.meta.err === null && !tx.meta.innerInstructions),
      };
    } catch {
      return { slot: tx.slot, instructions: [], missingTrace: true };
    }
  }

  async function load(signature: string) {
    let tx = transactions.get(signature);
    if (tx === undefined) {
      tx = await fetchTransaction(signature);
      transactions.set(signature, tx);
    }
    return tx;
  }

  return async function locate<T>({
    kind,
    signature,
    minSlot,
    maxSlot = finalizedSlot,
    match,
  }: {
    kind: 'purchase' | 'settlement' | 'refund' | 'claim' | 'close' | 'outcome';
    signature?: string;
    minSlot: number;
    maxSlot?: number;
    match: (ix: ExecutedInstruction) => T | null;
  }) {
    const latestSlot = Math.min(maxSlot, finalizedSlot);
    function find(tx: EcvrfTransaction, signature: string) {
      if (tx.slot < minSlot || tx.slot > latestSlot) return null;
      for (const ix of tx.instructions) {
        if (!ix.program?.equals(gachaProgram)) continue;
        const data = match(ix);
        if (data !== null) return { slot: tx.slot, signature, data, logs: tx.logs };
      }
      return null;
    }
    if (signature !== undefined) {
      const tx = await load(signature);
      if (!tx || tx.slot > finalizedSlot)
        throw new EcvrfReadError('transactionNotFound', `Missing finalized ${kind} transaction ${signature}`);
      const found = find(tx, signature);
      if (found) return found;
      if (
        tx.missingTrace ||
        (kind === 'close' &&
          tx.instructions.some(
            (ix) =>
              ix.program?.equals(gachaProgram) &&
              ix.accounts[0] === ticket.toBase58() &&
              hasPrefix(ix.data, closeTag),
          ))
      )
        throw new EcvrfReadError('historyUnavailable', `Missing finalized execution trace for ${signature}`);
      throw new EcvrfReadError('transactionMismatch', `Transaction ${signature} does not match ${kind}`);
    }
    let newer: unknown;
    for (let i = 0; ; i++) {
      if (i === history.length && moreHistory) {
        const before = history.at(-1)?.signature;
        const page = await ecvrfRpc(
          connection.getSignaturesForAddress(ticket, { before, minContextSlot: finalizedSlot }, 'finalized'),
        );
        history.push(...page);
        moreHistory = page.length === 1000 && page.at(-1)?.signature !== before;
      }
      const entry = history[i];
      if (!entry || entry.slot < minSlot) break;
      if (entry.err !== null || entry.slot > latestSlot) continue;
      const tx = await load(entry.signature);
      newer ??= tx?.newer;
      const found = tx?.slot === entry.slot && find(tx, entry.signature);
      if (found) return found;
    }
    throw new EcvrfReadError(
      'transactionNotFound',
      `No matching finalized ${kind} transaction for ${ticket}`,
      // The step may be in a transaction that this client does not read.
      newer === undefined ? undefined : { cause: newer },
    );
  };
}

type CloseSnapshot = NonNullable<ReturnType<typeof decodeEcvrfCloseEvent>>;

/** Recompute the admission and the selected prize from the account data in an authenticated close. */
export function replayClosedEcvrf({ receipt, ticket, record }: CloseSnapshot) {
  const context: EcvrfQuoteContext = {
    kind: ticket.pool.equals(poolAddress) ? 'inventory' : 'weighted',
    pool: ticket.pool.toBase58(),
    ticket: receipt.toBase58(),
    buyer: ticket.buyer.toBase58(),
    nonce: bytes(ticket.requestId).toString('hex'),
    proceeds: ticket.treasury.toBase58(),
    oddsVersion: ticket.oddsVersion.toString(),
    masks: ticket.availableBefore.map(String),
    weights: ticket.weights,
    deployment: bytes(record.deployment).toString('hex'),
    publicKey: bytes(record.publicKey).toString('hex'),
    root: bytes(record.root).toString('hex'),
    timeout: record.timeout.toString(),
    poolMint: record.poolMint.toBase58(),
    poolPrice: record.poolPrice.toString(),
  };
  const commitments = ecvrfCommitments(
    context,
    bytes(record.quoteDigest),
    BigInt(record.acceptedSlot.toString()),
  );
  if (
    commitments.snapshot !== bytes(record.snapshot).toString('hex') ||
    commitments.seed !== bytes(ticket.seed).toString('hex') ||
    commitments.deadlineSlot !== ticket.deadlineSlot.toString()
  )
    throw new EcvrfReadError('invalidAccount', 'The closed ECVRF snapshot is inconsistent');
  const admission = {
    ...context,
    ...commitments,
    currency: ticket.paymentMint.toBase58(),
    amount: ticket.amount.toString(),
    program: gachaProgram.toBase58(),
  };
  const settlement = record.settlement
    ? {
        ...recordFields(record.settlement),
        asset: ticket.asset.toBase58(),
        tier: ticket.tier,
        position: ticket.position,
        record: ticket.randomness.toBase58(),
      }
    : null;
  if (settlement) replayEcvrfAward(admission, settlement);
  return { admission, settlement };
}

type ProofOutcome =
  | { status: 'settled'; signature: string; slot: number; settlement: EcvrfDelivery }
  | { status: 'refunded'; signature: string; slot: number; settlement: null };

export type EcvrfProof = {
  format: 'ecvrf-proof-1';
  admission: EcvrfAdmission;
  candidates: EcvrfCandidate[] | null;
  outcome: ProofOutcome;
};

type DrawEvents = IdlEvents<Gacha>;

function historicalEvent<N extends keyof DrawEvents>(
  logs: string[] | null | undefined,
  name: N,
  receipt: PublicKey,
): DrawEvents[N] {
  if (!logs || logs.includes('Log truncated'))
    throw new EcvrfReadError('historyUnavailable', `Finalized history lacks the ${name} event`);
  const frames: string[] = [];
  const matches = [];
  for (const log of logs) {
    const open = /^Program (\w+) invoke \[(\d+)\]$/.exec(log);
    if (open) {
      if (Number(open[2]) !== frames.length + 1)
        throw new EcvrfReadError('historyUnavailable', 'Finalized history lacks execution frames');
      frames.push(open[1]);
      continue;
    }
    if (log === `Program ${frames.at(-1)} success`) {
      frames.pop();
      continue;
    }
    if (frames.at(-1) !== gachaProgram.toBase58() || !log.startsWith('Program data: ')) continue;
    const event = historyCoder.events.decode(log.slice(14));
    if (event?.name === name && event.data.receipt instanceof PublicKey && event.data.receipt.equals(receipt))
      matches.push(event.data as DrawEvents[N]);
  }
  if (frames.length || matches.length !== 1)
    throw new EcvrfReadError('historyUnavailable', `Finalized history lacks a complete ${name} event`);
  return matches[0];
}

/** Read the quote from the Ed25519 instruction that an accepted purchase required before it. */
function signedQuote(verifier: ExecutedInstruction['predecessor'] | undefined, quote: Buffer) {
  if (
    !verifier?.program?.equals(Ed25519Program.programId) ||
    quote.length !== QUOTE_LENGTH ||
    verifier.data.length < 16
  )
    return null;
  const keyAt = verifier.data.readUInt16LE(6);
  const signer = verifier.data.subarray(keyAt, keyAt + 32);
  if (signer.length !== 32) return null;
  try {
    return {
      quote: quote.toString('hex'),
      quoteSigner: new PublicKey(signer).toBase58(),
      quoteSignature: ecvrfQuoteSignature(verifier.data, quote, signer).toString('hex'),
    };
  } catch {
    return null;
  }
}

/** The pool terms and the slot hash of a draw. The purchase and settlement instructions omit them. */
type DrawTerms = {
  admission: Pick<
    EcvrfAdmission,
    | 'oddsVersion'
    | 'masks'
    | 'weights'
    | 'deployment'
    | 'publicKey'
    | 'root'
    | 'timeout'
    | 'proceeds'
    | 'poolMint'
    | 'poolPrice'
  >;
  slotHash?: string;
};

function loggedAdmission(logs: string[] | null | undefined, ticket: PublicKey): DrawTerms['admission'] {
  const requested = historicalEvent(logs, 'drawRequested', ticket);
  const bound = historicalEvent(logs, 'ecvrfBound', ticket);
  return {
    oddsVersion: requested.version.toString(),
    masks: bound.available.map(String),
    weights: bound.weights,
    deployment: bytes(bound.deployment).toString('hex'),
    publicKey: bytes(bound.publicKey).toString('hex'),
    root: bytes(bound.root).toString('hex'),
    timeout: bound.timeout.toString(),
    proceeds: bound.proceeds.toBase58(),
    poolMint: bound.poolMint.toBase58(),
    poolPrice: bound.poolPrice.toString(),
  };
}

const settleTag = digest('global:settle_ecvrf').subarray(0, 8);
const refundTag = digest('global:refund_ecvrf').subarray(0, 8);

/** Rebuild what the finalized purchase instruction decides. See `historicalProof` for `known`. */
async function historicalPurchase(
  locate: ReturnType<typeof ecvrfTransactions>,
  { ticket, purchaseSignature }: ReadEcvrfDrawOptions,
  known?: DrawTerms,
) {
  const receipt = ticket.toBase58();
  const randomness = ecvrfRecordAddress(ticket).toBase58();
  const purchase = await locate({
    kind: 'purchase',
    signature: purchaseSignature,
    minSlot: 0,
    match: (ix) =>
      hasPrefix(ix.data, requestTag) && ix.accounts[1] === receipt && ix.accounts[2] === randomness
        ? ix
        : null,
  });
  const { data, accounts, predecessor } = purchase.data;
  const quote = data.subarray(60, 60 + QUOTE_LENGTH);
  const signed = signedQuote(predecessor, quote);
  if (!signed || data.readUInt32LE(56) !== QUOTE_LENGTH)
    throw new EcvrfReadError('transactionMismatch', 'The purchase instruction has no signed quote');
  const pool = new PublicKey(data.subarray(8, 40));
  const terms = known?.admission ?? loggedAdmission(purchase.logs, ticket);
  const context: EcvrfQuoteContext = {
    kind: pool.equals(poolAddress) ? 'inventory' : 'weighted',
    ticket: receipt,
    pool: pool.toBase58(),
    buyer: String(accounts[0]),
    nonce: data.toString('hex', 40, 56),
    // A supplied proof can hold another spelling of a value, so write each one in its canonical form.
    oddsVersion: String(integer(terms.oddsVersion)),
    masks: terms.masks.map((mask) => String(integer(mask))),
    weights: terms.weights,
    deployment: terms.deployment,
    publicKey: terms.publicKey,
    root: terms.root,
    timeout: String(integer(terms.timeout)),
    proceeds: new PublicKey(terms.proceeds).toBase58(),
    poolMint: new PublicKey(terms.poolMint).toBase58(),
    poolPrice: String(integer(terms.poolPrice)),
  };
  const { mint, amount } = decodeQuote(quote);
  const admission: EcvrfAdmission = {
    ...context,
    ...ecvrfCommitments(context, digest(quote), BigInt(purchase.slot)),
    ...signed,
    program: gachaProgram.toBase58(),
    currency: mint.toBase58(),
    amount: String(amount),
    signature: purchase.signature,
  };
  verifyEcvrfAdmission(admission);
  const candidates = admission.kind === 'inventory' ? fixedCandidates(admission.masks[0]) : null;
  return { admission, candidates };
}

/**
 * Build the public proof from the finalized purchase and outcome instructions. The remaining terms come
 * from `known`, or from the program logs without it. Neither source needs trust. The signed quote holds
 * 16 bytes of the digest of the pool terms, and the settled proof verifies only for its own seed and slot
 * hash, which cover the whole digest. `check` can reject the purchase before the outcome is read.
 */
async function historicalProof(
  locate: ReturnType<typeof ecvrfTransactions>,
  options: ReadEcvrfDrawOptions,
  known?: DrawTerms,
  check?: (purchase: Awaited<ReturnType<typeof historicalPurchase>>) => void,
) {
  const { ticket, settlementSignature, refundSignature } = options;
  const receipt = ticket.toBase58();
  const randomness = ecvrfRecordAddress(ticket).toBase58();
  if (settlementSignature !== undefined && refundSignature !== undefined)
    throw new EcvrfReadError('transactionMismatch', 'Expected one purchase outcome');
  const purchase = await historicalPurchase(locate, options, known);
  check?.(purchase);
  const { admission, candidates } = purchase;
  const terminal = await locate({
    kind: 'outcome',
    signature: settlementSignature ?? refundSignature,
    minSlot: Number(admission.acceptedSlot) + 1,
    match: (ix) => {
      if (
        !refundSignature &&
        hasPrefix(ix.data, settleTag) &&
        ix.accounts[1] === receipt &&
        ix.accounts[2] === randomness &&
        ix.accounts[3] === admission.buyer
      )
        return { ix, status: 'settled' as const };
      if (
        !settlementSignature &&
        hasPrefix(ix.data, refundTag) &&
        ix.accounts[0] === receipt &&
        ix.accounts[1] === randomness
      )
        return { ix, status: 'refunded' as const };
      return null;
    },
  });
  const {
    slot,
    signature,
    data: { status, ix: outcomeIx },
  } = terminal;
  let settlement: EcvrfDelivery | null = null;
  if (status === 'settled') {
    const slotHash = known
      ? known.slotHash
      : bytes(historicalEvent(terminal.logs, 'ecvrfDelivered', ticket).slotHash).toString('hex');
    const [, , , , , , prize, , asset] = outcomeIx.accounts;
    if (!slotHash || !asset)
      throw new EcvrfReadError('transactionMismatch', 'The settlement has no slot hash or prize');
    const proof = outcomeIx.data.toString('hex', 8, 88);
    settlement = { ...ecvrfAward(admission, { proof, slotHash, asset, slot }), signature };
    if (admission.kind === 'weighted' && prize !== settlement.prize)
      throw new EcvrfReadError('transactionMismatch', 'The settlement delivered another prize');
  } else if (BigInt(slot) < integer(admission.deadlineSlot)) {
    throw new EcvrfReadError('transactionMismatch', 'The refund is earlier than the deadline');
  }
  const outcome: ProofOutcome = settlement
    ? { status: 'settled', signature, slot, settlement }
    : { status: 'refunded', signature, slot, settlement: null };
  return { format: 'ecvrf-proof-1', admission, candidates, outcome } satisfies EcvrfProof;
}

function sameProof(actual: unknown, expected: unknown): boolean {
  if (!expected || typeof expected !== 'object') return actual === expected;
  if (!actual || typeof actual !== 'object' || Array.isArray(actual) !== Array.isArray(expected))
    return false;
  const fields = Object.entries(expected);
  return (
    Object.keys(actual).length === fields.length &&
    fields.every(
      ([key, value]) =>
        Object.hasOwn(actual, key) && sameProof((actual as Record<string, unknown>)[key], value),
    )
  );
}

/** Read the canonical public proof before closing, using finalized transactions only. */
export async function readEcvrfProof(
  connection: Connection,
  options: ReadEcvrfDrawOptions,
): Promise<EcvrfProof> {
  const slot = await ecvrfRpc(connection.getSlot('finalized'));
  return historicalProof(ecvrfTransactions(connection, options.ticket, slot), options);
}

/** Recreate the same proof after a third party closes both accounts. */
export async function restoreEcvrfProof(
  connection: Connection,
  options: ReadEcvrfDrawOptions,
): Promise<EcvrfProof> {
  const slot = await ecvrfRpc(connection.getSlot('finalized'));
  const transactions = ecvrfTransactions(connection, options.ticket, slot);
  const { data } = await readClosedEcvrf(transactions, options);
  const replay = replayClosedEcvrf(data);
  const proof = await historicalProof(closedHistory(transactions, options.ticket), options, {
    admission: replay.admission,
    slotHash: replay.settlement?.slotHash,
  });
  const {
    quote: _quote,
    quoteSigner: _quoteSigner,
    quoteSignature: _quoteSignature,
    signature: _purchaseSignature,
    ...admission
  } = proof.admission;
  const settlement = proof.outcome.settlement;
  const { signature: _, ...delivery } = settlement ?? {};
  if (!sameProof(admission, replay.admission) || !sameProof(settlement ? delivery : null, replay.settlement))
    throw new EcvrfReadError('transactionMismatch', 'The purchase history and close event differ');
  return proof;
}

/** Verify every field of a public proof against the expected purchase without account reads. */
export async function verifyEcvrfProof(
  connection: Connection,
  proof: EcvrfProof,
  { ticket, purchaseSignature }: { ticket: PublicKey; purchaseSignature: string },
) {
  try {
    if (
      proof.admission.ticket !== ticket.toBase58() ||
      !purchaseSignature ||
      proof.admission.signature !== purchaseSignature ||
      !proof.outcome.signature
    )
      return { status: 'mismatch' as const };
    const slot = await ecvrfRpc(connection.getSlot('finalized'));
    const { admission, outcome } = proof;
    const expected = await historicalProof(
      ecvrfTransactions(connection, ticket, slot),
      {
        ticket,
        purchaseSignature,
        settlementSignature: outcome.status === 'settled' ? outcome.signature : undefined,
        refundSignature: outcome.status === 'refunded' ? outcome.signature : undefined,
      },
      { admission, slotHash: outcome.settlement?.slotHash },
      // A changed purchase is a mismatch even when the history of the outcome is incomplete.
      (purchase) => {
        if (!sameProof({ admission, candidates: proof.candidates }, purchase))
          throw new EcvrfReadError('transactionMismatch', 'The proof differs from the finalized purchase');
      },
    );
    return { status: sameProof(proof, expected) ? ('verified' as const) : ('mismatch' as const) };
  } catch (error) {
    const unavailable =
      error instanceof EcvrfReadError &&
      ['historyUnavailable', 'rpcError', 'rateLimited', 'transactionNotFound'].includes(error.code);
    return { status: unavailable ? ('unavailable' as const) : ('mismatch' as const) };
  }
}

// Browsers poll a pending draw, and deriving 100 addresses on every read would block the page.
const prizeAddresses: string[] = [];

function fixedCandidates(available: string) {
  const mask = BigInt(available);
  const candidates: EcvrfCandidate[] = [];
  for (let serial = 1; serial <= inventorySize; serial++) {
    if (!(mask & (1n << BigInt(serial - 1)))) continue;
    const asset = (prizeAddresses[serial] ??= assetAddress(serial).toBase58());
    candidates.push({ tier: 0, position: serial, prize: asset, asset });
  }
  return candidates;
}

const requestTag = digest('global:request_ecvrf').subarray(0, 8);

async function readClosedEcvrf(
  locate: ReturnType<typeof ecvrfTransactions>,
  { ticket, purchaseSignature, closeSignature }: ReadEcvrfDrawOptions,
) {
  try {
    return await locate({
      kind: 'close',
      signature: closeSignature,
      minSlot: 0,
      match: (ix) => {
        const event = decodeEcvrfCloseEvent(trace(ix), ix.parent && trace(ix.parent));
        return event?.receipt.equals(ticket) ? event : null;
      },
    });
  } catch (error) {
    if (!(error instanceof EcvrfReadError) || error.code !== 'transactionNotFound') throw error;
    const receipt = ticket.toBase58();
    try {
      await locate({
        kind: 'purchase',
        signature: purchaseSignature,
        minSlot: 0,
        match: (ix) => (ix.accounts[1] === receipt && hasPrefix(ix.data, requestTag) ? true : null),
      });
    } catch (cause) {
      if (
        cause instanceof EcvrfReadError &&
        (cause.code === 'transactionNotFound' || cause.code === 'transactionMismatch')
      )
        throw new EcvrfReadError('ticketNotFound', `Missing finalized ticket ${ticket}`);
      throw cause;
    }
    throw new EcvrfReadError('historyUnavailable', `Missing finalized closure history for ${ticket}`);
  }
}

/** A close proves that the earlier transactions exist, so one that is not found is missing history. */
function closedHistory(
  locate: ReturnType<typeof ecvrfTransactions>,
  ticket: PublicKey,
): ReturnType<typeof ecvrfTransactions> {
  return async (query) => {
    try {
      return await locate(query);
    } catch (error) {
      if (error instanceof EcvrfReadError && error.code === 'transactionNotFound')
        throw new EcvrfReadError(
          'historyUnavailable',
          `Missing finalized ${query.kind} history for ${ticket}`,
        );
      throw error;
    }
  };
}

/** Read one fixed-pool ECVRF purchase and its finalized outcome. */
export async function readEcvrfDraw(
  connection: Connection,
  options: ReadEcvrfDrawOptions,
): Promise<FixedEcvrfDrawSnapshot> {
  const {
    ticket: address,
    purchaseSignature,
    settlementSignature,
    refundSignature,
    claimSignature,
    closeSignature,
  } = options;
  const recordKey = ecvrfRecordAddress(address);
  const { context: finalized, value } = await ecvrfRpc(
    connection.getMultipleAccountsInfoAndContext([address, recordKey], 'finalized'),
  );
  const [ticketAccount, recordAccount] = value.map(openAccount);
  const accountsClosed = !ticketAccount && !recordAccount;
  const transactions = ecvrfTransactions(connection, address, finalized.slot, accountsClosed);
  const closed = accountsClosed ? await readClosedEcvrf(transactions, options) : null;
  const locate = closed ? closedHistory(transactions, address) : transactions;
  const { accounts, instruction } = program(connection).coder;
  const ticket = closed?.data.ticket ?? decodeEcvrfAccount(accounts, 'ticket', ticketAccount);
  if (!ticket.pool.equals(poolAddress))
    throw new EcvrfReadError('unsupportedTicket', `Ticket ${address} belongs to a weighted pool`);
  if (!closed && !recordAccount)
    throw new EcvrfReadError('unsupportedTicket', `Ticket ${address} was not purchased through ECVRF`);
  const record = closed?.data.record ?? decodeEcvrfAccount(accounts, 'ecvrfRecord', recordAccount);
  if (
    !record.receipt.equals(address) ||
    !ticket.randomness.equals(recordKey) ||
    !machineTicket(ticket.pool, ticket.buyer, bytes(ticket.requestId)).equals(address)
  )
    throw new EcvrfReadError('invalidAccount', `Ticket ${address} does not match its ECVRF record`);

  const pending = 'pending' in ticket.state;
  const won = 'won' in ticket.state;
  const refunded = 'refunded' in ticket.state;
  const settlement = record.settlement;
  if ((!pending && !won && !refunded) || won !== !!settlement || (pending && ticket.claimed))
    throw new EcvrfReadError('invalidAccount', `Unexpected ECVRF state for ${address}`);
  if ((won && refundSignature !== undefined) || (refunded && settlementSignature !== undefined))
    throw new EcvrfReadError('transactionMismatch', `Ticket ${address} has the other finalized outcome`);
  if (
    (pending && (settlementSignature ?? refundSignature) !== undefined) ||
    (!ticket.claimed && claimSignature !== undefined) ||
    (!closed && closeSignature !== undefined)
  )
    throw new EcvrfReadError(
      'transactionNotFound',
      `Finalized ticket ${address} does not reflect a supplied signature`,
    );

  const id = address.toBase58();
  const pool = poolAddress.toBase58();
  const buyer = ticket.buyer.toBase58();
  const randomness = recordKey.toBase58();
  const recipient = (refunded ? ticket.buyer : ticket.treasury).toBase58();
  const asset = ticket.asset.toBase58();
  const payment = { mint: ticket.paymentMint.toBase58(), amount: ticket.amount.toString() };
  const requestSlot = record.acceptedSlot.toNumber();
  const deadlineSlot = ticket.deadlineSlot.toString();
  const seed = bytes(ticket.seed).toString('hex');
  const quoteDigest = bytes(record.quoteDigest);
  const purchase = await locate({
    kind: 'purchase',
    signature: purchaseSignature,
    minSlot: requestSlot,
    maxSlot: requestSlot,
    match: ({ data, accounts, predecessor }) => {
      if (
        accounts[0] !== buyer ||
        accounts[1] !== id ||
        accounts[2] !== randomness ||
        accounts[3] !== ecvrfConfigAddress(ticket.pool).toBase58() ||
        accounts[5] !== pool
      )
        return null;
      const quote = data.subarray(60, 60 + QUOTE_LENGTH);
      if (
        !hasPrefix(
          data,
          instruction.encode('requestEcvrf', { poolKey: ticket.pool, requestId: ticket.requestId, quote }),
        ) ||
        !digest(quote).equals(quoteDigest)
      )
        return null;
      return signedQuote(predecessor, quote);
    },
  });
  const snapshot = bytes(record.snapshot);
  const quoteContext = {
    kind: 'inventory' as const,
    deployment: bytes(record.deployment).toString('hex'),
    pool,
    ticket: id,
    buyer,
    nonce: bytes(ticket.requestId).toString('hex'),
    publicKey: bytes(record.publicKey).toString('hex'),
    root: bytes(record.root).toString('hex'),
    proceeds: ticket.treasury.toBase58(),
    timeout: record.timeout.toString(),
    poolMint: record.poolMint.toBase58(),
    poolPrice: record.poolPrice.toString(),
    masks: ticket.availableBefore.map(String),
    weights: ticket.weights,
    oddsVersion: ticket.oddsVersion.toString(),
  };
  const admission = {
    ...quoteContext,
    ...purchase.data,
    program: gachaProgram.toBase58(),
    acceptedSlot: record.acceptedSlot.toString(),
    deadlineSlot,
    snapshot: snapshot.toString('hex'),
    quoteBinding: ecvrfQuoteBinding(quoteContext, snapshot).toString('hex'),
    quoteDigest: quoteDigest.toString('hex'),
    seed,
    currency: payment.mint,
    amount: payment.amount,
    signature: purchase.signature,
  } satisfies FixedEcvrfWitness['admission'];
  const candidates = fixedCandidates(admission.masks[0]);
  const base: FixedEcvrfDrawBase = {
    provider: 'ecvrf',
    replayRule: ecvrfReplayRule,
    id,
    pool,
    buyer,
    requestId: admission.nonce,
    randomness,
    seed,
    deadlineSlot,
    payment,
    requestSlot,
    updatedSlot: requestSlot,
    signature: purchase.signature,
  };
  const ecvrf = { admission, candidates, settlement: null };
  const head = { slot: finalized.slot };
  if (pending)
    return { finalized: head, data: { ...base, status: 'pending', asset: null, output: null, ecvrf } };

  const outcomeData = settlement
    ? instruction.encode('settleEcvrf', { proof: settlement.proof })
    : instruction.encode('refundEcvrf', {});
  const settlementSlot = settlement?.slot.toNumber();
  const outcome = await locate({
    kind: settlement ? 'settlement' : 'refund',
    signature: settlement ? settlementSignature : refundSignature,
    minSlot: settlementSlot ?? ticket.deadlineSlot.toNumber(),
    maxSlot: settlementSlot,
    match: ({ data, accounts }) => {
      const sameTicket = settlement
        ? accounts[1] === id &&
          accounts[2] === randomness &&
          accounts[3] === buyer &&
          accounts[4] === pool &&
          accounts[8] === asset
        : accounts[0] === id && accounts[1] === randomness && accounts[2] === pool;
      return sameTicket && hasPrefix(data, outcomeData) ? true : null;
    },
  });
  const claimData = instruction.encode('claimPayment', {});
  const claimTx = ticket.claimed
    ? await locate({
        kind: 'claim',
        signature: claimSignature,
        minSlot: outcome.slot,
        match: ({ data, accounts }) =>
          hasPrefix(data, claimData) &&
          accounts[0] === pool &&
          accounts[1] === id &&
          accounts[2] === buyer &&
          accounts[3] === recipient &&
          accounts[4] === (ticket.paymentMint.equals(nativeMint) ? gachaProgram.toBase58() : payment.mint)
            ? true
            : null,
      })
    : null;
  const outcomeDraw = {
    ...base,
    updatedSlot: outcome.slot,
    signature: outcome.signature,
    ...(claimTx && {
      claim: { recipient, payment, refunded, signature: claimTx.signature, slot: claimTx.slot },
    }),
  };
  if (!settlement)
    return {
      finalized: head,
      data: { ...outcomeDraw, status: 'refunded', asset: null, output: null, ecvrf },
    };

  const delivery: EcvrfDelivery = {
    ...recordFields(settlement),
    asset,
    tier: ticket.tier,
    position: ticket.position,
    record: randomness,
    signature: outcome.signature,
  };
  return {
    finalized: head,
    data: {
      ...outcomeDraw,
      status: 'settled',
      asset,
      output: delivery.output,
      ecvrf: { ...ecvrf, settlement: delivery },
    },
  };
}

const purchaseRejections = {
  WaitForHead: 'pending',
  SoldOut: 'soldOut',
  PoolNotSealed: 'unsealed',
  WrongRequest: 'staleQuote',
  QuoteExpired: 'expiredQuote',
} as const;
export type EcvrfPurchaseRejection = (typeof purchaseRejections)[keyof typeof purchaseRejections] | 'other';

// Gacha links the Payments quote validator, so its own frame also fails with Payments codes.
const purchaseErrors = new Map([
  [idl.address, [...idl.errors, ...paymentsIdl.errors]],
  [paymentsIdl.address, paymentsIdl.errors],
]);

const isRejection = (name: string): name is keyof typeof purchaseRejections =>
  Object.hasOwn(purchaseRejections, name);

function purchaseLogs(error: unknown): unknown[] {
  if (!error || typeof error !== 'object') return [];
  if ('meta' in error) return purchaseLogs(error.meta);
  if ('data' in error) return purchaseLogs(error.data);
  if ('err' in error && error.err === null) return [];
  const logs = 'logMessages' in error ? error.logMessages : 'logs' in error ? error.logs : null;
  return Array.isArray(logs) ? logs : [];
}

/**
 * Classify a rejected ECVRF purchase by the program and code in its logs. Accepts a `SendTransactionError`,
 * a JSON-RPC preflight error, a simulation value, or a finalized transaction or its `meta`.
 */
export function classifyEcvrfPurchaseError(error: unknown): EcvrfPurchaseRejection {
  // A failed CPI aborts its callers, so the first failure line names the program that raised the error.
  for (const log of purchaseLogs(error)) {
    const failure = /^Program (\w+) failed: custom program error: (0x[0-9a-f]+)$/.exec(String(log));
    if (!failure) continue;
    const name = purchaseErrors.get(failure[1])?.find(({ code }) => code === Number(failure[2]))?.name;
    return name && isRejection(name) ? purchaseRejections[name] : 'other';
  }
  return 'other';
}
