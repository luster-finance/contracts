import { expect, spyOn, test } from 'bun:test';
import { BN, BorshCoder, type Idl } from '@anchor-lang/core';
import { ed25519 } from '@noble/curves/ed25519';
import {
  type AccountInfo,
  ComputeBudgetProgram,
  Connection,
  Ed25519Program,
  Keypair,
  PACKET_DATA_SIZE,
  PublicKey,
  SendTransactionError,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SYSVAR_SLOT_HASHES_PUBKEY,
  Transaction,
  TransactionMessage,
} from '@solana/web3.js';
import bs58 from 'bs58';
import { createHash } from 'node:crypto';
import {
  ecvrfConfigAddress,
  ecvrfRecordAddress,
  gachaProgram,
  poolAddress,
  type EcvrfAdmission,
} from '../client/gacha.mjs';
import idl from '../client/idl/gacha.json';
import fixtures from '../tests/fixtures/ecvrf-contract.json';
import { RETURNS_PER_TRANSACTION } from './ecvrf-returner';
import type { Attempt, Purchase, TicketView } from './ecvrf-settlement';
import { BuildFailure, RpcFailure } from './ecvrf-settler';
import {
  classifySendError,
  connectEcvrfChain,
  connectRpc,
  landedReason,
  type PriorityFee,
} from './ecvrf-relayer';

// The fixture was proved with the first RFC 8032 test key.
const proverSeed = Buffer.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex');
const fixed = fixtures.find(({ kind }) => kind === 'inventory')!;
const accepted = Number(fixed.acceptedSlot);
const deadline = accepted + 96;
const quoteKey = Buffer.alloc(32, 7);
const quote = Buffer.from(fixed.quote, 'hex');
const quoteSigner = new PublicKey(ed25519.getPublicKey(quoteKey));
const admission: EcvrfAdmission = {
  ...fixed,
  kind: 'inventory',
  deadlineSlot: String(deadline),
  quoteSigner: quoteSigner.toBase58(),
  quoteSignature: Buffer.from(ed25519.sign(quote, quoteKey)).toString('hex'),
  signature: 'purchase',
};
const purchased: Purchase = {
  ticket: fixed.ticket,
  pool: fixed.pool,
  buyer: fixed.buyer,
  acceptedSlot: accepted,
  deadlineSlot: deadline,
};
const ticketAddress = new PublicKey(fixed.ticket);
const recordAddress = ecvrfRecordAddress(ticketAddress);
const feePayer = Keypair.fromSeed(Buffer.alloc(32, 9));
const secretUrl = 'https://rpc.example/?api-key=hidden';
const free: PriorityFee = { unitPrice: 0, unitLimit: 100_000, maxLamports: 0 };
const hex = (value: string) => Array.from(Buffer.from(value, 'hex'));
const coder = new BorshCoder(idl as unknown as Idl).accounts;
const account = (data: Buffer, owner = gachaProgram): AccountInfo<Buffer> => ({
  data,
  owner,
  executable: false,
  lamports: 1,
  rentEpoch: 0,
});

const encodeTicket = (state: 'Pending' | 'Won' | 'Refunded' = 'Pending', claimed = false, changes = {}) =>
  coder.encode('Ticket', {
    pool: poolAddress,
    buyer: new PublicKey(fixed.buyer),
    request_id: hex(fixed.nonce),
    bump: 255,
    odds_version: new BN(0),
    seed: hex(fixed.seed),
    randomness: recordAddress,
    deadline_slot: new BN(deadline),
    payment_mint: new PublicKey(fixed.currency),
    amount: new BN(fixed.amount),
    treasury: new PublicKey(fixed.proceeds),
    claimed,
    state: { [state]: {} },
    asset: PublicKey.default,
    tier: 0,
    position: 0,
    declared_value: new BN(0),
    buyback_amount: new BN(0),
    buyback_until: new BN(0),
    available_before: fixed.masks.map((mask) => new BN(mask)),
    weights: fixed.weights,
    ...changes,
  });

async function chainAccounts(state?: 'Pending' | 'Won' | 'Refunded') {
  const record = await coder.encode('EcvrfRecord', {
    receipt: ticketAddress,
    deployment: hex(fixed.deployment),
    public_key: hex(fixed.publicKey),
    root: hex(fixed.root),
    snapshot: hex(fixed.snapshot),
    quote_digest: hex(fixed.quoteDigest),
    accepted_slot: new BN(accepted),
    timeout: new BN(96),
    pool_mint: PublicKey.default,
    pool_price: new BN(0),
    settlement: null,
  });
  const config = await coder.encode('EcvrfConfig', {
    deployment: hex(fixed.deployment),
    public_key: hex(fixed.publicKey),
  });
  const slotHashes = Buffer.alloc(20_488);
  slotHashes.writeBigUInt64LE(1n);
  slotHashes.writeBigUInt64LE(BigInt(accepted), 8);
  slotHashes.write(fixed.slotHash, 16, 'hex');
  return new Map([
    [ticketAddress.toBase58(), account(await encodeTicket(state))],
    [recordAddress.toBase58(), account(record)],
    [ecvrfConfigAddress(poolAddress).toBase58(), account(config)],
    [
      SYSVAR_SLOT_HASHES_PUBKEY.toBase58(),
      account(slotHashes, new PublicKey('Sysvar1111111111111111111111111111111111111')),
    ],
  ]);
}

function purchase() {
  const length = Buffer.alloc(4);
  length.writeUInt32LE(quote.length);
  const tag = createHash('sha256').update('global:request_ecvrf').digest().subarray(0, 8);
  const buyer = new PublicKey(fixed.buyer);
  const message = new TransactionMessage({
    payerKey: buyer,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: [
      Ed25519Program.createInstructionWithPublicKey({
        publicKey: quoteSigner.toBytes(),
        message: quote,
        signature: Buffer.from(admission.quoteSignature, 'hex'),
      }),
      {
        programId: gachaProgram,
        keys: [
          buyer,
          ticketAddress,
          recordAddress,
          ecvrfConfigAddress(poolAddress),
          SYSVAR_INSTRUCTIONS_PUBKEY,
          poolAddress,
        ].map((pubkey) => ({
          pubkey,
          isSigner: pubkey.equals(buyer),
          isWritable: true,
        })),
        data: Buffer.concat([tag, poolAddress.toBuffer(), Buffer.from(fixed.nonce, 'hex'), length, quote]),
      },
    ],
  }).compileToV0Message();
  return { slot: accepted, transaction: { message, signatures: [] }, meta: { err: null } };
}

async function rpc(
  url: string,
  {
    state,
    slot = accepted + 3,
    blockhashSlot = slot,
  }: { state?: 'Pending' | 'Won' | 'Refunded'; slot?: number; blockhashSlot?: number } = {},
) {
  const accounts = await chainAccounts(state);
  const connection = new Connection(url);
  const find = (key: PublicKey) => accounts.get(key.toBase58()) ?? null;
  const context = { slot };
  spyOn(connection, 'getMultipleAccountsInfoAndContext').mockImplementation(async (keys) => ({
    context,
    value: keys.map(find),
  }));
  spyOn(connection, 'getMultipleAccountsInfo').mockImplementation(async (keys) => keys.map(find));
  spyOn(connection, 'getAccountInfoAndContext').mockImplementation(async (key) => ({
    context,
    value: find(key),
  }));
  spyOn(connection, 'getAccountInfo').mockImplementation(async (key) => find(key));
  spyOn(connection, 'getGenesisHash').mockResolvedValue('genesis');
  spyOn(connection, 'getTransaction').mockResolvedValue(purchase() as never);
  spyOn(connection, 'getSignaturesForAddress').mockResolvedValue([
    { signature: 'purchase', slot: accepted, err: null, memo: null },
  ]);
  spyOn(connection, 'getSlot').mockResolvedValue(slot + 1);
  const blockhash = spyOn(connection, 'getLatestBlockhashAndContext').mockResolvedValue({
    context: { slot: blockhashSlot },
    value: { blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 900 },
  });
  return { connection, accounts, blockhash };
}

function connect(
  connections: Connection[],
  {
    deployment = fixed.deployment,
    proverSeed: seed = proverSeed,
    priorityFee = free,
  }: Partial<Parameters<typeof connectEcvrfChain>[0]> = {},
) {
  return connectEcvrfChain({
    sources: connections.map((connection, i) => ({ name: `rpc-${i}`, connection })),
    genesisHash: 'genesis',
    deployment,
    proverSeed: seed,
    feePayer: {
      publicKey: feePayer.publicKey,
      async signTransaction(transaction) {
        transaction.partialSign(feePayer);
        return transaction;
      },
    },
    priorityFee,
  });
}

const decode = (transaction: string) => Transaction.from(Buffer.from(transaction, 'base64'));
const tag = (name: string) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);

test('a settlement holds only the proof instruction, signed by the fee payer', async () => {
  const { connection } = await rpc('http://127.0.0.1:1');
  const built = await connect([connection]).build('settle', purchased, {
    admission,
    fromSlot: accepted + 3,
    alternate: 0,
  });
  const transaction = decode(built!.transaction);
  expect(transaction.instructions).toHaveLength(1);
  const [settle] = transaction.instructions;
  expect(settle.programId).toEqual(gachaProgram);
  expect(settle.data).toEqual(Buffer.concat([tag('settle_ecvrf'), Buffer.from(fixed.proof, 'hex')]));
  expect(transaction.feePayer).toEqual(feePayer.publicKey);
  expect(transaction.verifySignatures()).toBe(true);
  expect(built!.lastValidBlockHeight).toBe(900);
});

test('refund and claim are separate transactions with one instruction each', async () => {
  for (const [purpose, state, name] of [
    ['refund', 'Pending', 'refund_ecvrf'],
    ['claim', 'Refunded', 'claim_payment'],
  ] as const) {
    const { connection } = await rpc('http://127.0.0.1:1', { state, slot: deadline + 1 });
    const built = await connect([connection]).build(purpose, purchased, {
      admission,
      fromSlot: deadline + 1,
      alternate: 0,
    });
    const { instructions } = decode(built!.transaction);
    expect(instructions.map(({ data }) => data)).toEqual([tag(name)]);
    expect(instructions[0].keys.some(({ pubkey }) => pubkey.equals(ticketAddress))).toBe(true);
  }
});

test('minContextSlot is the later of the blockhash slot and the slot after the admission', async () => {
  for (const [blockhashSlot, expected] of [
    [accepted - 2, accepted + 1],
    [accepted + 9, accepted + 9],
  ]) {
    const { connection, blockhash } = await rpc('http://127.0.0.1:1', { blockhashSlot });
    const chain = connect([connection]);
    const built = await chain.build('settle', purchased, {
      admission,
      fromSlot: accepted + 3,
      alternate: 0,
    });
    expect(built!.minContextSlot).toBe(expected);
    expect(blockhash).toHaveBeenCalledWith({ commitment: 'finalized', minContextSlot: accepted + 3 });
    const send = spyOn(connection, 'sendRawTransaction').mockResolvedValue(built!.signature);
    const attempt: Attempt = { ...built!, purpose: 'settle', preflightPassed: false, rejected: null };
    expect(await chain.send(attempt, { skipPreflight: false })).toEqual({ status: 'accepted' });
    expect(send).toHaveBeenCalledWith(Buffer.from(built!.transaction, 'base64'), {
      maxRetries: 0,
      preflightCommitment: 'confirmed',
      skipPreflight: false,
      minContextSlot: expected,
    });
  }
});

test('every build reads a new blockhash, however short the time since the last one', async () => {
  const { connection, blockhash } = await rpc('http://127.0.0.1:1');
  const hashes = Array.from({ length: 3 }, () => Keypair.generate().publicKey.toBase58());
  hashes.forEach((value, i) =>
    blockhash.mockResolvedValueOnce({
      context: { slot: accepted + 3 },
      value: { blockhash: value, lastValidBlockHeight: 900 + i },
    }),
  );
  // web3.js puts a blockhash of its own cache into what `sendTransaction` sends.
  const cached = spyOn(connection, 'sendTransaction');
  const chain = connect([connection]);
  const used = [];
  for (const [i] of hashes.entries()) {
    const built = await chain.build('settle', purchased, {
      admission,
      fromSlot: accepted + 3,
      alternate: 0,
    });
    expect(built!.lastValidBlockHeight).toBe(900 + i);
    const send = spyOn(connection, 'sendRawTransaction').mockResolvedValue(built!.signature);
    await chain.send(
      { ...built!, purpose: 'settle', preflightPassed: false, rejected: null },
      { skipPreflight: false },
    );
    used.push(Transaction.from(Buffer.from(send.mock.lastCall![0] as Buffer)).recentBlockhash);
  }
  expect(used).toEqual(hashes);
  expect(blockhash).toHaveBeenCalledTimes(3);
  expect(cached).not.toHaveBeenCalled();
});

test('the configured priority fee is added within its limit for one transaction', async () => {
  const { connection } = await rpc('http://127.0.0.1:1');
  const priorityFee = { unitPrice: 50_000, unitLimit: 100_000, maxLamports: 5_000 };
  const built = await connect([connection], { priorityFee }).build('settle', purchased, {
    admission,
    fromSlot: accepted + 3,
    alternate: 0,
  });
  const { instructions } = decode(built!.transaction);
  expect(instructions.map(({ data }) => data).slice(0, 2)).toEqual([
    ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }).data,
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }).data,
  ]);
  expect(instructions).toHaveLength(3);
  expect(() => connect([connection], { priorityFee: { ...priorityFee, maxLamports: 4_999 } })).toThrow(
    'exceeds its limit',
  );
});

test('the first RPC proves, and only an unusable slot hash moves the proof to another one', async () => {
  const [first, second] = await Promise.all([rpc('http://127.0.0.1:1'), rpc('http://127.0.0.1:2')]);
  const sysvar = first.accounts.get(SYSVAR_SLOT_HASHES_PUBKEY.toBase58())!;
  const chain = connect([first.connection, second.connection]);
  const options = { fromSlot: accepted + 3, alternate: 0, admission };
  await chain.build('settle', purchased, options);
  expect(second.connection.getMultipleAccountsInfoAndContext).not.toHaveBeenCalled();
  // The row of the accepted slot is gone from the first RPC.
  sysvar.data.writeBigUInt64LE(BigInt(accepted + 1), 8);
  const failure = await chain.build('settle', purchased, options).catch((error) => error);
  expect(failure).toBeInstanceOf(BuildFailure);
  expect(failure.reason).toBe('SlotHashMissing');
  const built = await chain.build('settle', purchased, { ...options, alternate: 1 });
  expect(decode(built!.transaction).instructions).toHaveLength(1);
});

test('only an explicit preflight failure counts as unsent', () => {
  const error = (message: string) =>
    new SendTransactionError({
      action: 'simulate',
      signature: '',
      transactionMessage: message,
      logs: [secretUrl],
    });
  const simulation = (message: string) =>
    classifySendError(error(`Transaction simulation failed: ${message}`));
  expect(simulation('Error processing Instruction 0: custom program error: 0x1b6c')).toEqual({
    status: 'rejected',
    reason: 'EntropyUnavailable',
  });
  expect(simulation('Error processing Instruction 2: custom program error: 0x1b5f')).toEqual({
    status: 'rejected',
    reason: 'WrongProof',
  });
  expect(simulation('Blockhash not found')).toEqual({ status: 'rejected', reason: 'BlockhashNotFound' });
  expect(simulation('Transaction results in an account (3) with insufficient funds for rent')).toEqual({
    status: 'rejected',
    reason: 'InsufficientFundsForRent',
    rentAccountIndex: 3,
  });
  expect(simulation('This transaction has already been processed')).toEqual({ status: 'duplicate' });
  expect(simulation(`something new ${secretUrl}`)).toEqual({
    status: 'rejected',
    reason: 'PreflightFailure',
  });
  for (const unknown of [
    error('Minimum context slot has not been reached'),
    error('Node is behind by 42 slots'),
    new Error(`fetch failed ${secretUrl}`),
    new DOMException('The operation timed out.', 'TimeoutError'),
    new Error(`429 Too Many Requests: ${secretUrl}`),
  ]) {
    const result = classifySendError(unknown);
    expect(result.status).toBe('unknown');
    expect(JSON.stringify(result)).not.toContain('hidden');
  }
});

test('landed failures are named by the runtime or the program', () => {
  expect(landedReason({ InstructionError: [0, { Custom: 7017 }] })).toBe('InvalidState');
  expect(landedReason({ InstructionError: [0, { Custom: 1 }] })).toBe('Custom1');
  expect(landedReason({ InsufficientFundsForRent: { account_index: 3 } })).toBe('InsufficientFundsForRent');
  expect(landedReason('BlockhashNotFound')).toBe('BlockhashNotFound');
  expect(landedReason(secretUrl)).toBe('TransactionFailed');
});

test('a finalized rent error names the account in the signed claim message', async () => {
  const { connection } = await rpc('http://127.0.0.1:1', { state: 'Refunded' });
  const chain = connect([connection]);
  const signed = (await chain.build('claim', purchased, {
    fromSlot: accepted + 2,
    alternate: 0,
    admission: null,
  }))!;
  const { instructions, accountKeys } = decode(signed.transaction).compileMessage();
  const recipientIndex = instructions[0].accounts[3];
  expect(accountKeys[recipientIndex].toBase58()).toBe(purchased.buyer);
  expect(signed.buyerIndex).toBe(recipientIndex);
  spyOn(connection, 'getSignatureStatuses').mockResolvedValue({
    context: { slot: accepted + 4 },
    value: [
      {
        slot: accepted + 3,
        confirmations: null,
        confirmationStatus: 'finalized',
        err: { InsufficientFundsForRent: { account_index: recipientIndex } },
      },
    ],
  });
  expect((await chain.readStatuses([signed.signature])).get(signed.signature)).toEqual({
    slot: accepted + 3,
    error: 'InsufficientFundsForRent',
    rentAccountIndex: recipientIndex,
  });
});

test('a finalized purchase is read from its accounts and its transaction', async () => {
  const { connection } = await rpc('http://127.0.0.1:1');
  const chain = connect([connection]);
  expect(await chain.readPurchase(fixed.ticket)).toEqual({ state: 'pending', purchase: purchased });
  expect(connection.getTransaction).not.toHaveBeenCalled();
  const found = await chain.readAdmission(fixed.ticket);
  const fields = Object.keys(found.admission) as (keyof EcvrfAdmission)[];
  expect(fields).toContain('seed');
  expect(found).toEqual({
    withheld: null,
    admission: Object.fromEntries(fields.map((name) => [name, admission[name]])) as EcvrfAdmission,
  });
});

test('weighted, SPL and recordless tickets are unsupported', async () => {
  const other = new PublicKey(fixed.buyer);
  const view = async (ticket: object) => {
    const { connection, accounts } = await rpc('http://127.0.0.1:1');
    accounts.set(fixed.ticket, account(await encodeTicket('Refunded', false, ticket)));
    return connect([connection]).readPurchase(fixed.ticket);
  };
  expect(await view({ pool: other })).toEqual({
    state: 'refunded',
    unsupported: 'not-fixed-ecvrf',
    acceptedSlot: null,
  });
  expect(await view({ payment_mint: other })).toEqual({
    state: 'refunded',
    unsupported: 'not-sol-payment',
    acceptedSlot: accepted,
  });
  const { connection, accounts } = await rpc('http://127.0.0.1:1');
  accounts.delete(recordAddress.toBase58());
  expect(await connect([connection]).readPurchase(fixed.ticket)).toMatchObject({
    unsupported: 'not-fixed-ecvrf',
  });
  accounts.delete(fixed.ticket);
  // The caller decides whether the slot of the read rules out an RPC that is behind.
  expect(await connect([connection]).readPurchase(fixed.ticket)).toMatchObject({ state: 'closed' });
});

test('foreign and altered purchases are withheld from settlement', async () => {
  const { connection, accounts } = await rpc('http://127.0.0.1:1');
  const foreign = connect([connection], { deployment: '11'.repeat(32) });
  expect((await foreign.readAdmission(fixed.ticket)).withheld).toBe('other-deployment');
  accounts.set(fixed.ticket, account(await encodeTicket('Pending', false, { amount: new BN(1) })));
  const altered = connect([connection]);
  expect((await altered.readAdmission(fixed.ticket)).withheld).toBe('invalid-admission');
  // Either one can still be refunded.
  expect('purchase' in (await altered.readPurchase(fixed.ticket))).toBe(true);
});

test('the pool must have registered the configured deployment and the public key of the prover', async () => {
  const { connection, accounts } = await rpc('http://127.0.0.1:1');
  expect(await connect([connection]).rightPool()).toBe(true);
  expect(await connect([connection], { deployment: '11'.repeat(32) }).rightPool()).toBe(false);
  expect(await connect([connection], { deployment: null }).rightPool()).toBe(false);
  expect(await connect([connection], { proverSeed: null }).rightPool()).toBe(false);
  expect(await connect([connection], { proverSeed: Buffer.alloc(32, 1) }).rightPool()).toBe(false);
  accounts.delete(ecvrfConfigAddress(poolAddress).toBase58());
  expect(await connect([connection]).rightPool()).toBe(false);
});

test('the settling RPC must serve the newest transaction of the pool', async () => {
  const { connection } = await rpc('http://127.0.0.1:1');
  const chain = connect([connection]);
  const signatures = spyOn(connection, 'getSignaturesForAddress');
  expect(await chain.servesHistory()).toBe(true);
  expect(signatures).toHaveBeenCalledWith(poolAddress, { limit: 1 }, 'finalized');
  spyOn(connection, 'getTransaction').mockResolvedValue(null);
  expect(await chain.servesHistory()).toBe(false);
  signatures.mockResolvedValue([]);
  expect(await chain.servesHistory()).toBe(false);
});

test('a refund is built without a prover seed, a deployment or the purchase transaction', async () => {
  const { connection } = await rpc('http://127.0.0.1:1', { slot: deadline + 1 });
  const chain = connect([connection], { proverSeed: null, deployment: null });
  const options = { fromSlot: deadline + 1, alternate: 0, admission: null };
  const built = await chain.build('refund', purchased, options);
  expect(decode(built!.transaction).instructions).toHaveLength(1);
  const failure = await chain.build('settle', purchased, options).catch((error) => error);
  expect(failure).toBeInstanceOf(BuildFailure);
  expect(failure.reason).toBe('ProverUnavailable');
});

test('ticket, status and queue reads follow the finalized accounts', async () => {
  for (const [state, expected] of [
    ['Pending', 'pending'],
    ['Won', 'settled'],
    ['Refunded', 'refunded'],
  ] as const) {
    const { connection } = await rpc('http://127.0.0.1:1', { state });
    expect(await connect([connection]).readTicket(purchased)).toEqual({
      slot: accepted + 3,
      state: expected,
      claimed: false,
      treasury: fixed.proceeds,
    });
  }
  const { connection, accounts } = await rpc('http://127.0.0.1:1');
  spyOn(connection, 'getSignatureStatuses').mockResolvedValue({
    context: { slot: 1 },
    value: [
      null,
      { slot: 5, confirmations: 0, err: null },
      { slot: 6, confirmations: 0, err: { InstructionError: [0, { Custom: 7017 }] } },
    ],
  });
  const chain = connect([connection]);
  expect(await chain.readStatuses(['a', 'b', 'c'])).toEqual(
    new Map([
      ['b', { slot: 5, error: null }],
      ['c', { slot: 6, error: 'InvalidState' }],
    ]),
  );
  const pool = (settled: number) =>
    coder.encode('Pool', {
      admin: PublicKey.default,
      seeded: 100,
      settled,
      root: hex(fixed.root),
      available: new BN(1),
      queue: [new PublicKey(fixed.buyer), ticketAddress],
    });
  accounts.set(poolAddress.toBase58(), account(await pool(1)));
  const observed: number[] = [];
  expect(await chain.queueHead((slot) => observed.push(slot))).toBe(fixed.ticket);
  expect(observed).toEqual([accepted + 3]);
  expect(connection.getAccountInfoAndContext).toHaveBeenCalledWith(poolAddress, 'finalized');
  expect(connection.getAccountInfoAndContext).toHaveBeenCalledTimes(1);
  accounts.set(poolAddress.toBase58(), account(await pool(2)));
  expect(await chain.queueHead()).toBeNull();
});

test('a winner claim uses its finalized treasury without reading the ticket again', async () => {
  const { connection } = await rpc('http://127.0.0.1:1', { state: 'Won' });
  const chain = connect([connection]);
  const winner = (await chain.readTicket(purchased)) as TicketView;
  const signed = (await chain.build('claim', purchased, {
    fromSlot: winner.slot,
    alternate: 0,
    admission: null,
    winner,
  }))!;
  const tx = Transaction.from(Buffer.from(signed.transaction, 'base64'));
  expect(tx.instructions[0].keys[3].pubkey.toBase58()).toBe(fixed.proceeds);
  expect(connection.getAccountInfoAndContext).toHaveBeenCalledTimes(1);
  expect(connection.getAccountInfo).not.toHaveBeenCalled();
});

/** The clock account with this slot and time. */
function clockAccount(slot: number, time: number) {
  const data = Buffer.alloc(40);
  data.writeBigUInt64LE(BigInt(slot));
  data.writeBigInt64LE(BigInt(time), 32);
  return account(data, SystemProgram.programId);
}
const closable = deadline + 257;

test.each([
  ['Won', fixed.proceeds],
  ['Refunded', fixed.buyer],
] as const)('a return of a %s ticket reads both accounts and the clock once', async (state, recipient) => {
  const { connection, accounts } = await rpc('http://127.0.0.1:1', { state, slot: closable });
  accounts.set(SYSVAR_CLOCK_PUBKEY.toBase58(), clockAccount(closable, 1_790_000_000));
  const request = Buffer.alloc(16);
  request.writeBigInt64LE(1_790_000_123n);
  accounts.set(fixed.ticket, account(await encodeTicket(state, true, { request_id: [...request] })));
  expect(await connect([connection]).readDeposits([purchased])).toEqual({
    slot: closable,
    clock: { slot: closable, time: 1_790_000_000 },
    deposits: [
      { state: 'open', claimed: true, recipient, closableAfter: closable - 1, expiry: 1_790_000_123n },
    ],
  });
  expect(connection.getMultipleAccountsInfoAndContext).toHaveBeenCalledTimes(1);
});

test('a ticket counts as closed only when both accounts are gone in a slot that allows it', async () => {
  const read = async (slot: number, change: (accounts: Map<string, AccountInfo<Buffer>>) => void) => {
    const { connection, accounts } = await rpc('http://127.0.0.1:1', { state: 'Won', slot });
    accounts.set(SYSVAR_CLOCK_PUBKEY.toBase58(), clockAccount(slot, 1));
    change(accounts);
    return (await connect([connection]).readDeposits([purchased])).deposits[0].state;
  };
  const gone = (accounts: Map<string, AccountInfo<Buffer>>) => {
    accounts.delete(fixed.ticket);
    accounts.delete(recordAddress.toBase58());
  };
  expect(await read(closable, gone)).toBe('closed');
  // Anyone can send lamports to the address of a closed ticket.
  const refilled = account(Buffer.alloc(0), SystemProgram.programId);
  expect(
    await read(closable, (accounts) => {
      accounts.set(fixed.ticket, refilled);
      accounts.set(recordAddress.toBase58(), refilled);
    }),
  ).toBe('closed');
  // An RPC that is behind can miss a new ticket, but no ticket is closed this early.
  await expect(read(closable - 1, gone)).rejects.toBeInstanceOf(RpcFailure);
  await expect(read(closable, (accounts) => accounts.delete(fixed.ticket))).rejects.toBeInstanceOf(
    RpcFailure,
  );
});

test('a purchase with other terms than the saved one is not returned', async () => {
  const { connection, accounts } = await rpc('http://127.0.0.1:1', { state: 'Won', slot: closable });
  accounts.set(SYSVAR_CLOCK_PUBKEY.toBase58(), clockAccount(closable, 1));
  for (const changes of [{ buyer: feePayer.publicKey.toBase58() }, { deadlineSlot: deadline + 1 }])
    await expect(connect([connection]).readDeposits([{ ...purchased, ...changes }])).rejects.toBeInstanceOf(
      RpcFailure,
    );
});

test('a claim goes right before the close of its ticket, with the saved treasury', async () => {
  const { connection } = await rpc('http://127.0.0.1:1', { state: 'Won' });
  const chain = connect([connection], { priorityFee: { unitPrice: 0, unitLimit: 200_000, maxLamports: 0 } });
  const items = [
    { purchase: purchased, claimTo: fixed.proceeds },
    { purchase: { ...purchased, ticket: feePayer.publicKey.toBase58() }, claimTo: null },
  ];
  const { transaction } = await chain.buildReturn(items, accepted + 3);
  const { instructions, feePayer: payer } = decode(transaction);
  expect(instructions.map(({ data }) => data)).toEqual(
    ['claim_payment', 'close_ecvrf_ticket', 'close_ecvrf_ticket'].map(tag),
  );
  expect(instructions[0].keys[3].pubkey.toBase58()).toBe(fixed.proceeds);
  // The rent can go to nobody but the buyer.
  for (const { keys } of instructions.slice(1)) expect(keys[2].pubkey.toBase58()).toBe(fixed.buyer);
  expect(payer).toEqual(feePayer.publicKey);
  // The claim reads no account. The saved terms are enough.
  expect(connection.getAccountInfo).not.toHaveBeenCalled();
});

test('claims and closes of seven tickets with different buyers fit into a transaction, also with two treasuries', async () => {
  const { connection } = await rpc('http://127.0.0.1:1', { state: 'Won' });
  const chain = connect([connection]);
  const key = () => Keypair.generate().publicKey.toBase58();
  const size = async (treasuries: string[]) => {
    const items = Array.from({ length: RETURNS_PER_TRANSACTION }, (_, i) => ({
      purchase: { ...purchased, ticket: key(), buyer: key() },
      claimTo: treasuries[i % treasuries.length],
    }));
    const { transaction } = await chain.buildReturn(items, accepted + 3);
    return Buffer.from(transaction, 'base64').length;
  };
  expect(await size([fixed.proceeds])).toBe(1_179);
  expect(await size([fixed.proceeds, key()])).toBeLessThanOrEqual(PACKET_DATA_SIZE);
  // The treasury of a ticket is the one of its purchase, so there can be more. The returner then sends fewer.
  await expect(size([key(), key(), key()])).rejects.toMatchObject({ reason: 'TransactionTooLarge' });
});

test('the scan for returns selects claimed fixed-pool SOL tickets of both outcomes', async () => {
  const { connection } = await rpc('http://127.0.0.1:1');
  const other = new PublicKey(fixed.buyer);
  const tickets = await Promise.all([
    encodeTicket('Won', true),
    encodeTicket('Refunded', true),
    encodeTicket('Won'),
    encodeTicket('Pending'),
    encodeTicket('Won', true, { payment_mint: other }),
    encodeTicket('Won', true, { pool: other }),
  ]);
  const scan = spyOn(connection, 'getProgramAccounts').mockResolvedValue([] as never);
  await connect([connection]).unreturned();
  const { filters } = scan.mock.calls[0][1] as unknown as {
    filters: { memcmp: { offset: number; bytes: string } }[];
  };
  const { default: bs58 } = await import('bs58');
  const matches = tickets.map((data) =>
    filters.every(({ memcmp: { offset, bytes } }) => {
      const expected = Buffer.from(bs58.decode(bytes));
      return data.subarray(offset, offset + expected.length).equals(expected);
    }),
  );
  expect(matches).toEqual([true, true, false, false, false, false]);
});

test('the scan filter selects refunded tickets with an unclaimed payment', async () => {
  const { connection } = await rpc('http://127.0.0.1:1');
  const tickets = await Promise.all([
    encodeTicket('Pending'),
    encodeTicket('Won'),
    encodeTicket('Refunded', true),
    encodeTicket('Refunded'),
  ]);
  const scan = spyOn(connection, 'getProgramAccounts').mockResolvedValue([] as never);
  await connect([connection]).unclaimedRefunds();
  const { filters } = scan.mock.calls[0][1] as unknown as {
    filters: { memcmp: { offset: number; bytes: string } }[];
  };
  const { default: bs58 } = await import('bs58');
  const matches = tickets.map((data) =>
    filters.every(({ memcmp: { offset, bytes } }) => {
      const expected = Buffer.from(bs58.decode(bytes));
      return data.subarray(offset, offset + expected.length).equals(expected);
    }),
  );
  expect(matches).toEqual([false, false, false, true]);
});

test('the win scan selects only unclaimed fixed-pool SOL wins', async () => {
  const { connection } = await rpc('http://127.0.0.1:1');
  const other = new PublicKey(fixed.buyer);
  const tickets = await Promise.all([
    encodeTicket('Pending'),
    encodeTicket('Won'),
    encodeTicket('Won', true),
    encodeTicket('Refunded'),
    encodeTicket('Won', false, { payment_mint: other }),
    encodeTicket('Won', false, { pool: other }),
  ]);
  const scan = spyOn(connection, 'getProgramAccounts').mockResolvedValue([] as never);
  await connect([connection]).unclaimedWins();
  const { filters } = scan.mock.calls[0][1] as { filters: { memcmp: { offset: number; bytes: string } }[] };
  const { default: bs58 } = await import('bs58');
  expect(
    tickets.map((data) =>
      filters.every(({ memcmp: { offset, bytes } }) => {
        const expected = Buffer.from(bs58.decode(bytes));
        return data.subarray(offset, offset + expected.length).equals(expected);
      }),
    ),
  ).toEqual([false, true, false, false, false, false]);
});

test('failed reads never carry the RPC URL', async () => {
  const { connection } = await rpc(secretUrl);
  const fail = async () => {
    throw new Error(`failed to fetch ${secretUrl}`);
  };
  for (const method of [
    'getSlot',
    'getBlockHeight',
    'getAccountInfo',
    'getAccountInfoAndContext',
    'getMultipleAccountsInfoAndContext',
    'getSignaturesForAddress',
  ] as const)
    spyOn(connection, method).mockImplementation(fail);
  const chain = connect([connection]);
  for (const read of [
    chain.confirmedSlot(),
    chain.finalizedBlockHeight(),
    chain.readTicket(purchased),
    chain.readPurchase(fixed.ticket),
    chain.readAdmission(fixed.ticket),
    chain.rightPool(),
    chain.servesHistory(),
    chain.sources[0].read(),
    chain.readPrograms(),
    chain.build('settle', purchased, {
      admission,
      fromSlot: 0,
      alternate: 0,
    }),
  ]) {
    const error = await read.then(
      () => null,
      (error) => error,
    );
    expect(error).toBeInstanceOf(RpcFailure);
    expect(Bun.inspect(error)).not.toContain('hidden');
  }
});

test('an RPC that does not answer fails within the configured time', async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  try {
    await expect(
      connectRpc({ url: server.url.href }, { timeoutMs: 20 }).connection.getSlot(),
    ).rejects.toThrow();
  } finally {
    await server.stop(true);
  }
});

test('replies of a JSON-RPC server are told apart through web3.js', async () => {
  const { connection: reader } = await rpc('http://127.0.0.1:1');
  const built = await connect([reader]).build('settle', purchased, {
    admission,
    fromSlot: accepted + 3,
    alternate: 0,
  });
  const attempt: Attempt = { ...built!, purpose: 'settle', preflightPassed: false, rejected: null };
  const preflight = (err: unknown, message: string) => ({
    error: { code: -32002, message: `Transaction simulation failed: ${message}`, data: { err, logs: [] } },
  });
  const cases = [
    [{ result: built!.signature }, { status: 'accepted' }],
    [preflight('AlreadyProcessed', 'This transaction has already been processed'), { status: 'duplicate' }],
    [
      preflight(
        { InstructionError: [0, { Custom: 7017 }] },
        'Error processing Instruction 0: custom program error: 0x1b69',
      ),
      { status: 'rejected', reason: 'InvalidState' },
    ],
    [
      {
        error: {
          code: -32016,
          message: 'Minimum context slot has not been reached',
          data: { contextSlot: 1 },
        },
      },
      { status: 'unknown', reason: 'transport' },
    ],
    [429, { status: 'unknown', reason: 'rateLimit' }],
    [503, { status: 'unknown', reason: 'transport' }],
    ['hang', { status: 'unknown', reason: 'transport' }],
  ] as const;
  let reply: (typeof cases)[number][0] = 503;
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { id } = (await request.json()) as { id: string };
      if (reply === 'hang') return new Promise<Response>(() => {});
      if (typeof reply === 'number') return new Response('', { status: reply });
      return Response.json({ jsonrpc: '2.0', id, ...reply });
    },
  });
  try {
    const chain = connect([connectRpc({ url: server.url.href }, { timeoutMs: 200 }).connection]);
    for (const [next, expected] of cases) {
      reply = next;
      expect(await chain.send(attempt, { skipPreflight: false })).toEqual(expected);
    }
  } finally {
    await server.stop(true);
  }
});

test('after a 429 the connection sends at most one request a second', async () => {
  const times: number[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      times.push(performance.now());
      const { id } = (await request.json()) as { id: string };
      return times.length === 1
        ? new Response('', { status: 429 })
        : Response.json({ jsonrpc: '2.0', id, result: 7 });
    },
  });
  try {
    const { connection, limited } = connectRpc({ url: server.url.href }, { timeoutMs: 1_000 });
    expect(limited()).toBe(false);
    await expect(connection.getSlot()).rejects.toThrow('429');
    expect(limited()).toBe(true);
    expect(await Promise.all([connection.getSlot(), connection.getSlot()])).toEqual([7, 7]);
    expect(times[1] - times[0]).toBeGreaterThan(950);
    expect(times[2] - times[1]).toBeGreaterThan(950);
  } finally {
    await server.stop(true);
  }
});

test('nothing is signed for another cluster', async () => {
  const { connection } = await rpc('http://127.0.0.1:1');
  spyOn(connection, 'getGenesisHash').mockResolvedValue('mainnet');
  const failure = await connect([connection])
    .build('settle', purchased, {
      admission,
      fromSlot: accepted + 3,
      alternate: 0,
    })
    .catch((error) => error);
  expect(failure).toBeInstanceOf(BuildFailure);
  expect(failure.reason).toBe('WrongCluster');
});

test('a spent budget removes the priority fee and still builds the transaction', async () => {
  const { connection } = await rpc('http://127.0.0.1:1');
  const spent: number[] = [];
  const priorityFee = {
    unitPrice: 50_000,
    unitLimit: 100_000,
    maxLamports: 5_000,
    spend: (lamports: number) => spent.push(lamports) === 1,
  };
  const chain = connect([connection], { priorityFee });
  const count = async () =>
    decode(
      (await chain.build('settle', purchased, {
        admission,
        fromSlot: accepted + 3,
        alternate: 0,
      }))!.transaction,
    ).instructions.length;
  expect([await count(), await count()]).toEqual([3, 1]);
  expect(spent).toEqual([5_000, 5_000]);
});

test('the program history names upgrades, extensions and authority changes', async () => {
  const { connection } = await rpc('http://127.0.0.1:1');
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  const [data] = PublicKey.findProgramAddressSync([gachaProgram.toBuffer()], loader);
  const change = (tag: number, program = loader, account = data) => ({
    transaction: {
      message: new TransactionMessage({
        payerKey: feePayer.publicKey,
        recentBlockhash: PublicKey.default.toBase58(),
        instructions: [
          {
            programId: program,
            keys: [{ pubkey: account, isSigner: false, isWritable: true }],
            data: Buffer.from([tag, 0, 0, 0]),
          },
        ],
      }).compileToV0Message(),
      signatures: [],
    },
    meta: { err: null },
  });
  const transactions = new Map([
    ['upgrade', change(3)],
    ['authority', change(4)],
    ['extend', change(6)],
    ['mention', change(3, gachaProgram)],
    ['another', change(3, loader, gachaProgram)],
  ]);
  const signatures = [...transactions.keys(), 'failed', 'old'].map((signature, i) => ({
    signature,
    slot: signature === 'old' ? accepted : accepted + 10 - i,
    err: signature === 'failed' ? {} : null,
    memo: null,
  }));
  const list = spyOn(connection, 'getSignaturesForAddress').mockImplementation(async (address) =>
    address.equals(data) ? signatures : [],
  );
  spyOn(connection, 'getTransaction').mockImplementation(
    async (signature: string) => transactions.get(signature) as never,
  );
  const chain = connect([connection]);
  const changes = await chain.readProgramHistory(accepted);
  expect(changes?.map(({ signature, kind }) => [signature, kind])).toEqual([
    ['extend', 'extend'],
    ['authority', 'set-authority'],
    ['upgrade', 'upgrade'],
  ]);
  list.mockResolvedValue(Array(1_000).fill({ ...signatures[5], slot: accepted + 1 }));
  expect(await chain.readProgramHistory(accepted)).toBeNull();
});

test('the program history reads version 1 transactions, and is incomplete with a newer one', async () => {
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  const [data] = PublicKey.findProgramAddressSync([gachaProgram.toBuffer()], loader);
  const signature = bs58.encode(Buffer.alloc(64, 1));
  let version = 1;
  const found = () => ({
    slot: accepted + 1,
    version,
    transaction: {
      signatures: [signature],
      message: {
        header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 1 },
        accountKeys: [feePayer.publicKey, data, loader].map(String),
        recentBlockhash: PublicKey.default.toBase58(),
        instructions: [{ programIdIndex: 2, accounts: [1], data: bs58.encode([3, 0, 0, 0]), stackHeight: 1 }],
        transactionConfig: {
          computeUnitLimit: 1,
          heapSize: null,
          loadedAccountsDataSizeLimit: null,
          priorityFee: 0,
        },
      },
    },
    meta: { err: null, fee: 5_000, preBalances: [], postBalances: [], innerInstructions: [] },
  });
  const { connection } = connectRpc({ url: 'http://127.0.0.1:1' }, { timeoutMs: 1_000 });
  const fetched = spyOn(globalThis, 'fetch').mockImplementation((async (_: unknown, init: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init.body));
    const listed =
      params[0] === data.toBase58() ? [{ signature, slot: accepted + 1, err: null, memo: null }] : [];
    const refused = method === 'getTransaction' && params[1].maxSupportedTransactionVersion < version;
    const result = method === 'getTransaction' ? found() : listed;
    return Response.json({
      jsonrpc: '2.0',
      id,
      ...(refused
        ? { error: { code: -32015, message: 'Transaction version is not supported' } }
        : { result }),
    });
  }) as unknown as typeof fetch);
  try {
    const chain = connect([connection]);
    expect(await chain.readProgramHistory(accepted)).toEqual([
      { program: 'gacha', signature, slot: accepted + 1, kind: 'upgrade' },
    ]);
    version = 2;
    await expect(chain.readProgramHistory(accepted)).rejects.toMatchObject({ reason: 'version' });
  } finally {
    fetched.mockRestore();
  }
});

test('headers reach only the configured URL, a redirect fails, and every request is counted', async () => {
  const seen: (string | null)[] = [];
  let count = 0;
  const other = Bun.serve({
    port: 0,
    fetch(request) {
      seen.push(`followed ${request.headers.get('x-token')}`);
      return new Response();
    },
  });
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      seen.push(request.headers.get('x-token'));
      return count === 1 ? new Response('', { status: 403 }) : Response.redirect(other.url.href, 307);
    },
  });
  try {
    const { connection } = connectRpc(
      { url: server.url.href, headers: { 'x-token': 'key' } },
      { timeoutMs: 1_000, onRequest: () => void count++ },
    );
    await expect(connection.getSlot()).rejects.toThrow('403');
    await expect(connection.getSlot()).rejects.toThrow();
    expect(seen).toEqual(['key', 'key']);
    expect(count).toBe(2);
  } finally {
    await Promise.all([server.stop(true), other.stop(true)]);
  }
});
