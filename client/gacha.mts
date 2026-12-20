import type { Gacha } from './types/gacha';
import type { SignedQuote } from './payments.mjs';
import { type IdlAccounts, Program } from '@anchor-lang/core';
import { verifyVRF, vrfProofToHash } from '@collectorcrypt/ecvrf';
import { deserializeAssetV1, Key } from '@metaplex-foundation/mpl-core';
import { lamports, publicKey as umiPublicKey } from '@metaplex-foundation/umi';
import { ed25519 } from '@noble/curves/ed25519';
import { sha256 } from '@noble/hashes/sha256';
import bs58 from 'bs58';
import { Buffer } from 'buffer';
import {
  type Connection,
  Ed25519Program,
  PublicKey,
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
  readPaidConfig,
} from './payments.mjs';
import idl from './idl/gacha.json' with { type: 'json' };

export const gachaProgram = new PublicKey(idl.address);
export const oraoProgram = new PublicKey('VRFzZoJdhFWL8rkvu87LpKM3RbcVezpMEc6X5GVDr7y');
type Bytes = string | Uint8Array | number[];
const bytes = (value: Bytes) => (typeof value === 'string' ? Buffer.from(value) : Buffer.from(value));
const pda = (program: PublicKey, ...seeds: Uint8Array[]) =>
  PublicKey.findProgramAddressSync(seeds, program)[0];
export const poolAddress = pda(gachaProgram, bytes('pool'));
export const collectionAddress = pda(gachaProgram, bytes('collection'));
export const oracleNetwork = pda(oraoProgram, bytes('orao-vrf-network-configuration'));
export const inventorySize = 100;
const program = (connection: Connection) => new Program<Gacha>(idl, { connection });
export const digest = (...parts: Bytes[]) => Buffer.from(sha256(Buffer.concat(parts.map(bytes))));

export function assetAddress(serial: number) {
  if (!Number.isInteger(serial) || serial < 1 || serial > inventorySize)
    throw new RangeError('Invalid inventory serial');
  return pda(gachaProgram, bytes('coin'), bytes([serial]));
}

export function receiptAddress(buyer: PublicKey, requestId: Uint8Array) {
  if (!(requestId instanceof Uint8Array) || requestId.length !== 16)
    throw new RangeError('Expected 16 request bytes');
  return pda(gachaProgram, bytes('request'), buyer.toBuffer(), requestId);
}

export function oracleAddress(root: Uint8Array | number[], receipt: PublicKey) {
  const seed = digest('luster-inventory/request', root, receipt.toBuffer());
  return { seed, randomness: pda(oraoProgram, bytes('orao-vrf-randomness-request'), seed) };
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
export function machineOracle(receipt: PublicKey, version: bigint) {
  const seed = digest('luster-machine/request', receipt.toBytes(), le64(version));
  return { seed, randomness: pda(oraoProgram, bytes('orao-vrf-randomness-request'), seed) };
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
export function encodeMachineQuote(
  pool: PublicKey,
  state: Pick<IdlAccounts<Gacha>['machine'], 'version' | 'currencyMint' | 'decimals' | 'price'>,
  fields: Omit<Parameters<typeof encodeQuote>[1], 'treasury' | 'requestId'> & { requestId: Uint8Array },
) {
  const treasury = machineTicket(pool, fields.buyer, fields.requestId);
  const commitment = digest(
    'luster-machine/quote',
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
  ticket: { availableBefore: readonly (bigint | { toString(): string })[]; weights: readonly number[] },
  provider: 'orao' | 'magicblock' = 'orao',
) {
  if (provider === 'magicblock') {
    if (output.length !== 32) throw new RangeError('Expected 32 MagicBlock bytes');
  } else if (output.length !== 64) throw new RangeError('Expected 64 ORAO bytes');
  function sample(domain: string, bound: number) {
    const n = BigInt(bound),
      threshold = (1n << 64n) % n;
    let hash = digest('luster-machine/select', domain, output);
    for (;;) {
      for (let i = 0; i < 32; i += 8) {
        const value = hash.readBigUInt64LE(i);
        if (value >= threshold) return Number(value % n);
      }
      if (provider === 'orao') throw new Error('Sampling exhausted');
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
export function readReceipt(connection: Connection, receipt: PublicKey) {
  return program(connection).account.receipt.fetchNullable(receipt);
}

export function closeFixedOracleRequestsInstruction(connection: Connection, admin: PublicKey) {
  return program(connection)
    .methods.closeFixedOracleRequests()
    .accountsStrict({ admin, pool: poolAddress, systemProgram: SystemProgram.programId })
    .instruction();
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
    (!quote.program.equals(gachaProgram) ||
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
  receipt: Pick<IdlAccounts<Gacha>['receipt'], 'randomness' | 'buyer' | 'seed'>,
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
  const info = await connection.getAccountInfo(address);
  if (!info?.owner.equals(gachaProgram)) throw new Error('Invalid queued receipt');
  if (info.data.subarray(0, 8).equals(digest('account:Ticket').subarray(0, 8))) {
    const ticket = await program(connection).account.ticket.fetch(address);
    if (ticket.randomness.equals(ecvrfRecordAddress(address))) return null;
    const result = await readMagicResult(connection, address);
    if (!result.acceptedSlot) return null;
    const serial = selectSerial(Uint8Array.from(result.output), pool.available);
    const asset = assetAddress(serial);
    const instruction = await program(connection)
      .methods.settleMagic()
      .accountsStrict({
        payer,
        pool: poolAddress,
        receipt: address,
        randomness: ticket.randomness,
        buyer: ticket.buyer,
        asset,
        coreProgram,
        collection: collectionAddress,
        systemProgram: SystemProgram.programId,
      })
      .instruction();
    return { receipt: address, serial, asset, instruction };
  }
  const receipt = program(connection).coder.accounts.decode<IdlAccounts<Gacha>['receipt']>(
    'receipt',
    info.data,
  );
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

export const magicProgram = new PublicKey('Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz');
export const magicResultAddress = (receipt: PublicKey) =>
  pda(gachaProgram, bytes('magic-result'), receipt.toBytes());
export function readMagicResult(connection: Connection, receipt: PublicKey) {
  return program(connection).account.magicResult.fetch(magicResultAddress(receipt));
}

/** The price signer chooses the queue and commits to the proceeds wallet and pool terms. */
export async function encodeMagicQuote(
  connection: Connection,
  pool: PublicKey,
  queue: PublicKey,
  fields: Omit<Parameters<typeof encodeInventoryQuote>[0], 'treasury'>,
) {
  const fixed = pool.equals(poolAddress);
  const receipt = machineTicket(pool, fields.buyer, fields.requestId);
  const state = fixed ? null : await program(connection).account.machine.fetch(pool);
  const inventory = fixed ? await readPool(connection) : null;
  const treasury = state?.treasury ?? (await readPaidConfig(connection))?.treasury;
  if (!treasury || (fixed && !inventory)) throw new Error('Pool or payment configuration unavailable');
  const seed = digest(
    'luster/magic-request',
    pool.toBytes(),
    receipt.toBytes(),
    queue.toBytes(),
    treasury.toBytes(),
    inventory?.root ?? new Uint8Array(32),
    le64(BigInt(state?.version.toString() ?? 0)),
    le64(BigInt(state?.policy.timeoutSlots.toString() ?? 96)),
    (state?.currencyMint ?? PublicKey.default).toBytes(),
    [state?.decimals ?? 0],
    le64(BigInt(state?.price.toString() ?? 0)),
  );
  return encodeInventoryQuote({ ...fields, treasury: receipt, requestId: seed.subarray(0, 16) });
}

export async function requestMagicInstructions(
  connection: Connection,
  pool: PublicKey,
  buyer: PublicKey,
  requestId: Uint8Array,
  queue: PublicKey,
  paid: SignedQuote,
) {
  const receipt = machineTicket(pool, buyer, requestId);
  const q = decodeQuote(paid.quote);
  if (!q.program.equals(gachaProgram) || !q.treasury.equals(receipt) || !q.buyer.equals(buyer))
    throw new Error('Quote belongs to another ticket');
  const spl = !q.mint.equals(nativeMint);
  if (spl && !paid.tokenProgram) throw new Error('SPL quote requires mint token program');
  const fixed = pool.equals(poolAddress);
  const inventory = fixed ? await readPool(connection) : null;
  const tail = inventory?.queue.slice(inventory.settled).at(-1);
  const previousResult = tail ? magicResultAddress(tail) : null;
  if (previousResult && !(await connection.getAccountInfo(previousResult))?.owner.equals(gachaProgram))
    throw new Error('Wait for the pending ORAO reservation to settle');
  return [
    Ed25519Program.createInstructionWithPublicKey({
      publicKey: paid.quoteSigner.toBytes(),
      message: paid.quote,
      signature: paid.signature,
    }),
    await program(connection)
      .methods.requestMagic(pool, Array.from(requestId), bytes(paid.quote))
      .accountsStrict({
        buyer,
        receipt,
        randomness: magicResultAddress(receipt),
        previousResult,
        oracleQueue: queue,
        inventory: fixed ? pool : null,
        config: fixed ? paidConfigAddress : null,
        machine: fixed ? null : pool,
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
        programIdentity: pda(gachaProgram, bytes('identity')),
        vrfProgram: magicProgram,
        slotHashes: SYSVAR_SLOT_HASHES_PUBKEY,
        systemProgram: SystemProgram.programId,
        paymentMint: spl ? q.mint : null,
        buyerToken: spl ? associatedTokenAddress(buyer, q.mint, paid.tokenProgram!) : null,
        escrowToken: spl ? associatedTokenAddress(receipt, q.mint, paid.tokenProgram!) : null,
        tokenProgram: spl ? paid.tokenProgram! : null,
      })
      .instruction(),
  ];
}

export function refundMagicInstruction(connection: Connection, pool: PublicKey, receipt: PublicKey) {
  const fixed = pool.equals(poolAddress);
  return program(connection)
    .methods.refundMagic()
    .accountsStrict({
      receipt,
      randomness: magicResultAddress(receipt),
      inventory: fixed ? pool : null,
      machine: fixed ? null : pool,
    })
    .instruction();
}

export async function fulfillMagicInstruction(
  connection: Connection,
  payer: PublicKey,
  receipt: PublicKey,
  collection: PublicKey | null,
) {
  const p = program(connection);
  const [ticket, result] = await Promise.all([
    p.account.ticket.fetch(receipt),
    readMagicResult(connection, receipt),
  ]);
  if (!result.acceptedSlot) throw new Error('MagicBlock result is pending');
  const { tier, position } = replayMachineDraw(Uint8Array.from(result.output), ticket, 'magicblock');
  const prize = machinePrize(ticket.pool, tier, position);
  const slot = await p.account.prize.fetch(prize);
  return p.methods
    .fulfillMagicTicket()
    .accountsStrict({
      payer,
      pool: ticket.pool,
      receipt,
      randomness: ticket.randomness,
      buyer: ticket.buyer,
      prize,
      rentPayer: slot.rentPayer,
      core: { asset: slot.asset, coreProgram, collection },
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
  input: string;
  currency: string;
  amount: string;
  signature: string;
};

export type EcvrfCandidate = { tier: number; position: number; prize: string; asset: string };

export type EcvrfDelivery = EcvrfCandidate & {
  proof: string;
  output: string;
  commitment: string;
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
  const snapshot = snapshotDigest(draw);
  const binding = ecvrfQuoteBinding(draw, snapshot);
  const quote = fixedHex(draw.quote, 168);
  const q = decodeQuote(quote);
  const quoteDigest = digest(quote);
  const slot = integer(draw.acceptedSlot);
  if (
    !q.program.equals(gachaProgram) ||
    !q.buyer.equals(buyer) ||
    !q.treasury.equals(ticket) ||
    q.mint.toBase58() !== draw.currency ||
    q.amount !== integer(draw.amount) ||
    q.amount <= 0n ||
    (draw.kind === 'weighted' && draw.currency === draw.poolMint && q.amount !== integer(draw.poolPrice)) ||
    !bytes(q.requestId).equals(binding.subarray(0, 16)) ||
    !ed25519.verify(fixedHex(draw.quoteSignature, 64), quote, new PublicKey(draw.quoteSigner).toBytes(), {
      zip215: false,
    })
  )
    throw new Error('Invalid ECVRF purchase quote');
  const input = digest('luster/gacha/ecvrf/input/1', binding, quoteDigest, le64(slot));
  if (
    snapshot.toString('hex') !== draw.snapshot ||
    binding.toString('hex') !== draw.quoteBinding ||
    quoteDigest.toString('hex') !== draw.quoteDigest ||
    input.toString('hex') !== draw.input ||
    slot + integer(draw.timeout) !== integer(draw.deadlineSlot)
  )
    throw new Error('Admission commitment does not match');
  return input;
}

export function ecvrfWinner(snapshot: EcvrfSnapshot, output: Uint8Array) {
  if (output.length !== 64) throw new Error('Invalid RFC 9381 output length');
  const seed = digest('luster/gacha/ecvrf/selection/1', output);
  return snapshot.kind === 'inventory'
    ? { tier: 0, position: selectSerial(seed, integer(snapshot.masks[0])) }
    : replayMachineDraw(
        seed,
        { availableBefore: snapshot.masks.map(integer), weights: snapshot.weights },
        'magicblock',
      );
}

function verifyEcvrfAward(draw: EcvrfAdmission, delivered: EcvrfDelivery): EcvrfCandidate {
  const input = verifyEcvrfAdmission(draw);
  const ticket = new PublicKey(draw.ticket);
  const pool = new PublicKey(draw.pool);
  const publicKey = fixedHex(draw.publicKey, 32);
  const proof = fixedHex(delivered.proof, 80);
  if (!verifyVRF(publicKey, input, proof)) throw new Error('Invalid RFC 9381 proof');
  const output = bytes(vrfProofToHash(proof));
  const { tier, position } = ecvrfWinner(draw, output);
  const fixed = draw.kind === 'inventory';
  const prize = (fixed ? assetAddress(position) : machinePrize(pool, tier, position)).toBase58();
  if (
    prize !== delivered.prize ||
    (fixed && delivered.asset !== prize) ||
    tier !== delivered.tier ||
    position !== delivered.position ||
    !output.equals(fixedHex(delivered.output, 64)) ||
    delivered.record !== ecvrfRecordAddress(ticket).toBase58() ||
    !Number.isSafeInteger(delivered.slot) ||
    BigInt(delivered.slot) < integer(draw.acceptedSlot) ||
    BigInt(delivered.slot) >= integer(draw.deadlineSlot)
  )
    throw new Error('ECVRF result does not match delivered prize');
  const commitment = digest(
    'luster/gacha/ecvrf/commit/1',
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
    new PublicKey(delivered.asset).toBytes(),
  ).toString('hex');
  if (commitment !== delivered.commitment) throw new Error('ECVRF delivery commitment mismatch');
  return { tier, position, prize, asset: delivered.asset };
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

function executedInstructions(tx: VersionedTransactionResponse) {
  const message = tx.transaction.message;
  const keys = message.getAccountKeys({ accountKeysFromLookups: tx.meta?.loadedAddresses });
  const top = message.compiledInstructions.map((ix) => ({
    program: keys.get(ix.programIdIndex),
    accounts: ix.accountKeyIndexes.map((index) => keys.get(index)?.toBase58()),
    data: bytes(ix.data),
  }));
  const inner = new Map((tx.meta?.innerInstructions ?? []).map((ix) => [ix.index, ix.instructions]));
  return top.flatMap((ix, index) =>
    [
      ix,
      ...(inner.get(index) ?? []).map((cpi) => ({
        program: keys.get(cpi.programIdIndex),
        accounts: cpi.accounts.map((account) => keys.get(account)?.toBase58()),
        data: bytes(bs58.decode(cpi.data)),
      })),
    ].map((instruction) => ({ ...instruction, predecessor: top[index - 1] })),
  );
}

/** Match the canonical witness against program-owned state from finalized RPC. */
export async function readEcvrfAdmissionState(connection: Connection, draw: EcvrfAdmission) {
  const input = verifyEcvrfAdmission(draw);
  const address = new PublicKey(draw.ticket);
  const recordAddress = ecvrfRecordAddress(address);
  const pool = new PublicKey(draw.pool);
  const [accounts, tx] = await Promise.all([
    connection.getMultipleAccountsInfo([address, recordAddress, ecvrfConfigAddress(pool)], 'finalized'),
    connection.getTransaction(draw.signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 }),
  ]);
  const [ticketAccount, recordAccount, configAccount] = accounts;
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
        ix.data.equals(request) &&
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
    !bytes(ticket.seed).equals(input) ||
    bytes(record.publicKey).toString('hex') !== draw.publicKey ||
    bytes(config.publicKey).toString('hex') !== draw.publicKey ||
    bytes(record.deployment).toString('hex') !== draw.deployment ||
    bytes(config.deployment).toString('hex') !== draw.deployment ||
    bytes(record.snapshot).toString('hex') !== draw.snapshot ||
    bytes(record.quoteDigest).toString('hex') !== draw.quoteDigest ||
    record.acceptedSlot.toString() !== draw.acceptedSlot
  )
    throw new Error('ECVRF witness differs from finalized account state');
  return { input, ticket, record };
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
  const { ticket, record } = await readEcvrfAdmissionState(connection, draw);
  const settled = record.settlement;
  const tx = await connection.getTransaction(delivered.signature, {
    commitment: 'finalized',
    maxSupportedTransactionVersion: 0,
  });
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
    tx?.slot !== delivered.slot ||
    tx.meta?.err !== null ||
    !executedInstructions(tx).some(
      (ix) =>
        ix.program?.equals(gachaProgram) &&
        ix.data.equals(Buffer.concat([settleTag, fixedHex(delivered.proof, 80)])) &&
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
  const [ticket, record] = await Promise.all([
    sdk.account.ticket.fetch(receipt, 'finalized'),
    readEcvrfRecord(connection, receipt),
  ]);
  const recordAddress = ecvrfRecordAddress(receipt);
  if (!record.receipt.equals(receipt) || !ticket.randomness.equals(recordAddress))
    throw new Error('ECVRF record belongs to another ticket');
  if (record.settlement) {
    if (!bytes(record.settlement.proof).equals(bytes(proof)))
      throw new Error('Different proof already delivered');
    return null;
  }
  if (!('pending' in ticket.state)) throw new Error('Ticket is no longer pending');
  if (!verifyVRF(bytes(record.publicKey), bytes(ticket.seed), proof))
    throw new Error('Invalid RFC 9381 proof');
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
