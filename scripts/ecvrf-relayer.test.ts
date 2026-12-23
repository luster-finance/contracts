import { expect, spyOn, test } from 'bun:test';
import { BN, BorshCoder, type Idl } from '@anchor-lang/core';
import { ed25519 } from '@noble/curves/ed25519';
import {
  type AccountInfo,
  ComputeBudgetProgram,
  Connection,
  Ed25519Program,
  Keypair,
  PublicKey,
  SendTransactionError,
  SYSVAR_SLOT_HASHES_PUBKEY,
  Transaction,
  TransactionMessage,
} from '@solana/web3.js';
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
import type { Attempt } from './ecvrf-settlement';
import { BuildFailure, RpcFailure } from './ecvrf-settler';
import {
  classifySendError,
  connectEcvrfChain,
  connectRpc,
  landedReason,
  type PriorityFee,
  type RelayedDraw,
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

const encodeTicket = (state: 'Pending' | 'Won' | 'Refunded' = 'Pending', claimed = false) =>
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
        keys: [buyer, ticketAddress, recordAddress].map((pubkey) => ({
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
  spyOn(connection, 'getSlot').mockResolvedValue(slot + 1);
  const blockhash = spyOn(connection, 'getLatestBlockhashAndContext').mockResolvedValue({
    context: { slot: blockhashSlot },
    value: { blockhash: PublicKey.default.toBase58(), lastValidBlockHeight: 900 },
  });
  return { connection, accounts, blockhash };
}

const pendingDraw = (changes: Partial<EcvrfAdmission> = {}): RelayedDraw => ({
  data: {
    status: 'pending',
    signature: 'purchase',
    updatedSlot: accepted,
    ecvrf: { admission: { ...admission, ...changes }, settlement: null },
  },
});

function connect(
  connections: Connection[],
  {
    readDraw = async () => pendingDraw(),
    priorityFee = free,
  }: Partial<Parameters<typeof connectEcvrfChain>[0]> = {},
) {
  return connectEcvrfChain({
    sources: connections.map((connection, i) => ({ name: `rpc-${i}`, connection })),
    genesisHash: 'genesis',
    deployment: fixed.deployment,
    readDraw,
    proverSeed,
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
  const built = await connect([connection]).build('settle', admission, {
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
    const built = await connect([connection]).build(purpose, admission, {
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
    const built = await chain.build('settle', admission, { fromSlot: accepted + 3, alternate: 0 });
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

test('the configured priority fee is added within its limit for one transaction', async () => {
  const { connection } = await rpc('http://127.0.0.1:1');
  const priorityFee = { unitPrice: 50_000, unitLimit: 100_000, maxLamports: 5_000 };
  const built = await connect([connection], { priorityFee }).build('settle', admission, {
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
  const options = { fromSlot: accepted + 3, alternate: 0 };
  await chain.build('settle', admission, options);
  expect(second.connection.getMultipleAccountsInfoAndContext).not.toHaveBeenCalled();
  // The row of the accepted slot is gone from the first RPC.
  sysvar.data.writeBigUInt64LE(BigInt(accepted + 1), 8);
  const failure = await chain.build('settle', admission, options).catch((error) => error);
  expect(failure).toBeInstanceOf(BuildFailure);
  expect(failure.reason).toBe('SlotHashMissing');
  const built = await chain.build('settle', admission, { ...options, alternate: 1 });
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

test('weighted, SPL, foreign and altered purchases are unsupported', async () => {
  const { connection } = await rpc('http://127.0.0.1:1');
  const reasons = async (changes: Partial<EcvrfAdmission>) =>
    connect([connection], { readDraw: async () => pendingDraw(changes) }).readAdmission(fixed.ticket);
  expect(await reasons({})).toEqual({ admission });
  expect(await reasons({ kind: 'weighted' })).toEqual({ unsupported: 'not-fixed-ecvrf' });
  expect(await reasons({ pool: fixed.buyer })).toEqual({ unsupported: 'not-fixed-ecvrf' });
  expect(await reasons({ currency: fixed.buyer })).toEqual({ unsupported: 'not-sol-payment' });
  expect(await reasons({ deployment: '11'.repeat(32) })).toEqual({ unsupported: 'other-deployment' });
  expect(await reasons({ amount: '1' })).toEqual({ unsupported: 'invalid-admission' });
  const readDraw = async () => {
    throw Object.assign(new Error('weighted'), { code: 'unsupportedTicket' });
  };
  expect(await connect([connection], { readDraw }).readAdmission(fixed.ticket)).toEqual({
    unsupported: 'not-fixed-ecvrf',
  });
});

test('ticket, status and queue reads follow the finalized accounts', async () => {
  for (const [state, expected] of [
    ['Pending', 'pending'],
    ['Won', 'settled'],
    ['Refunded', 'refunded'],
  ] as const) {
    const { connection } = await rpc('http://127.0.0.1:1', { state });
    expect(await connect([connection]).readTicket(admission)).toEqual({
      slot: accepted + 3,
      state: expected,
      claimed: false,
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
  expect(await chain.queueHead()).toBe(fixed.ticket);
  accounts.set(poolAddress.toBase58(), account(await pool(2)));
  expect(await chain.queueHead()).toBeNull();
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

test('failed reads never carry the RPC URL', async () => {
  const { connection } = await rpc(secretUrl);
  const fail = async () => {
    throw new Error(`failed to fetch ${secretUrl}`);
  };
  for (const method of [
    'getSlot',
    'getBlockHeight',
    'getAccountInfoAndContext',
    'getMultipleAccountsInfoAndContext',
  ] as const)
    spyOn(connection, method).mockImplementation(fail);
  const chain = connect([connection], { readDraw: fail });
  for (const read of [
    chain.confirmedSlot(),
    chain.finalizedBlockHeight(),
    chain.readTicket(admission),
    chain.readAdmission(fixed.ticket),
    chain.sources[0].read(),
    chain.readPrograms(),
    chain.build('settle', admission, { fromSlot: 0, alternate: 0 }),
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
    await expect(connectRpc(server.url.href, 20).connection.getSlot()).rejects.toThrow();
  } finally {
    await server.stop(true);
  }
});

test('replies of a JSON-RPC server are told apart through web3.js', async () => {
  const { connection: reader } = await rpc('http://127.0.0.1:1');
  const built = await connect([reader]).build('settle', admission, { fromSlot: accepted + 3, alternate: 0 });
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
    const chain = connect([connectRpc(server.url.href, 200).connection]);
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
    const { connection, limited } = connectRpc(server.url.href, 1_000);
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
    .build('settle', admission, { fromSlot: accepted + 3, alternate: 0 })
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
    decode((await chain.build('settle', admission, { fromSlot: accepted + 3, alternate: 0 }))!.transaction)
      .instructions.length;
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
