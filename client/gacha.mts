import type { Gacha } from './types/gacha';
import type { SignedQuote } from './payments.mjs';
import { type BN, type IdlAccounts, Program } from '@anchor-lang/core';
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
function recordFields<T extends Record<string, number[] | PublicKey | BN>>(record: T) {
  return Object.fromEntries(
    Object.entries(record).map(([name, value]) => [
      name,
      Array.isArray(value)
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
    value: [poolAccount, configAccount],
  } = await ecvrfRpc(
    connection.getMultipleAccountsInfoAndContext([poolAddress, ecvrfConfigAddress(poolAddress)], 'finalized'),
  );
  const pool = decodeEcvrfAccount(coder, 'pool', poolAccount);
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
  replayRule: 'ecvrf-1';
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
  purchaseSignature?: string;
  settlementSignature?: string;
  refundSignature?: string;
  claimSignature?: string;
};
export type FixedEcvrfDrawSnapshot = { finalized: { slot: number }; data: FixedEcvrfDraw };

type ExecutedInstruction = ReturnType<typeof executedInstructions>[number];
type EcvrfTransaction = { slot: number; instructions: ExecutedInstruction[] };

function ecvrfTransactions(connection: Connection, ticket: PublicKey, finalizedSlot: number) {
  const transactions = new Map<string, EcvrfTransaction | null>();
  const history: Awaited<ReturnType<Connection['getSignaturesForAddress']>> = [];
  let moreHistory = true;

  // A transaction this client cannot parse has no instructions, so it matches nothing.
  async function fetchTransaction(signature: string): Promise<EcvrfTransaction | null> {
    let tx: VersionedTransactionResponse | null;
    try {
      tx = await ecvrfRpc(
        connection.getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 }),
      );
    } catch (error) {
      const unsupported = SolanaJSONRPCErrorCode.JSON_RPC_SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION;
      if (error instanceof EcvrfReadError && errorCode(error.cause) === unsupported)
        return { slot: -1, instructions: [] };
      throw error;
    }
    if (!tx) return null;
    try {
      return { slot: tx.slot, instructions: tx.meta?.err === null ? executedInstructions(tx) : [] };
    } catch {
      return { slot: tx.slot, instructions: [] };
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
    kind: 'purchase' | 'settlement' | 'refund' | 'claim';
    signature?: string;
    minSlot: number;
    maxSlot?: number;
    match: (ix: ExecutedInstruction) => T | null;
  }) {
    function find(tx: EcvrfTransaction, signature: string) {
      if (tx.slot < minSlot || tx.slot > maxSlot) return null;
      for (const ix of tx.instructions) {
        if (!ix.program?.equals(gachaProgram)) continue;
        const data = match(ix);
        if (data !== null) return { slot: tx.slot, signature, data };
      }
      return null;
    }
    if (signature !== undefined) {
      const tx = await load(signature);
      if (!tx) throw new EcvrfReadError('transactionNotFound', `Missing ${kind} transaction ${signature}`);
      const found = find(tx, signature);
      if (found) return found;
      throw new EcvrfReadError('transactionMismatch', `Transaction ${signature} does not match ${kind}`);
    }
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
      if (entry.err !== null || entry.slot > maxSlot) continue;
      const tx = await load(entry.signature);
      const found = tx?.slot === entry.slot && find(tx, entry.signature);
      if (found) return found;
    }
    throw new EcvrfReadError(
      'transactionNotFound',
      `No matching finalized ${kind} transaction for ${ticket}`,
    );
  };
}

// Browsers poll a pending draw, and deriving 100 addresses on every read would block the page.
const prizeAddresses: string[] = [];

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
  } = options;
  const recordKey = ecvrfRecordAddress(address);
  const {
    context: finalized,
    value: [ticketAccount, recordAccount],
  } = await ecvrfRpc(connection.getMultipleAccountsInfoAndContext([address, recordKey], 'finalized'));
  if (!ticketAccount) throw new EcvrfReadError('ticketNotFound', `Missing finalized ticket ${address}`);
  const { accounts, instruction } = program(connection).coder;
  const ticket = decodeEcvrfAccount(accounts, 'ticket', ticketAccount);
  if (!ticket.pool.equals(poolAddress))
    throw new EcvrfReadError('unsupportedTicket', `Ticket ${address} belongs to a weighted pool`);
  if (!recordAccount)
    throw new EcvrfReadError('unsupportedTicket', `Ticket ${address} was not purchased through ECVRF`);
  const record = decodeEcvrfAccount(accounts, 'ecvrfRecord', recordAccount);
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
    (!ticket.claimed && claimSignature !== undefined)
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
  const locate = ecvrfTransactions(connection, address, finalized.slot);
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
        accounts[5] !== pool ||
        !predecessor?.program?.equals(Ed25519Program.programId)
      )
        return null;
      const quote = data.subarray(-QUOTE_LENGTH);
      if (
        quote.length !== QUOTE_LENGTH ||
        !data.equals(
          instruction.encode('requestEcvrf', { poolKey: ticket.pool, requestId: ticket.requestId, quote }),
        ) ||
        !digest(quote).equals(quoteDigest) ||
        predecessor.data.length < 16
      )
        return null;
      const keyAt = predecessor.data.readUInt16LE(6);
      const signer = predecessor.data.subarray(keyAt, keyAt + 32);
      if (signer.length !== 32) return null;
      try {
        return {
          quote: quote.toString('hex'),
          quoteSigner: new PublicKey(signer).toBase58(),
          quoteSignature: ecvrfQuoteSignature(predecessor.data, quote, signer).toString('hex'),
        };
      } catch {
        return null;
      }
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
    input: seed,
    currency: payment.mint,
    amount: payment.amount,
    signature: purchase.signature,
  } satisfies FixedEcvrfWitness['admission'];
  const mask = BigInt(admission.masks[0]);
  const candidates: EcvrfCandidate[] = [];
  for (let serial = 1; serial <= inventorySize; serial++) {
    if (!(mask & (1n << BigInt(serial - 1)))) continue;
    const asset = (prizeAddresses[serial] ??= assetAddress(serial).toBase58());
    candidates.push({ tier: 0, position: serial, prize: asset, asset });
  }
  const base: FixedEcvrfDrawBase = {
    provider: 'ecvrf',
    replayRule: 'ecvrf-1',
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
      return sameTicket && data.equals(outcomeData) ? true : null;
    },
  });
  const claimData = instruction.encode('claimPayment', {});
  const claimTx = ticket.claimed
    ? await locate({
        kind: 'claim',
        signature: claimSignature,
        minSlot: outcome.slot,
        match: ({ data, accounts }) =>
          data.equals(claimData) &&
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
