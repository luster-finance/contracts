import type { InventoryDraw } from './types/inventory_draw';
import type { SignedQuote } from './payments.mjs';
import { type IdlAccounts, Program } from '@anchor-lang/core';
import { sha256 } from '@noble/hashes/sha256';
import { Buffer } from 'buffer';
import {
  type Connection,
  Ed25519Program,
  PublicKey,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SYSVAR_SLOT_HASHES_PUBKEY,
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
  const seed = digest('luster-inventory/request', root, receipt.toBuffer());
  return { seed, randomness: pda(oraoProgram, bytes('orao-vrf-randomness-request'), seed) };
}

export function appendInventoryHash(root: Uint8Array | number[], serial: number, metadataHash: Uint8Array) {
  return digest('luster-inventory/inventory', root, [serial], assetAddress(serial).toBytes(), metadataHash);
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
    const hash = digest('luster-inventory/select', output, counter);
    for (let i = 0; i < 32; i += 4) {
      const value = hash.readUInt32LE(i);
      if (value >= threshold) return live[value % live.length];
    }
  }
}

export function encodeInventoryQuote(fields: Parameters<typeof encodeQuote>[1]) {
  return encodeQuote(inventoryProgram, fields);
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
  const seed = digest('luster-machine/request', receipt.toBytes(), le64(version));
  return { seed, randomness: pda(oraoProgram, bytes('orao-vrf-randomness-request'), seed) };
}

export function encodeBuybackOffer(
  receipt: PublicKey,
  ticket: Pick<IdlAccounts<InventoryDraw>['ticket'], 'pool' | 'buyer' | 'asset' | 'buybackAmount'>,
  currencyMint: PublicKey,
  expiresSlot: bigint,
) {
  return digest(
    'luster-machine/buyback',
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
  ticket: Pick<IdlAccounts<InventoryDraw>['ticket'], 'availableBefore' | 'weights'>,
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
  const info = await connection.getAccountInfo(address);
  if (!info?.owner.equals(inventoryProgram)) throw new Error('Invalid queued receipt');
  if (info.data.subarray(0, 8).equals(digest('account:Ticket').subarray(0, 8))) {
    const ticket = await program(connection).account.ticket.fetch(address);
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
  const receipt = program(connection).coder.accounts.decode<IdlAccounts<InventoryDraw>['receipt']>(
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
  pda(inventoryProgram, bytes('magic-result'), receipt.toBytes());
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
  if (!q.program.equals(inventoryProgram) || !q.treasury.equals(receipt) || !q.buyer.equals(buyer))
    throw new Error('Quote belongs to another ticket');
  const spl = !q.mint.equals(nativeMint);
  if (spl && !paid.tokenProgram) throw new Error('SPL quote requires mint token program');
  const fixed = pool.equals(poolAddress);
  const inventory = fixed ? await readPool(connection) : null;
  const tail = inventory?.queue.slice(inventory.settled).at(-1);
  const previousResult = tail ? magicResultAddress(tail) : null;
  if (previousResult && !(await connection.getAccountInfo(previousResult))?.owner.equals(inventoryProgram))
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
        programIdentity: pda(inventoryProgram, bytes('identity')),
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
