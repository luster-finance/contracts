import assert from 'node:assert/strict';
import { BN, Program, type IdlAccounts } from '@anchor-lang/core';
import {
  Connection,
  Ed25519Program,
  Keypair,
  PublicKey,
  SendTransactionError,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
} from '@solana/web3.js';
import bs58 from 'bs58';
import { spyOn, test } from 'bun:test';
import {
  assetAddress,
  classifyEcvrfPurchaseError,
  closeEcvrfTicketInstruction,
  decodeEcvrfCloseEvent,
  decodeEcvrfClosures,
  digest,
  ecvrfConfigAddress,
  ecvrfRecordAddress,
  EcvrfReadError,
  gachaProgram,
  isNewerTransaction,
  machinePrize,
  poolAddress,
  readEcvrfDraw,
  readEcvrfProof,
  readFixedEcvrfAdmission,
  readTransaction,
  requestEcvrfInstructions,
  restoreEcvrfProof,
  verifyEcvrfDelivery,
  verifyEcvrfFinalizedAward,
  verifyEcvrfFinalizedDelivery,
  verifyEcvrfProof,
  type EcvrfProof,
} from '../../client/gacha.mjs';
import gachaIdl from '../../client/idl/gacha.json';
import paymentsIdl from '../../client/idl/payments.json';
import { nativeMint } from '../../client/payments.mjs';
import type { Gacha } from '../../client/types/gacha';
import { decodeTransaction } from '../../indexer/decode';
import type { Draw } from '../../indexer/model';
import { Store } from '../../indexer/store';
import devnet from '../fixtures/devnet-version-1.json';
import fixtures from '../fixtures/ecvrf-contract.json';

const fixed = fixtures[0];
const buyer = new PublicKey(fixed.buyer);
const ticket = new PublicKey(fixed.ticket);
const record = ecvrfRecordAddress(ticket);
const proceeds = new PublicKey(fixed.proceeds);
const asset = new PublicKey(fixed.asset);
const payer = PublicKey.unique();
const signer = Keypair.fromSeed(new Uint8Array(32).fill(2));
const otherTicket = PublicKey.unique();
const purchaseSlot = Number(fixed.acceptedSlot);
const settleSlot = purchaseSlot + 1;
const deadlineSlot = purchaseSlot + Number(fixed.timeout);
const claimSlot = deadlineSlot + 2;
const accountSlot = claimSlot + 1;
const hex = (value: string) => Buffer.from(value, 'hex');
const sig = (byte: number) => bs58.encode(Buffer.alloc(64, byte));
const purchaseSignature = sig(1);
const settlementSignature = sig(2);
const refundSignature = sig(3);
const claimSignature = sig(4);
const failedSignature = sig(5);
const unrelatedSignature = sig(6);
const wrongSignature = sig(7);
const closeSignature = sig(8);

type Call = { id: string; method: string; params: unknown[] };
class RpcFailure {
  error: { code: number; message: string };
  constructor(code: number, message: string) {
    this.error = { code, message };
  }
}
function rpc(reply: (call: Call) => unknown) {
  const calls: Call[] = [];
  const fetchRpc: typeof fetch = Object.assign(
    async (_url: RequestInfo | URL, init?: RequestInit) => {
      const call: Call = JSON.parse(String(init?.body));
      calls.push(call);
      const result = reply(call);
      if (result instanceof Response) return result;
      const body = result instanceof RpcFailure ? { error: result.error } : { result };
      return Response.json({ jsonrpc: '2.0', id: call.id, ...body });
    },
    { preconnect: () => {} },
  );
  const connection = new Connection('http://127.0.0.1:1', {
    commitment: 'processed',
    disableRetryOnRateLimit: true,
    fetch: fetchRpc,
  });
  return { connection, calls };
}

const program = new Program<Gacha>(gachaIdl, { connection: rpc(() => null).connection });
const coder = program.coder;
type AccountName = keyof IdlAccounts<Gacha>;
async function account<N extends AccountName>(name: N, value: IdlAccounts<Gacha>[N]) {
  const data = await coder.accounts.encode(name, value);
  return {
    data: [data.toString('base64'), 'base64'],
    owner: gachaProgram.toBase58(),
    lamports: 1,
    executable: false,
    rentEpoch: 0,
  };
}

function instruction(data: Buffer, ...accounts: PublicKey[]) {
  return new TransactionInstruction({
    programId: gachaProgram,
    keys: accounts.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })),
    data,
  });
}

function tx(
  signature: string,
  slot: number,
  instructions: TransactionInstruction[],
  cpi: boolean | number = false,
  failed = false,
) {
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions,
  }).compileToV0Message();
  const compiled = message.compiledInstructions.map((ix) => ({
    programIdIndex: ix.programIdIndex,
    accounts: ix.accountKeyIndexes,
    data: bs58.encode(ix.data),
  }));
  const innerCount = Number(cpi);
  if (innerCount) assert(compiled.length > innerCount);
  return {
    slot,
    version: 0,
    transaction: {
      signatures: [signature],
      message: {
        header: message.header,
        accountKeys: message.staticAccountKeys.map(String),
        recentBlockhash: message.recentBlockhash,
        addressTableLookups: [],
        instructions: innerCount ? compiled.slice(0, -innerCount) : compiled,
      },
    },
    meta: {
      err: failed ? { InstructionError: [0, { Custom: 7005 }] } : null,
      fee: 5000,
      preBalances: [],
      postBalances: [],
      innerInstructions: innerCount
        ? [
            {
              index: compiled.length - innerCount - 1,
              instructions: compiled
                .slice(-innerCount)
                .map((ix, index) => ({ ...ix, stackHeight: index + 2 })),
            },
          ]
        : [],
    },
  };
}

type Version = 'legacy' | 0 | 1 | 2;
/** The answer of an RPC about the same transaction in another version, as Devnet gives it. */
function inVersion(version: Version, source: ReturnType<typeof tx>, max: unknown) {
  if (typeof version === 'number' && !(Number(max) >= version))
    return new RpcFailure(
      -32015,
      `Transaction version (${version}) is not supported by the requesting client`,
    );
  const { addressTableLookups, ...message } = source.transaction.message;
  const transactionConfig = {
    computeUnitLimit: 200_000,
    heapSize: null,
    loadedAccountsDataSizeLimit: null,
    priorityFee: 0,
  };
  const versioned = [{ addressTableLookups }, { transactionConfig }, {}];
  const fields = version === 'legacy' ? {} : versioned[version];
  return {
    ...source,
    version,
    transaction: { ...source.transaction, message: { ...message, ...fields } },
    meta: { ...source.meta, loadedAddresses: { readonly: [], writable: [] } },
  };
}

const accountRead = 'getMultipleAccounts';
const transactionRead = 'getTransaction';
const historyRead = 'getSignaturesForAddress';
type State = 'pending' | 'won' | 'refunded';
type GachaInstruction = 'request' | 'settle' | 'refund' | 'claim' | 'close';
// Lamports sent to an address without an account leave this.
const fundedAddress = {
  data: ['', 'base64'],
  owner: SystemProgram.programId.toBase58(),
  lamports: 890_880,
  executable: false,
  rentEpoch: 0,
};
const ticketStates = { pending: { pending: {} }, won: { won: {} }, refunded: { refunded: {} } };
async function scenario(
  state: State,
  {
    claimed = false,
    cpi = false,
    weighted = false,
    missing = false,
    recordless = false,
    closed = false,
    accountsUnavailable = false,
    funded = [] as readonly ('ticket' | 'record')[],
    mint = nativeMint,
    mask = fixed.masks[0],
    version = 0 as Version,
    suffix = {} as Partial<Record<GachaInstruction, Buffer>>,
  } = {},
) {
  const padded = (name: GachaInstruction, ix: TransactionInstruction) => {
    ix.data = Buffer.concat([ix.data, suffix[name] ?? Buffer.alloc(0)]);
    return ix;
  };
  const drawPool = weighted ? new PublicKey(fixtures[1].pool) : poolAddress;
  const purchaseQuote = hex(fixed.quote);
  const verifier = Ed25519Program.createInstructionWithPrivateKey({
    privateKey: signer.secretKey,
    message: purchaseQuote,
  });
  const offset = verifier.data.readUInt16LE(2);
  const quoteSignature = verifier.data.subarray(offset, offset + 64);
  const [, request] = await requestEcvrfInstructions(
    program.provider.connection,
    poolAddress,
    buyer,
    hex(fixed.nonce),
    {
      quote: purchaseQuote,
      quoteSigner: signer.publicKey,
      signature: quoteSignature,
    },
  );
  padded('request', request);
  const wrapper = SystemProgram.transfer({ fromPubkey: payer, toPubkey: ticket, lamports: 0 });
  const settleData = coder.instruction.encode('settleEcvrf', { proof: Array.from(hex(fixed.proof)) });
  const settle = (receipt: PublicKey) =>
    padded(
      'settle',
      instruction(
        settleData,
        payer,
        receipt,
        record,
        buyer,
        poolAddress,
        gachaProgram,
        gachaProgram,
        gachaProgram,
        asset,
      ),
    );
  const refund = padded(
    'refund',
    instruction(coder.instruction.encode('refundEcvrf', {}), ticket, record, poolAddress),
  );
  const recipient = state === 'refunded' ? buyer : proceeds;
  const claim = padded(
    'claim',
    instruction(
      coder.instruction.encode('claimPayment', {}),
      poolAddress,
      ticket,
      buyer,
      recipient,
      mint.equals(nativeMint) ? gachaProgram : mint,
    ),
  );
  const transactions = new Map([
    [
      purchaseSignature,
      tx(purchaseSignature, purchaseSlot, [wrapper, verifier, ...(cpi ? [wrapper] : []), request], cpi),
    ],
    [
      settlementSignature,
      tx(settlementSignature, settleSlot, [settle(otherTicket), wrapper, settle(ticket)], cpi),
    ],
    [refundSignature, tx(refundSignature, deadlineSlot, [wrapper, refund], cpi)],
    [claimSignature, tx(claimSignature, claimSlot, [wrapper, claim], cpi)],
    [failedSignature, tx(failedSignature, settleSlot, [settle(ticket)], false, true)],
    [unrelatedSignature, tx(unrelatedSignature, settleSlot, [wrapper])],
    [wrongSignature, tx(wrongSignature, settleSlot, [settle(otherTicket)])],
  ]);
  const payment = { mint: mint.toBase58(), amount: fixed.amount };
  const ticketAccount = await account('ticket', {
    pool: drawPool,
    buyer,
    requestId: Array.from(hex(fixed.nonce)),
    bump: 0,
    oddsVersion: new BN(fixed.oddsVersion),
    seed: Array.from(hex(fixed.seed)),
    randomness: record,
    deadlineSlot: new BN(deadlineSlot),
    paymentMint: mint,
    amount: new BN(fixed.amount),
    treasury: proceeds,
    claimed,
    state: ticketStates[state],
    asset: state === 'won' ? asset : PublicKey.default,
    tier: 0,
    position: state === 'won' ? fixed.position : 0,
    declaredValue: new BN(0),
    buybackAmount: new BN(0),
    buybackUntil: new BN(0),
    availableBefore: [mask, ...fixed.masks.slice(1)].map((value) => new BN(value)),
    weights: fixed.weights,
  });
  const settlement =
    state === 'won'
      ? {
          proof: Array.from(hex(fixed.proof)),
          output: Array.from(hex(fixed.output)),
          commitment: Array.from(hex(fixed.commitment)),
          prize: asset,
          slot: new BN(settleSlot),
          slotHash: Array.from(hex(fixed.slotHash)),
        }
      : null;
  const recordAccount = await account('ecvrfRecord', {
    receipt: ticket,
    deployment: Array.from(hex(fixed.deployment)),
    publicKey: Array.from(hex(fixed.publicKey)),
    root: Array.from(hex(fixed.root)),
    snapshot: Array.from(hex(fixed.snapshot)),
    quoteDigest: Array.from(hex(fixed.quoteDigest)),
    acceptedSlot: new BN(purchaseSlot),
    timeout: new BN(fixed.timeout),
    poolMint: new PublicKey(fixed.poolMint),
    poolPrice: new BN(fixed.poolPrice),
    settlement,
  });
  const configAccount = await account('ecvrfConfig', {
    deployment: Array.from(hex(fixed.deployment)),
    publicKey: Array.from(hex(fixed.publicKey)),
  });
  if (closed) {
    assert(claimed && state !== 'pending');
    const eventData = Buffer.alloc(919);
    hex('e445a52e51cb9a1d').copy(eventData);
    digest('event:EcvrfTicketClosed').copy(eventData, 8, 0, 8);
    eventData.writeUInt8(1, 16);
    eventData.writeUInt32LE(381, 17);
    Buffer.from(ticketAccount.data[0], 'base64').copy(eventData, 21);
    eventData.writeUInt32LE(505, 402);
    Buffer.from(recordAccount.data[0], 'base64').copy(eventData, 406);
    eventData.writeBigUInt64LE(2_940_650n, 911);
    const close = padded(
      'close',
      await closeEcvrfTicketInstruction(program.provider.connection, ticket, buyer),
    );
    const packet = instruction(eventData, close.keys[3].pubkey);
    transactions.set(
      closeSignature,
      tx(closeSignature, accountSlot, cpi ? [wrapper, close, packet] : [close, packet], cpi ? 2 : 1),
    );
  }
  const events = (rows: Buffer[]) => [
    `Program ${gachaProgram} invoke [1]`,
    ...rows.map((row) => `Program data: ${row.toString('base64')}`),
    `Program ${gachaProgram} success`,
  ];
  const event = (name: string, tag: string, fields: unknown) =>
    Buffer.concat([digest(`event:${tag}`).subarray(0, 8), coder.types.encode(name, fields)]);
  const logs = new Map([
    [
      claimSignature,
      events([
        event('paymentClaimed', 'PaymentClaimed', {
          pool: poolAddress,
          receipt: ticket,
          buyer,
          recipient,
          paymentMint: mint,
          amount: new BN(fixed.amount),
          refunded: state === 'refunded',
        }),
      ]),
    ],
    [
      purchaseSignature,
      events([
        event('drawRequested', 'DrawRequested', {
          receipt: ticket,
          pool: poolAddress,
          buyer,
          requestId: Array.from(hex(fixed.nonce)),
          seed: Array.from(hex(fixed.seed)),
          randomness: record,
          version: new BN(fixed.oddsVersion),
          paymentMint: mint,
          amount: new BN(fixed.amount),
          ticketPrice: new BN(fixed.poolPrice),
          deadlineSlot: new BN(deadlineSlot),
        }),
        event('ecvrfBound', 'EcvrfBound', {
          receipt: ticket,
          deployment: Array.from(hex(fixed.deployment)),
          publicKey: Array.from(hex(fixed.publicKey)),
          root: Array.from(hex(fixed.root)),
          snapshot: Array.from(hex(fixed.snapshot)),
          available: fixed.masks.map((row) => new BN(row)),
          weights: fixed.weights,
          quoteBinding: Array.from(hex(fixed.quoteBinding)),
          quoteDigest: Array.from(hex(fixed.quoteDigest)),
          acceptedSlot: new BN(purchaseSlot),
          timeout: new BN(fixed.timeout),
          proceeds,
          poolMint: new PublicKey(fixed.poolMint),
          poolPrice: new BN(fixed.poolPrice),
          quoteSigner: signer.publicKey,
        }),
      ]),
    ],
    [
      refundSignature,
      events([
        event('drawRefunded', 'DrawRefunded', {
          receipt: ticket,
          pool: poolAddress,
          buyer,
          seed: Array.from(hex(fixed.seed)),
          randomness: record,
          paymentMint: mint,
          amount: new BN(fixed.amount),
          deadlineSlot: new BN(deadlineSlot),
        }),
      ]),
    ],
    [
      settlementSignature,
      events([
        event('ecvrfDelivered', 'EcvrfDelivered', {
          receipt: ticket,
          asset,
          prize: asset,
          tier: 0,
          position: fixed.position,
          proof: Array.from(hex(fixed.proof)),
          output: Array.from(hex(fixed.output)),
          commitment: Array.from(hex(fixed.commitment)),
          slotHash: Array.from(hex(fixed.slotHash)),
        }),
      ]),
    ],
  ]);
  const history = [
    ...(closed ? [closeSignature] : []),
    ...(claimed ? [claimSignature] : []),
    ...(state === 'refunded' ? [refundSignature] : []),
    ...(state === 'won' ? [failedSignature, wrongSignature, unrelatedSignature, settlementSignature] : []),
    purchaseSignature,
  ].map((signature) => {
    const entry = transactions.get(signature);
    assert(entry);
    return { signature, slot: entry.slot, err: entry.meta.err, memo: null };
  });
  const replies = new Map<string, unknown>();
  const mock = rpc(({ method, params }) => {
    const reply = replies.get(String(params[0]));
    if (reply !== undefined && method === transactionRead) return reply;
    switch (method) {
      case 'getMultipleAccounts':
        if (accountsUnavailable) throw new Error('Account reads are unavailable');
        assert.deepEqual(params[1], { commitment: 'finalized', encoding: 'base64' });
        const accounts = new Map<unknown, unknown>([
          [ticket.toBase58(), missing || closed ? null : ticketAccount],
          [record.toBase58(), missing || recordless || closed ? null : recordAccount],
          [ecvrfConfigAddress(poolAddress).toBase58(), configAccount],
        ]);
        for (const name of funded)
          accounts.set((name === 'ticket' ? ticket : record).toBase58(), fundedAddress);
        assert(Array.isArray(params[0]));
        return {
          context: { slot: accountSlot },
          value: params[0].map((address: unknown) => {
            const value = accounts.get(address);
            assert(value !== undefined, `Unexpected account ${address}`);
            return value;
          }),
        };
      case 'getTransaction':
        const { commitment, maxSupportedTransactionVersion: max } = params[1] as Record<string, unknown>;
        assert.equal(commitment, 'finalized');
        const signature = String(params[0]);
        const tx = transactions.get(signature);
        if (!tx) return null;
        const logMessages = logs.get(signature) ?? null;
        return inVersion(version, { ...tx, meta: { ...tx.meta, logMessages } as typeof tx.meta }, max);
      case 'getSlot':
        return accountSlot;
      case 'getSignaturesForAddress': {
        assert.equal(params[0], ticket.toBase58());
        assert.match(JSON.stringify(params[1]), /"commitment":"finalized"/);
        const before = /"before":"(\w+)"/.exec(JSON.stringify(params[1]))?.[1];
        const from = before ? history.findIndex(({ signature }) => signature === before) + 1 : 0;
        return history.slice(from, from + 1000);
      }
      default:
        throw new Error(`Unexpected RPC method ${method}`);
    }
  });
  const instructions = { wrapper, verifier, request, settle: settle(ticket), refund };
  return { ...mock, payment, history, transactions, replies, logs, quoteSignature, instructions };
}

const methods = (calls: Call[]) => calls.map(({ method }) => method);
const read = { ticket, purchaseSignature };
const hasCode = (code: string) => (error: unknown) => error instanceof EcvrfReadError && error.code === code;

test.each([false, true])(
  'a closed fixed purchase has the same result, including through CPI (%s)',
  async (cpi) => {
    const before = await scenario('won', { claimed: true, cpi });
    const after = await scenario('won', { claimed: true, cpi, closed: true });
    const known = { ticket, purchaseSignature, settlementSignature, claimSignature };
    assert.deepEqual(
      await readEcvrfDraw(after.connection, known),
      await readEcvrfDraw(before.connection, known),
    );
    const tx = await readTransaction(after.connection, closeSignature);
    assert(tx?.meta);
    const closed = decodeEcvrfClosures(tx);
    assert.equal(closed.status, 'known');
    if (closed.status === 'known') assert.equal(closed.events[0]?.returnedLamports, 2_940_650n);
    assert.deepEqual(decodeEcvrfClosures({ ...tx, meta: { ...tx.meta, innerInstructions: null } }), {
      status: 'unknown',
    });
    assert.deepEqual(decodeEcvrfClosures({ ...tx, meta: { ...tx.meta, err: 'AccountNotFound' } }), {
      status: 'known',
      events: [],
    });
    const source = after.transactions.get(closeSignature)!;
    const indexed = [
      { kind: 'ecvrfClose', id: ticket.toBase58(), buyer: buyer.toBase58(), returnedLamports: '2940650' },
    ];
    assert.deepEqual(
      decodeTransaction({ ...source, meta: { ...source.meta, logMessages: ['Log truncated'] } }),
      indexed,
    );
    const parent = source.transaction.message.instructions[0];
    const gacha = source.transaction.message.accountKeys.indexOf(gachaProgram.toBase58());
    const claim = {
      ...parent,
      programIdIndex: gacha,
      data: bs58.encode(digest('global:claim_payment').subarray(0, 8)),
    };
    const mixed = {
      ...source,
      transaction: {
        ...source.transaction,
        message: {
          ...source.transaction.message,
          instructions: [...source.transaction.message.instructions, claim],
        },
      },
      meta: { ...source.meta, logMessages: ['Log truncated'] },
    };
    assert.throws(() => decodeTransaction(mixed), /Incomplete RPC execution trace/);
    const db = new Store(':memory:', 'test', 1);
    const cursor = db.cursor();
    const block = {
      hash: 'block',
      slot: 1,
      parent: { hash: 'genesis', slot: 0 },
      transactions: [{ signature: closeSignature, raw: mixed }],
    };
    assert.throws(() => db.apply(block), /Incomplete RPC execution trace/);
    assert.equal(db.head(), null);
    assert.equal(db.cursor(), cursor);
    db.db.close();
    const forged = structuredClone(source);
    const event = forged.meta.innerInstructions[0].instructions.at(-1)!;
    event.programIdIndex = cpi ? parent.programIdIndex : 0;
    after.replies.set(closeSignature, { ...forged, meta: { ...forged.meta, logMessages: null } });
    await assert.rejects(
      restoreEcvrfProof(after.connection, { ...known, closeSignature }),
      hasCode('historyUnavailable'),
    );
  },
);

test.each(['won', 'refunded'] as const)(
  'a public ECVRF proof survives a third-party close of a pre-update %s ticket',
  async (state) => {
    const before = await scenario(state, { accountsUnavailable: true });
    const after = await scenario(state, {
      accountsUnavailable: true,
      claimed: true,
      cpi: true,
      closed: true,
    });
    const options = {
      ticket,
      purchaseSignature,
      ...(state === 'won' ? { settlementSignature } : { refundSignature }),
    };
    const first = await readEcvrfProof(before.connection, options);
    const restored = await restoreEcvrfProof(after.connection, { ...options, closeSignature });
    assert.equal(JSON.stringify(restored), JSON.stringify(first));
    assert.deepEqual(await verifyEcvrfProof(after.connection, restored, read), { status: 'verified' });
    assert(![...before.calls, ...after.calls].some(({ method }) => method.includes('Account')));
    if (first.outcome.status === 'settled') {
      const settlement = { ...first.outcome.settlement, signature: wrongSignature };
      // The signature of the enclosing transaction is independent of the mathematical proof.
      assert(first.candidates);
      verifyEcvrfDelivery(first.admission, settlement, first.candidates);
      const proof = { ...first, outcome: { ...first.outcome, signature: wrongSignature, settlement } };
      assert.deepEqual(await verifyEcvrfProof(after.connection, proof, read), { status: 'mismatch' });
    }

    function* leaves(value: unknown, path: string[] = []): Generator<string[]> {
      if (value !== null && typeof value === 'object') {
        for (const [field, item] of Object.entries(value)) yield* leaves(item, [...path, field]);
      } else {
        yield path;
      }
    }
    // The execution trace decides these without the program logs.
    after.logs.clear();
    assert.deepEqual(await verifyEcvrfProof(after.connection, first, read), { status: 'verified' });
    for (const path of leaves(first)) {
      const proof = structuredClone(first);
      const value = path
        .slice(0, -1)
        .reduce(
          (section, field) => section[field] as Record<string, unknown>,
          proof as Record<string, unknown>,
        );
      const field = path.at(-1)!;
      value[field] = field === 'signature' ? wrongSignature : value[field] === null ? true : null;
      assert.notEqual(
        (await verifyEcvrfProof(after.connection, proof, read)).status,
        'verified',
        path.join('.'),
      );
      const canonical = path.reduce<unknown>(
        (section, name) => (section as Record<string, unknown>)[name],
        first,
      );
      if (typeof canonical !== 'string' || !/^\d{1,15}$/.test(canonical)) continue;
      value[field] = Number(canonical);
      assert.deepEqual(
        await verifyEcvrfProof(after.connection, proof, read),
        { status: 'mismatch' },
        path.join('.'),
      );
    }
    after.replies.set(purchaseSignature, null);
    assert.deepEqual(await verifyEcvrfProof(after.connection, first, read), { status: 'unavailable' });
  },
);

/** Add the program log lines that the indexer needs, with the events of the transaction in each Gacha call. */
function indexable(source: ReturnType<typeof tx>, events: string[] = []) {
  const { instructions, accountKeys } = source.transaction.message;
  const rows = events.filter((line) => line.startsWith('Program data: '));
  const inner = new Map(source.meta.innerInstructions.map((ix) => [ix.index, ix.instructions]));
  const logMessages: string[] = [];
  const stack: string[] = [];
  const leave = (depth: number) => {
    while (stack.length >= depth) logMessages.push(`Program ${stack.pop()} success`);
  };
  for (const [index, top] of instructions.entries()) {
    for (const ix of [{ ...top, stackHeight: 1 }, ...(inner.get(index) ?? [])]) {
      leave(ix.stackHeight);
      const program = accountKeys[ix.programIdIndex];
      stack.push(program);
      logMessages.push(`Program ${program} invoke [${stack.length}]`);
      if (program === gachaProgram.toBase58()) logMessages.push(...rows);
    }
    leave(1);
  }
  return { ...source, meta: { ...source.meta, logMessages } };
}

const suffixes = { 'one zero byte': Buffer.alloc(1), 'another instruction': digest('global:claim_payment') };
const suffixedInstructions = [
  ['request', 'won'],
  ['settle', 'won'],
  ['refund', 'refunded'],
  ['claim', 'won'],
  ['claim', 'refunded'],
  ['close', 'won'],
  ['close', 'refunded'],
] as const;

test.each(
  suffixedInstructions.flatMap(([name, state]) =>
    [false, true].flatMap((cpi) =>
      Object.entries(suffixes).map(([bytes, suffix]) => ({ name, state, cpi, bytes, suffix })),
    ),
  ),
)(
  'bytes after a $name of a $state ticket change no result (CPI: $cpi, $bytes)',
  async ({ name, state, cpi, suffix }) => {
    async function results(suffix?: Buffer) {
      const options = { claimed: true, cpi, suffix: { [name]: suffix } };
      const open = await scenario(state, options);
      const closed = await scenario(state, { ...options, closed: true });
      const outcome = state === 'won' ? { settlementSignature } : { refundSignature };
      const saved = { ...read, ...outcome, claimSignature };
      const proof = await readEcvrfProof(open.connection, read);
      const { settlement } = proof.outcome;
      for (const connection of [open.connection, closed.connection])
        if (settlement) await verifyEcvrfFinalizedAward(connection, proof.admission, settlement);
      const close = await readTransaction(closed.connection, closeSignature);
      assert(close);
      const source = closed.transactions.get(closeSignature)!;
      const signatures = [purchaseSignature, ...Object.values(outcome), claimSignature, closeSignature];
      return {
        open: await readEcvrfDraw(open.connection, { ticket }),
        openSaved: await readEcvrfDraw(open.connection, saved),
        closed: await readEcvrfDraw(closed.connection, { ticket }),
        closedSaved: await readEcvrfDraw(closed.connection, { ...saved, closeSignature }),
        proof,
        restored: await restoreEcvrfProof(closed.connection, { ticket }),
        verified: await verifyEcvrfProof(closed.connection, proof, read),
        closures: decodeEcvrfClosures(close),
        indexed: signatures.map((signature) =>
          decodeTransaction(
            indexable(closed.transactions.get(signature)!, closed.logs.get(signature) ?? undefined),
          ),
        ),
        indexedWithoutLogs: decodeTransaction({
          ...source,
          meta: { ...source.meta, logMessages: ['Log truncated'] },
        }),
      };
    }
    const [plain, suffixed] = [await results(), await results(suffix)];
    assert.deepEqual(plain.verified, { status: 'verified' });
    assert.deepEqual(plain.restored, plain.proof);
    assert(plain.closures.status === 'known' && plain.closures.events.length === 1);
    assert(plain.indexed.every((facts) => facts.length > 0));
    assert.deepEqual(suffixed, plain);
    if (name !== 'close') return;
    // Without its event, the close is a gap in the history and not another transaction.
    const { connection, replies, transactions } = await scenario(state, {
      claimed: true,
      cpi,
      closed: true,
      suffix: { close: suffix },
    });
    const incomplete = structuredClone(transactions.get(closeSignature)!);
    incomplete.meta.innerInstructions[0].instructions.pop();
    replies.set(closeSignature, incomplete);
    await assert.rejects(
      readEcvrfDraw(connection, { ...read, closeSignature }),
      hasCode('historyUnavailable'),
    );
  },
);

test.each([false, true])(
  'incomplete purchase and settlement traces are unavailable after closure (CPI: %s)',
  async (cpi) => {
    const { connection, replies, transactions } = await scenario('won', { cpi, closed: true, claimed: true });
    const options = { ...read, settlementSignature };
    const proof = await readEcvrfProof(connection, options);
    for (const signature of [purchaseSignature, settlementSignature]) {
      const original = transactions.get(signature)!;
      const { innerInstructions: _, ...withoutInner } = original.meta;
      const incomplete = [null];
      const metadata = cpi
        ? [...incomplete, withoutInner, { ...withoutInner, innerInstructions: null }]
        : incomplete;
      for (const meta of metadata) {
        replies.set(signature, { ...original, meta });
        await assert.rejects(readEcvrfProof(connection, options), hasCode('historyUnavailable'));
        await assert.rejects(readEcvrfDraw(connection, options), hasCode('historyUnavailable'));
        assert.deepEqual(await verifyEcvrfProof(connection, proof, read), { status: 'unavailable' });
      }

      replies.set(signature, { ...original, slot: accountSlot + 1 });
      await assert.rejects(readEcvrfProof(connection, options), hasCode('transactionNotFound'));
      await assert.rejects(readEcvrfDraw(connection, options), hasCode('historyUnavailable'));
      assert.deepEqual(await verifyEcvrfProof(connection, proof, read), { status: 'unavailable' });

      replies.set(signature, { ...original, meta: { ...original.meta, err: 'AccountNotFound' } });
      assert.deepEqual(await verifyEcvrfProof(connection, proof, read), { status: 'mismatch' });
      const unrelated = transactions.get(unrelatedSignature)!;
      replies.set(signature, {
        ...unrelated,
        slot: original.slot,
        transaction: { ...unrelated.transaction, signatures: [signature] },
      });
      assert.deepEqual(await verifyEcvrfProof(connection, proof, read), { status: 'mismatch' });
      replies.delete(signature);
    }
  },
);

const truncated = ['Log truncated'];

test.each([
  ['won', purchaseSignature, 'historyUnavailable'],
  ['won', settlementSignature, 'historyUnavailable'],
  ['refunded', purchaseSignature, 'historyUnavailable'],
  ['refunded', refundSignature, null],
] as const)(
  'a %s proof is restored and verified when the logs of transaction %s are truncated',
  async (state, signature, beforeClose) => {
    for (const cpi of [false, true]) {
      const open = await scenario(state, { cpi });
      const closed = await scenario(state, { cpi, claimed: true, closed: true });
      const proof = await readEcvrfProof(open.connection, read);
      open.logs.set(signature, truncated);
      closed.logs.set(signature, truncated);
      if (beforeClose) await assert.rejects(readEcvrfProof(open.connection, read), hasCode(beforeClose));
      else assert.deepEqual(await readEcvrfProof(open.connection, read), proof);
      assert.equal(
        JSON.stringify(await restoreEcvrfProof(closed.connection, { ...read, closeSignature })),
        JSON.stringify(proof),
      );
      assert.deepEqual(await verifyEcvrfProof(open.connection, proof, read), { status: 'verified' });
      if (proof.outcome.status !== 'settled') continue;
      const forged = structuredClone(proof);
      assert(forged.outcome.settlement);
      forged.outcome.settlement.slotHash = '00'.repeat(32);
      assert.deepEqual(await verifyEcvrfProof(open.connection, forged, read), { status: 'mismatch' });
    }
  },
);

test.each(['ticket', 'record', 'both'] as const)(
  'lamports sent to a closed address (%s) do not hide the result',
  async (address) => {
    const funded = address === 'both' ? (['ticket', 'record'] as const) : [address];
    const options = { claimed: true, closed: true };
    const closed = await scenario('won', options);
    const { connection } = await scenario('won', { ...options, funded });
    assert.deepEqual(await readEcvrfDraw(connection, read), await readEcvrfDraw(closed.connection, read));
    const { admission, outcome } = await readEcvrfProof(connection, read);
    assert(outcome.settlement);
    await verifyEcvrfFinalizedAward(connection, admission, outcome.settlement);

    const absent = await scenario('pending', { missing: true, funded });
    absent.history.length = 0;
    await assert.rejects(readEcvrfDraw(absent.connection, { ticket }), hasCode('ticketNotFound'));
  },
);

test('a delivery is checked against history after both accounts close', async () => {
  const { connection } = await scenario('won', { claimed: true, closed: true });
  const { admission, candidates, outcome } = await readEcvrfProof(connection, read);
  assert(candidates && outcome.settlement);
  const { settlement } = outcome;
  const winner = await verifyEcvrfFinalizedDelivery(connection, admission, settlement, candidates);
  assert.equal(winner.asset, fixed.asset);

  // Both changes replay without an error, so only the finalized history can reject them.
  const otherSigner = Keypair.fromSeed(new Uint8Array(32).fill(3));
  const { data } = Ed25519Program.createInstructionWithPrivateKey({
    privateKey: otherSigner.secretKey,
    message: hex(admission.quote),
  });
  const at = data.readUInt16LE(2);
  const resigned = {
    ...admission,
    quoteSigner: otherSigner.publicKey.toBase58(),
    quoteSignature: data.toString('hex', at, at + 64),
  };
  const moved = { ...settlement, slot: settlement.slot + 1 };
  for (const [draw, delivered] of [
    [resigned, settlement],
    [admission, moved],
  ] as const) {
    verifyEcvrfDelivery(draw, delivered, candidates);
    await assert.rejects(
      verifyEcvrfFinalizedDelivery(connection, draw, delivered, candidates),
      hasCode('transactionMismatch'),
    );
  }
});

test('a close event needs the event authority and the close of the same ticket as its parent', async () => {
  const { connection } = await scenario('won', { claimed: true, closed: true });
  const closed = await readTransaction(connection, closeSignature);
  assert(closed?.meta?.innerInstructions);
  const keys = closed.transaction.message.getAccountKeys();
  const address = (index: number) => keys.get(index)!.toBase58();
  const [top] = closed.transaction.message.compiledInstructions;
  const [inner] = closed.meta.innerInstructions[0].instructions;
  const parent = {
    program: address(top.programIdIndex),
    accounts: top.accountKeyIndexes.map(address),
    data: Buffer.from(top.data),
  };
  const packet = {
    program: address(inner.programIdIndex),
    accounts: inner.accounts.map(address),
    data: Buffer.from(bs58.decode(inner.data)),
  };
  assert(decodeEcvrfCloseEvent(packet, parent)?.receipt.equals(ticket));

  const other = otherTicket.toBase58();
  const claimTag = digest('global:claim_payment').subarray(0, 8);
  const replaced = (accounts: string[], index: number) => accounts.with(index, other);
  type Trace = Parameters<typeof decodeEcvrfCloseEvent>[0];
  const changes: [string, Trace, Trace | undefined][] = [
    ['another program', { ...packet, program: other }, parent],
    ['another event authority', { ...packet, accounts: [other] }, parent],
    ['a second event account', { ...packet, accounts: [...packet.accounts, other] }, parent],
    ['no parent', packet, undefined],
    ['a parent in another program', packet, { ...parent, program: other }],
    ['a claim as its parent', packet, { ...parent, data: claimTag }],
    ['the close of another ticket', packet, { ...parent, accounts: replaced(parent.accounts, 0) }],
    ['the close of another record', packet, { ...parent, accounts: replaced(parent.accounts, 1) }],
    ['a close for another buyer', packet, { ...parent, accounts: replaced(parent.accounts, 2) }],
    ['a parent with another authority', packet, { ...parent, accounts: replaced(parent.accounts, 3) }],
    ['a parent with another program account', packet, { ...parent, accounts: replaced(parent.accounts, 4) }],
  ];
  for (const [name, changedPacket, changedParent] of changes)
    assert.equal(decodeEcvrfCloseEvent(changedPacket, changedParent), null, name);
});

test('a valid proof from another ticket or purchase is a mismatch', async () => {
  const { connection, calls } = await scenario('won', { accountsUnavailable: true });
  const proof = await readEcvrfProof(connection, { ...read, settlementSignature });
  assert.deepEqual(await verifyEcvrfProof(connection, proof, read), { status: 'verified' });
  calls.length = 0;
  for (const expected of [
    { ...read, ticket: otherTicket },
    { ...read, purchaseSignature: wrongSignature },
  ]) {
    assert.deepEqual(await verifyEcvrfProof(connection, proof, expected), { status: 'mismatch' });
  }
  assert.deepEqual(calls, []);
});

const le64 = (value: string) => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value));
  return out;
};

/** Change the pool terms and recompute every value that is derived from them. */
function rebound(proof: EcvrfProof, change: Partial<EcvrfProof['admission']>): EcvrfProof {
  const draw = { ...proof.admission, ...change };
  const key = (value: string) => new PublicKey(value).toBytes();
  const masks = draw.masks.map((mask) =>
    Buffer.concat([le64(String(BigInt(mask) & 0xffff_ffff_ffff_ffffn)), le64(String(BigInt(mask) >> 64n))]),
  );
  const weights = Buffer.alloc(16);
  draw.weights.forEach((weight, i) => weights.writeUInt32LE(weight, i * 4));
  const snapshot = digest(
    'luster/gacha/ecvrf/snapshot/1',
    [Number(draw.kind === 'weighted')],
    hex(draw.root),
    le64(draw.oddsVersion),
    ...masks,
    weights,
  );
  const binding = digest(
    'luster/gacha/ecvrf/quote/1',
    gachaProgram.toBytes(),
    hex(draw.deployment),
    key(draw.pool),
    key(draw.ticket),
    key(draw.buyer),
    hex(draw.nonce),
    hex(draw.publicKey),
    snapshot,
    key(draw.proceeds),
    le64(draw.timeout),
    key(draw.poolMint),
    le64(draw.poolPrice),
  );
  const quoteDigest = hex(draw.quoteDigest);
  const seed = digest('luster/gacha/ecvrf/admission/2', binding, quoteDigest, le64(draw.acceptedSlot));
  const derived = { snapshot, quoteBinding: binding, seed };
  return {
    ...proof,
    admission: {
      ...draw,
      ...(Object.fromEntries(
        Object.entries(derived).map(([field, value]) => [field, value.toString('hex')]),
      ) as Record<keyof typeof derived, string>),
    },
  };
}

test.each(['won', 'refunded'] as const)(
  'a %s proof with changed pool terms is a mismatch even if every derived value fits them',
  async (state) => {
    const { connection } = await scenario(state);
    const proof = await readEcvrfProof(connection, read);
    // The recomputation itself changes nothing.
    assert.deepEqual(rebound(proof, {}), proof);
    const { masks } = proof.admission;
    for (const change of [
      { proceeds: otherTicket.toBase58() },
      { deployment: '11'.repeat(32) },
      { publicKey: '11'.repeat(32) },
      { root: '11'.repeat(32) },
      { masks: [String(BigInt(masks[0]) ^ 2n), ...masks.slice(1)] },
    ])
      assert.deepEqual(
        await verifyEcvrfProof(connection, rebound(proof, change), read),
        { status: 'mismatch' },
        Object.keys(change)[0],
      );
  },
);

/** Copy an instruction with one account or its data changed. */
function changed(ix: TransactionInstruction, at: number, pubkey: PublicKey, data = ix.data) {
  const keys = ix.keys.map((meta, i) => (i === at ? { ...meta, pubkey } : meta));
  return new TransactionInstruction({ programId: ix.programId, keys, data });
}

test('a won ticket cannot be shown as refunded', async () => {
  const proof = await readEcvrfProof((await scenario('refunded')).connection, read);
  assert.equal(proof.outcome.status, 'refunded');
  const { connection, instructions, replies, transactions } = await scenario('won');
  const { refund } = instructions;
  const elsewhere = changed(refund, -1, ticket);
  elsewhere.programId = payer;
  const wrongBoth = changed(changed(refund, 0, otherTicket), 1, otherTicket);
  for (const [name, reply, status] of [
    ['a refund that exists', tx(refundSignature, deadlineSlot, [refund]), 'verified'],
    ['no transaction', null, 'unavailable'],
    ['another ticket', tx(refundSignature, deadlineSlot, [changed(refund, 0, otherTicket)]), 'mismatch'],
    ['another record', tx(refundSignature, deadlineSlot, [changed(refund, 1, otherTicket)]), 'mismatch'],
    ['another ticket and record', tx(refundSignature, deadlineSlot, [wrongBoth]), 'mismatch'],
    ['a failed refund', tx(refundSignature, deadlineSlot, [refund], false, true), 'mismatch'],
    ['before the deadline', tx(refundSignature, deadlineSlot - 1, [refund]), 'mismatch'],
    ['in the purchase slot', tx(refundSignature, purchaseSlot, [refund]), 'mismatch'],
    ['another program', tx(refundSignature, deadlineSlot, [elsewhere]), 'mismatch'],
  ] as const) {
    replies.set(refundSignature, reply);
    const slot = reply?.slot ?? deadlineSlot;
    const shown = { ...proof, outcome: { ...proof.outcome, slot } } as EcvrfProof;
    assert.deepEqual(await verifyEcvrfProof(connection, shown, read), { status }, name);
  }
  for (const signature of [settlementSignature, purchaseSignature]) {
    const { slot } = transactions.get(signature)!;
    const shown = { ...proof, outcome: { status: 'refunded' as const, signature, slot, settlement: null } };
    assert.deepEqual(await verifyEcvrfProof(connection, shown, read), { status: 'mismatch' });
  }
});

test('a settlement must name the ticket, record, buyer and prize of the purchase', async () => {
  const proof = await readEcvrfProof((await scenario('won')).connection, read);
  assert(proof.outcome.settlement);
  const { connection, instructions, replies } = await scenario('refunded');
  const { settle } = instructions;
  const settled = (...list: TransactionInstruction[]) => tx(settlementSignature, settleSlot, list);
  for (const [name, reply, status] of [
    ['a settlement that exists', settled(settle), 'verified'],
    ['no transaction', null, 'unavailable'],
    ['no metadata', { ...settled(settle), meta: null }, 'unavailable'],
    ['not finalized', { ...settled(settle), slot: accountSlot + 1 }, 'unavailable'],
    ['a failed settlement', tx(settlementSignature, settleSlot, [settle], false, true), 'mismatch'],
    ['another ticket', settled(changed(settle, 1, otherTicket)), 'mismatch'],
    ['another record', settled(changed(settle, 2, otherTicket)), 'mismatch'],
    ['another buyer', settled(changed(settle, 3, otherTicket)), 'mismatch'],
  ] as const) {
    replies.set(settlementSignature, reply);
    assert.deepEqual(await verifyEcvrfProof(connection, proof, read), { status }, name);
  }
  // The proof repeats the asset of the transaction with a matching commitment. Only the drawn prize rejects it.
  replies.set(settlementSignature, settled(changed(settle, 8, otherTicket)));
  const commitment = digest(
    'luster/gacha/ecvrf/commit/2',
    gachaProgram.toBytes(),
    hex(fixed.deployment),
    poolAddress.toBytes(),
    ticket.toBytes(),
    hex(fixed.publicKey),
    hex(fixed.input),
    hex(fixed.snapshot),
    hex(fixed.proof),
    hex(fixed.output),
    [fixed.tier],
    [fixed.position],
    otherTicket.toBytes(),
  ).toString('hex');
  const settlement = { ...proof.outcome.settlement, asset: otherTicket.toBase58(), commitment };
  const shown = { ...proof, outcome: { ...proof.outcome, settlement } };
  assert.deepEqual(await verifyEcvrfProof(connection, shown, read), { status: 'mismatch' });
});

test('an outcome in the purchase slot is not an outcome of that purchase', async () => {
  const { connection, instructions, replies } = await scenario('won');
  replies.set(settlementSignature, tx(settlementSignature, purchaseSlot, [instructions.settle]));
  await assert.rejects(
    readEcvrfProof(connection, { ...read, settlementSignature }),
    hasCode('transactionMismatch'),
  );
});

test('a purchase must name its record and the length of its quote', async () => {
  const { connection, instructions, replies } = await scenario('won');
  const { verifier, request } = instructions;
  const proof = await readEcvrfProof(connection, read);
  const shorter = Buffer.from(request.data);
  shorter.writeUInt32LE(167, 56);
  for (const [name, purchase, status] of [
    ['the purchase', request, 'verified'],
    ['another record', changed(request, 2, otherTicket), 'mismatch'],
    ['another quote length', changed(request, -1, ticket, shorter), 'mismatch'],
  ] as const) {
    replies.set(purchaseSignature, tx(purchaseSignature, purchaseSlot, [verifier, purchase]));
    assert.deepEqual(await verifyEcvrfProof(connection, proof, read), { status }, name);
  }
});

test('a weighted settlement must deliver the drawn prize', async () => {
  const draw = fixtures[1];
  const [pool, receipt] = [draw.pool, draw.ticket].map((value) => new PublicKey(value));
  const drawRecord = ecvrfRecordAddress(receipt);
  const verifier = Ed25519Program.createInstructionWithPrivateKey({
    privateKey: signer.secretKey,
    message: hex(draw.quote),
  });
  const at = verifier.data.readUInt16LE(2);
  const signature = verifier.data.subarray(at, at + 64);
  const [, request] = await requestEcvrfInstructions(
    program.provider.connection,
    pool,
    buyer,
    hex(draw.nonce),
    { quote: hex(draw.quote), quoteSigner: signer.publicKey, signature },
  );
  const slot = Number(draw.acceptedSlot) + 1;
  const prize = machinePrize(pool, draw.tier, draw.position);
  const settleWith = (delivered: PublicKey) =>
    tx(settlementSignature, slot, [
      instruction(
        coder.instruction.encode('settleEcvrf', { proof: Array.from(hex(draw.proof)) }),
        payer,
        receipt,
        drawRecord,
        buyer,
        gachaProgram,
        pool,
        delivered,
        payer,
        new PublicKey(draw.asset),
      ),
    ]);
  const purchase = tx(purchaseSignature, Number(draw.acceptedSlot), [verifier, request]);
  let settlementReply = settleWith(prize);
  const { connection } = rpc(({ method, params }) => {
    if (method === 'getSlot') return slot + 1;
    assert.equal(method, transactionRead);
    return params[0] === purchaseSignature ? purchase : settlementReply;
  });
  const proof: EcvrfProof = {
    format: 'ecvrf-proof-1',
    admission: {
      kind: 'weighted',
      program: draw.program,
      pool: draw.pool,
      ticket: draw.ticket,
      buyer: draw.buyer,
      nonce: draw.nonce,
      proceeds: draw.proceeds,
      oddsVersion: draw.oddsVersion,
      masks: draw.masks,
      weights: draw.weights,
      deployment: draw.deployment,
      publicKey: draw.publicKey,
      root: draw.root,
      timeout: draw.timeout,
      poolMint: draw.poolMint,
      poolPrice: draw.poolPrice,
      snapshot: draw.snapshot,
      quoteBinding: draw.quoteBinding,
      quoteDigest: draw.quoteDigest,
      seed: draw.seed,
      acceptedSlot: draw.acceptedSlot,
      deadlineSlot: String(Number(draw.acceptedSlot) + Number(draw.timeout)),
      quote: draw.quote,
      quoteSigner: signer.publicKey.toBase58(),
      quoteSignature: signature.toString('hex'),
      currency: draw.currency,
      amount: draw.amount,
      signature: purchaseSignature,
    },
    candidates: null,
    outcome: {
      status: 'settled',
      signature: settlementSignature,
      slot,
      settlement: {
        proof: draw.proof,
        output: draw.output,
        commitment: draw.commitment,
        slotHash: draw.slotHash,
        prize: draw.prize,
        asset: draw.asset,
        tier: draw.tier,
        position: draw.position,
        record: drawRecord.toBase58(),
        slot,
        signature: settlementSignature,
      },
    },
  };
  const expected = { ticket: receipt, purchaseSignature };
  assert.deepEqual(await verifyEcvrfProof(connection, proof, expected), { status: 'verified' });
  settlementReply = settleWith(otherTicket);
  assert.deepEqual(await verifyEcvrfProof(connection, proof, expected), { status: 'mismatch' });
});

test('a changed purchase is a mismatch even when the outcome history is incomplete', async () => {
  for (const [state, signature] of [
    ['won', settlementSignature],
    ['refunded', refundSignature],
  ] as const) {
    const { connection, replies, transactions } = await scenario(state);
    const proof = await readEcvrfProof(connection, read);
    const amount = String(BigInt(proof.admission.amount) + 1n);
    const candidates = proof.candidates!.slice(1);
    for (const reply of [null, { ...transactions.get(signature)!, meta: null }]) {
      replies.set(signature, reply);
      assert.deepEqual(await verifyEcvrfProof(connection, proof, read), { status: 'unavailable' });
      for (const shown of [
        { ...proof, admission: { ...proof.admission, amount } },
        { ...proof, candidates },
      ])
        assert.deepEqual(await verifyEcvrfProof(connection, shown, read), { status: 'mismatch' });
    }
  }
});

test('a close signature is not accepted while the accounts are open', async () => {
  for (const claimed of [false, true]) {
    const { connection } = await scenario('won', { claimed });
    await readEcvrfDraw(connection, read);
    for (const signature of [closeSignature, settlementSignature, wrongSignature])
      await assert.rejects(
        readEcvrfDraw(connection, { ...read, closeSignature: signature }),
        hasCode('transactionNotFound'),
      );
  }
});

test('after a close, a purchase or outcome that is not found is missing history', async () => {
  for (const [state, outcome] of [
    ['won', settlementSignature],
    ['refunded', refundSignature],
  ] as const) {
    for (const missing of [purchaseSignature, outcome]) {
      const { connection, history, transactions } = await scenario(state, { claimed: true, closed: true });
      const saved = state === 'won' ? { settlementSignature } : { refundSignature };
      await restoreEcvrfProof(connection, { ticket });
      // The RPC knows neither the transaction nor its entry in the history of the ticket.
      transactions.delete(missing);
      history.splice(
        history.findIndex(({ signature }) => signature === missing),
        1,
      );
      for (const options of [{ ticket }, { ...read, ...saved, closeSignature }]) {
        await assert.rejects(restoreEcvrfProof(connection, options), hasCode('historyUnavailable'));
        await assert.rejects(readEcvrfDraw(connection, options), hasCode('historyUnavailable'));
      }
    }
  }
});

test('without accounts or a close, a supplied signature needs evidence of a finalized purchase', async () => {
  const { connection, calls, transactions, replies, history } = await scenario('pending', {
    missing: true,
    cpi: true,
  });
  history.length = 0;
  const original = transactions.get(purchaseSignature)!;
  const unrelated = transactions.get(unrelatedSignature)!;
  for (const [reply, code] of [
    [original, 'historyUnavailable'],
    [{ ...original, meta: null }, 'historyUnavailable'],
    [{ ...original, meta: { ...original.meta, innerInstructions: null } }, 'historyUnavailable'],
    [{ ...original, slot: accountSlot + 1 }, 'ticketNotFound'],
    [{ ...original, meta: { ...original.meta, err: 'AccountNotFound' } }, 'ticketNotFound'],
    [
      { ...unrelated, transaction: { ...unrelated.transaction, signatures: [purchaseSignature] } },
      'ticketNotFound',
    ],
    [null, 'ticketNotFound'],
  ] as const) {
    replies.set(purchaseSignature, reply);
    calls.length = 0;
    await assert.rejects(readEcvrfDraw(connection, read), hasCode(code));
    assert.equal(
      calls.filter(({ method, params }) => method === transactionRead && params[0] === purchaseSignature)
        .length,
      1,
    );
  }
});

test('closure restoration scans past a full page of unrelated transactions', async () => {
  const after = await scenario('refunded', { closed: true, claimed: true });
  const unrelated = SystemProgram.transfer({ fromPubkey: payer, toPubkey: ticket, lamports: 1 });
  const entries = Array.from({ length: 1_001 }, (_, i) => {
    const raw = Buffer.alloc(64);
    raw.writeUInt32LE(i + 10, 0);
    const signature = bs58.encode(raw);
    after.transactions.set(signature, tx(signature, accountSlot, [unrelated]));
    return { signature, slot: accountSlot, err: null, memo: null };
  });
  after.history.unshift(...entries);
  const proof = await restoreEcvrfProof(after.connection, { ticket });
  assert.equal(proof.outcome.status, 'refunded');
  assert.equal(proof.outcome.signature, refundSignature);
  assert.equal(after.calls.filter(({ method }) => method === historyRead).length, 2);
});

test('a pending fixed purchase uses one finalized account snapshot and its supplied transaction', async () => {
  const { calls, connection, quoteSignature } = await scenario('pending');
  const { finalized, data } = await readEcvrfDraw(connection, read);
  assert.deepEqual(finalized, { slot: accountSlot });
  assert.equal(data.status, 'pending');
  assert.equal(data.updatedSlot, purchaseSlot);
  assert.equal(data.signature, purchaseSignature);
  assert.equal(data.ecvrf.admission.quote, fixed.quote);
  assert.equal(data.ecvrf.admission.quoteSigner, signer.publicKey.toBase58());
  assert.equal(data.ecvrf.admission.quoteSignature, quoteSignature.toString('hex'));
  assert.equal(data.ecvrf.admission.quoteBinding, fixed.quoteBinding);
  assert.equal(data.replayRule, 'ecvrf-2');
  assert.equal(data.seed, fixed.seed);
  assert.equal(data.ecvrf.admission.seed, fixed.seed);
  assert.equal(data.ecvrf.settlement, null);
  data satisfies Omit<Draw, 'sequence'>;
  assert(!Object.hasOwn(data, 'sequence'));
  assert.deepEqual(
    data.ecvrf.candidates.map(({ position }) => position),
    [1, 14, 48, 100],
  );
  for (const { asset, prize, tier } of data.ecvrf.candidates) {
    assert.equal(asset, prize);
    assert.equal(tier, 0);
  }
  assert.deepEqual(methods(calls), [accountRead, transactionRead]);
});

test('repeated reads derive each prize address once and return independent candidates', async () => {
  const { connection } = await scenario('pending', { mask: String((1n << 100n) - 1n) });
  const derive = spyOn(PublicKey, 'findProgramAddressSync');
  const derivedPrizes = () =>
    derive.mock.calls.filter(([seeds]) => Buffer.from(seeds[0]).toString() === 'coin').length;
  try {
    const first = await readEcvrfDraw(connection, read);
    assert(derivedPrizes() > 0);
    const expected = structuredClone(first.data.ecvrf.candidates);
    assert.deepEqual(
      expected.map(({ asset }) => asset),
      Array.from({ length: 100 }, (_, i) => assetAddress(i + 1).toBase58()),
    );
    first.data.ecvrf.candidates[0].asset = 'changed';
    first.data.ecvrf.candidates.pop();
    derive.mockClear();
    const second = await readEcvrfDraw(connection, read);
    assert.equal(derivedPrizes(), 0);
    assert.deepEqual(second.data.ecvrf.candidates, expected);
  } finally {
    derive.mockRestore();
  }
});

test('a worker can find a CPI purchase without the admission signature', async () => {
  const { calls, connection } = await scenario('pending', { cpi: true });
  const { data } = await readEcvrfDraw(connection, { ticket });
  assert.equal(data.signature, purchaseSignature);
  assert.deepEqual(methods(calls), [accountRead, historyRead, transactionRead]);
});

test('settlement ignores failed, unrelated, and other-ticket transactions in the same slot', async () => {
  const { calls, connection } = await scenario('won', { cpi: true });
  const { data } = await readEcvrfDraw(connection, read);
  assert.equal(data.status, 'settled');
  assert.equal(data.updatedSlot, settleSlot);
  assert.equal(data.signature, settlementSignature);
  assert(data.ecvrf.settlement);
  assert.match(data.ecvrf.settlement.slotHash, /^[0-9a-f]{64}$/);
  assert.deepEqual(data.ecvrf.settlement, {
    asset: fixed.asset,
    prize: fixed.prize,
    tier: 0,
    position: fixed.position,
    record: record.toBase58(),
    signature: settlementSignature,
    slot: settleSlot,
    proof: fixed.proof,
    output: fixed.output,
    commitment: fixed.commitment,
    slotHash: fixed.slotHash,
  });
  assert.deepEqual(
    methods(calls).sort(),
    [accountRead, historyRead, ...Array(4).fill(transactionRead)].sort(),
  );
  assert(!calls.some(({ params }) => params[0] === failedSignature));
});

test.each([
  ['won', settlementSignature, settleSlot, { settlementSignature }],
  ['refunded', refundSignature, deadlineSlot, { refundSignature }],
] as const)(
  'claim preserves the %s outcome slot and uses one history search for missing signatures',
  async (state, signature, slot, saved) => {
    for (const known of [false, true]) {
      const { calls, connection, payment } = await scenario(state, { claimed: true, cpi: true });
      const { data } = await readEcvrfDraw(connection, {
        ...read,
        ...(known && { ...saved, claimSignature }),
      });
      assert.equal(data.status, state === 'won' ? 'settled' : 'refunded');
      assert.equal(data.updatedSlot, slot);
      assert.equal(data.signature, signature);
      assert.deepEqual(data.claim, {
        recipient: state === 'won' ? fixed.proceeds : fixed.buyer,
        payment,
        refunded: state === 'refunded',
        signature: claimSignature,
        slot: claimSlot,
      });
      assert.equal(calls.filter(({ method }) => method === historyRead).length, known ? 0 : 1);
      if (known)
        assert.deepEqual(methods(calls).sort(), [accountRead, ...Array(3).fill(transactionRead)].sort());
    }
  },
);

test('refund without a claim has its own slot and a null delivery', async () => {
  const { calls, connection } = await scenario('refunded');
  const { data } = await readEcvrfDraw(connection, read);
  assert.equal(data.status, 'refunded');
  assert.equal(data.signature, refundSignature);
  assert.equal(data.updatedSlot, deadlineSlot);
  assert.equal(data.ecvrf.settlement, null);
  assert.equal(data.claim, undefined);
  assert.deepEqual(
    methods(calls).sort(),
    [accountRead, historyRead, transactionRead, transactionRead].sort(),
  );
});

test('bad saved signatures fail without searching history', async () => {
  const { calls, connection } = await scenario('won', { claimed: true });
  for (const signatures of [
    { purchaseSignature: settlementSignature },
    { settlementSignature: wrongSignature },
    { settlementSignature: failedSignature },
    { claimSignature: refundSignature, settlementSignature },
  ]) {
    await assert.rejects(
      readEcvrfDraw(connection, { ...read, ...signatures }),
      hasCode('transactionMismatch'),
    );
  }
  assert(!methods(calls).includes(historyRead));
});

test('the same instruction sent to another program is not the refund', async () => {
  const { connection, history, transactions } = await scenario('refunded');
  const refund = instruction(coder.instruction.encode('refundEcvrf', {}), ticket, record, poolAddress);
  refund.programId = PublicKey.unique();
  transactions.set(unrelatedSignature, tx(unrelatedSignature, claimSlot, [refund]));
  history.unshift({ signature: unrelatedSignature, slot: claimSlot, err: null, memo: null });
  const { data } = await readEcvrfDraw(connection, read);
  assert.equal(data.signature, refundSignature);
  await assert.rejects(
    readEcvrfDraw(connection, { ...read, refundSignature: unrelatedSignature }),
    hasCode('transactionMismatch'),
  );
});

test.each([
  ['purchase', 'pending', purchaseSignature, purchaseSlot + 1, {}],
  ['settlement', 'won', settlementSignature, settleSlot + 1, { settlementSignature }],
  ['refund', 'refunded', refundSignature, deadlineSlot - 1, { refundSignature }],
] as const)(
  'a saved %s signature from another slot is a mismatch',
  async (_, state, signature, slot, saved) => {
    const { connection, transactions } = await scenario(state);
    const options = { ...read, ...saved };
    await readEcvrfDraw(connection, options);
    const original = transactions.get(signature);
    assert(original);
    transactions.set(signature, { ...original, slot });
    await assert.rejects(readEcvrfDraw(connection, options), hasCode('transactionMismatch'));
  },
);

for (const version of ['legacy', 0, 1] as const)
  test(`a draw in version ${version} transactions gives the same results`, async () => {
    async function results(version: Version, cpi: boolean) {
      const found = [];
      const requests: string[] = [];
      for (const state of ['pending', 'won', 'refunded'] as const) {
        const claimed = state !== 'pending';
        const open = await scenario(state, { claimed, cpi, version });
        found.push(
          await readEcvrfDraw(open.connection, { ticket }),
          await readEcvrfDraw(open.connection, read),
        );
        requests.push(...methods(open.calls));
        if (state === 'pending') continue;
        const closed = await scenario(state, { claimed, cpi, version, closed: true });
        const proof = await readEcvrfProof(open.connection, { ticket });
        found.push(
          proof,
          await restoreEcvrfProof(closed.connection, { ticket }),
          await readEcvrfDraw(closed.connection, { ticket }),
          await verifyEcvrfProof(closed.connection, proof, read),
        );
        const { settlement } = proof.outcome;
        if (settlement)
          for (const { connection } of [open, closed])
            found.push(await verifyEcvrfFinalizedAward(connection, proof.admission, settlement));
        requests.push(...methods(open.calls), ...methods(closed.calls));
      }
      return { found, requests };
    }
    for (const cpi of [false, true]) assert.deepEqual(await results(version, cpi), await results(0, cpi));
  });

test('a version 1 transaction of Devnet is read with its accounts, instructions, inner instructions and logs', async () => {
  const { slot, meta, transaction } = devnet.json;
  const [signature] = transaction.signatures;
  const { connection, calls } = rpc(({ params }) => {
    const { maxSupportedTransactionVersion: max } = params[1] as { maxSupportedTransactionVersion: number };
    return max < 1 ? new RpcFailure(devnet.refusal.code, devnet.refusal.message) : devnet.json;
  });
  const found = await readTransaction(connection, signature);
  assert(found?.meta);
  assert.deepEqual([found.version, found.slot, found.transaction.signatures], [1, slot, [signature]]);
  assert.deepEqual([found.meta.err, found.meta.logMessages], [null, meta.logMessages]);
  assert.deepEqual<unknown>(found.meta.innerInstructions, meta.innerInstructions);
  const { message } = found.transaction;
  const keys = message.getAccountKeys({ accountKeysFromLookups: found.meta.loadedAddresses });
  assert.deepEqual(keys.keySegments().flat().map(String), transaction.message.accountKeys);
  assert.deepEqual(
    message.compiledInstructions.map(({ programIdIndex, accountKeyIndexes, data }) => ({
      programIdIndex,
      accounts: accountKeyIndexes,
      data: bs58.encode(data),
      stackHeight: 1,
    })),
    transaction.message.instructions,
  );
  assert.deepEqual(calls.length, 1);
});

test('missing, failed and newer transactions are distinguishable', async () => {
  const answers = new Map<string, unknown>([
    ['missing', null],
    ['failed', new RpcFailure(-32011, 'Transaction history is not available from this node')],
    ['limited', new Response('Too Many Requests', { status: 429 })],
    ['malformed', { ...devnet.json, transaction: { signatures: [] } }],
    // An RPC that ignores the limit.
    ['unlimited', { ...devnet.json, version: 2 }],
    ['newer', new RpcFailure(-32015, 'Transaction version (2) is not supported by the requesting client')],
  ]);
  const { connection } = rpc(({ params }) => answers.get(String(params[0])));
  assert.equal(await readTransaction(connection, 'missing'), null);
  for (const signature of ['failed', 'limited', 'malformed', 'unlimited'])
    await assert.rejects(readTransaction(connection, signature), (error) => !isNewerTransaction(error));
  await assert.rejects(readTransaction(connection, 'newer'), isNewerTransaction);
});

test('a changed version 1 transaction is not accepted', async () => {
  const { connection, transactions } = await scenario('won', { version: 1 });
  const { admission, outcome } = await readEcvrfProof(connection, read);
  assert(outcome.settlement);
  const award = () => verifyEcvrfFinalizedAward(connection, admission, outcome.settlement!);
  await award();
  for (const signature of [purchaseSignature, settlementSignature]) {
    const original = transactions.get(signature)!;
    const { message } = original.transaction;
    const swapped = message.accountKeys.map((key) =>
      key === ticket.toBase58() ? otherTicket.toBase58() : key,
    );
    const failed = { InstructionError: [0, { Custom: 7005 }] } as never;
    for (const [change, codes] of [
      [{ slot: original.slot + 1 }, ['transactionMismatch']],
      [{ meta: { ...original.meta, err: failed } }, ['transactionMismatch']],
      [
        { transaction: { ...original.transaction, message: { ...message, instructions: [] } } },
        ['transactionMismatch'],
      ],
      [
        { transaction: { ...original.transaction, message: { ...message, accountKeys: swapped } } },
        ['transactionMismatch'],
      ],
    ] as const) {
      transactions.set(signature, { ...original, ...change } as typeof original);
      await assert.rejects(award());
      await assert.rejects(
        readEcvrfDraw(connection, { ...read, settlementSignature }),
        (error) => error instanceof EcvrfReadError && (codes as readonly string[]).includes(error.code),
      );
    }
    transactions.delete(signature);
    await assert.rejects(award());
    await assert.rejects(readEcvrfDraw(connection, read), hasCode('transactionNotFound'));
    transactions.set(signature, original);
  }
  await award();
});

test.each([false, true])(
  'inner instructions, loaded addresses, another transaction or another signature are not accepted in version 1 (closed: %s)',
  async (closed) => {
    const options = { claimed: true, cpi: true, version: 1, closed } as const;
    const { connection, transactions, replies } = await scenario('won', options);
    const known = { ...read, settlementSignature };
    const { admission, outcome } = await readEcvrfProof((await scenario('won')).connection, read);
    const reads = [
      () => readEcvrfDraw(connection, known),
      () => verifyEcvrfFinalizedAward(connection, admission, outcome.settlement!),
      ...(closed ? [() => restoreEcvrfProof(connection, { ...known, closeSignature })] : []),
    ];
    for (const accepted of reads) await accepted();

    for (const signature of [purchaseSignature, settlementSignature]) {
      const answer = (source = transactions.get(signature)!) => {
        const found = inVersion(1, source, 1);
        assert(!(found instanceof RpcFailure));
        return structuredClone(found);
      };
      const { message } = answer().transaction;
      const ticketAt = message.accountKeys.indexOf(ticket.toBase58());
      const withInner = (change: (ix: { accounts: number[]; data: string }) => void) => {
        const found = answer();
        for (const { instructions } of found.meta.innerInstructions) instructions.forEach(change);
        return found;
      };
      const loaded = answer();
      // The ticket is no account of the message. Only the loaded addresses name it, which version 1 cannot have.
      loaded.transaction.message.accountKeys[ticketAt] = otherTicket.toBase58();
      Object.assign(loaded.meta, { loadedAddresses: { writable: [ticket.toBase58()], readonly: [] } });
      for (const { instructions } of loaded.meta.innerInstructions)
        for (const ix of instructions)
          ix.accounts = ix.accounts.map((index) => (index === ticketAt ? message.accountKeys.length : index));
      const other = answer(transactions.get(wrongSignature));
      const renamed = answer();
      renamed.transaction.signatures = [wrongSignature];

      for (const [name, changed] of Object.entries({
        'without inner instructions': { ...answer(), meta: { ...answer().meta, innerInstructions: [] } },
        'without a trace': { ...answer(), meta: { ...answer().meta, innerInstructions: null } },
        'other inner accounts': withInner((ix) => void (ix.accounts = ix.accounts.toReversed())),
        'other inner data': withInner(
          (ix) => void (ix.data = bs58.encode(bs58.decode(ix.data).fill(1, 0, 8))),
        ),
        'loaded addresses': loaded,
        'another transaction': { ...other, slot: answer().slot },
        // Only the reads of a closed ticket compare the signature. An open one has its accounts.
        ...(closed && { 'another signature': renamed }),
      })) {
        replies.set(signature, changed);
        for (const refused of reads)
          await assert.rejects(refused(), (error) => error instanceof Error, `${name} of ${signature}`);
      }
      replies.delete(signature);
      for (const accepted of reads) await accepted();
    }
  },
);

test('a transaction that the client cannot parse does not hide the settlement', async () => {
  const { connection, replies } = await scenario('won');
  replies.set(
    unrelatedSignature,
    new RpcFailure(-32015, 'Transaction version (2) is not supported by the requesting client'),
  );
  const unresolved = tx(wrongSignature, settleSlot, []);
  const lookup = { accountKey: otherTicket.toBase58(), writableIndexes: [0], readonlyIndexes: [] };
  const message = { ...unresolved.transaction.message, addressTableLookups: [lookup] };
  replies.set(wrongSignature, { ...unresolved, transaction: { ...unresolved.transaction, message } });
  const { data } = await readEcvrfDraw(connection, read);
  assert.equal(data.signature, settlementSignature);
  for (const unreadable of [unrelatedSignature, wrongSignature])
    await assert.rejects(
      readEcvrfDraw(connection, { ...read, settlementSignature: unreadable }),
      hasCode('historyUnavailable'),
    );
});

test('history search continues past a full page of failed transactions', async () => {
  const { calls, connection, history } = await scenario('won');
  history.unshift(
    ...Array.from({ length: 1000 }, (_, i) => {
      const id = Buffer.alloc(64, 9);
      id.writeUInt32LE(i);
      return {
        signature: bs58.encode(id),
        slot: claimSlot,
        err: { InstructionError: [0, { Custom: 1 }] },
        memo: null,
      };
    }),
  );
  const { data } = await readEcvrfDraw(connection, read);
  assert.equal(data.signature, settlementSignature);
  assert.equal(methods(calls).filter((method) => method === historyRead).length, 2);
});

test('an SPL claim must name the ticket mint', async () => {
  const mint = PublicKey.unique();
  const spl = await scenario('refunded', { claimed: true, mint });
  const { data } = await readEcvrfDraw(spl.connection, { ...read, refundSignature, claimSignature });
  assert.deepEqual(data.claim?.payment, spl.payment);
  const native = await scenario('refunded', { claimed: true });
  native.transactions.set(claimSignature, spl.transactions.get(claimSignature)!);
  await assert.rejects(
    readEcvrfDraw(native.connection, { ...read, refundSignature, claimSignature }),
    hasCode('transactionMismatch'),
  );
});

test('an outcome signature ahead of the finalized accounts is not reported as pending or as a mismatch', async () => {
  const pending = await scenario('pending');
  for (const saved of [{ settlementSignature }, { refundSignature }, { claimSignature }])
    await assert.rejects(
      readEcvrfDraw(pending.connection, { ...read, ...saved }),
      hasCode('transactionNotFound'),
    );
  const won = await scenario('won');
  await assert.rejects(
    readEcvrfDraw(won.connection, { ...read, settlementSignature, claimSignature }),
    hasCode('transactionNotFound'),
  );
  await assert.rejects(
    readEcvrfDraw(won.connection, { ...read, refundSignature }),
    hasCode('transactionMismatch'),
  );
});

test('a pending ticket is not reported as pending when its purchase cannot be read', async () => {
  const { connection, replies, transactions } = await scenario('pending');
  replies.set(purchaseSignature, new Response('Too Many Requests', { status: 429 }));
  await assert.rejects(readEcvrfDraw(connection, read), hasCode('rateLimited'));
  replies.set(purchaseSignature, new RpcFailure(429, 'Rate limited'));
  await assert.rejects(readEcvrfDraw(connection, read), hasCode('rateLimited'));
  replies.set(purchaseSignature, new RpcFailure(-32005, 'Node is unhealthy'));
  await assert.rejects(readEcvrfDraw(connection, read), hasCode('rpcError'));
  replies.clear();
  transactions.delete(purchaseSignature);
  await assert.rejects(readEcvrfDraw(connection, read), hasCode('transactionNotFound'));
  await assert.rejects(readEcvrfDraw(connection, { ticket }), hasCode('transactionNotFound'));
});

test('missing accounts, unsupported tickets, missing transactions and rate limits are distinguishable', async () => {
  const missing = await scenario('pending', { missing: true });
  await assert.rejects(readEcvrfDraw(missing.connection, read), hasCode('historyUnavailable'));
  const weighted = await scenario('pending', { weighted: true });
  await assert.rejects(readEcvrfDraw(weighted.connection, read), hasCode('unsupportedTicket'));
  const recordless = await scenario('pending', { recordless: true });
  await assert.rejects(readEcvrfDraw(recordless.connection, read), hasCode('unsupportedTicket'));
  const { connection, transactions } = await scenario('won');
  transactions.delete(settlementSignature);
  await assert.rejects(
    readEcvrfDraw(connection, { ...read, settlementSignature }),
    hasCode('transactionNotFound'),
  );
  await assert.rejects(readEcvrfDraw(connection, read), hasCode('transactionNotFound'));
  const limited = rpc(() => new Response('Too Many Requests', { status: 429 }));
  await assert.rejects(readEcvrfDraw(limited.connection, read), hasCode('rateLimited'));
});

test('fixed admission reads Pool and config together and uses indexer reason priority', async () => {
  const config = await account('ecvrfConfig', {
    deployment: Array(32).fill(1),
    publicKey: Array(32).fill(2),
  });
  for (const [configAccount, seeded, available, pending, reason] of [
    [null, 0, 0, true, 'unconfigured'],
    [fundedAddress, 0, 0, true, 'unconfigured'],
    [config, 99, 0, true, 'unsealed'],
    [config, 100, 0, true, 'soldOut'],
    [config, 100, 1, true, 'pending'],
    [config, 100, 1, false, null],
  ] as const) {
    const pool = await account('pool', {
      admin: payer,
      seeded,
      settled: 0,
      root: Array(32).fill(0),
      queue: pending ? [ticket] : [],
      available: new BN(available),
    });
    const { calls, connection } = rpc(({ method, params }) => {
      assert.equal(method, accountRead);
      assert.deepEqual(params, [
        [poolAddress.toBase58(), ecvrfConfigAddress(poolAddress).toBase58()],
        { commitment: 'finalized', encoding: 'base64' },
      ]);
      return { context: { slot: accountSlot }, value: [pool, configAccount] };
    });
    assert.deepEqual(await readFixedEcvrfAdmission(connection), { open: reason === null, reason });
    assert.deepEqual(methods(calls), [accountRead]);
  }
  await assert.rejects(readFixedEcvrfAdmission(rpc(() => new Response(null, { status: 503 })).connection));
});

test('preflight and landed failures use the same IDL codes and explicit program attribution', () => {
  for (const [program, code, reason] of [
    [gachaIdl.address, 7005, 'pending'],
    [gachaIdl.address, 7003, 'soldOut'],
    [gachaIdl.address, 7002, 'unsealed'],
    [paymentsIdl.address, 6009, 'staleQuote'],
    [paymentsIdl.address, 6012, 'expiredQuote'],
    [paymentsIdl.address, 7005, 'other'],
    [gachaIdl.address, 6009, 'staleQuote'],
    [gachaIdl.address, 6012, 'expiredQuote'],
    [gachaIdl.address, 7017, 'other'],
    [PublicKey.default.toBase58(), 7005, 'other'],
  ] as const) {
    const errorHex = code.toString(16);
    const logs = [
      `Program ${gachaIdl.address} invoke [1]`,
      ...(program === gachaIdl.address ? [] : [`Program ${program} invoke [2]`]),
      `Program ${program} failed: custom program error: 0x${errorHex}`,
      ...(program === gachaIdl.address
        ? []
        : [`Program ${gachaIdl.address} failed: custom program error: 0x${errorHex}`]),
    ];
    const err = { InstructionError: [1, { Custom: code }] };
    assert.equal(
      classifyEcvrfPurchaseError(
        new SendTransactionError({
          action: 'simulate',
          signature: '',
          transactionMessage: 'Transaction simulation failed',
          logs,
        }),
      ),
      reason,
    );
    assert.equal(classifyEcvrfPurchaseError({ meta: { err, logMessages: logs } }), reason);
    assert.equal(classifyEcvrfPurchaseError({ err, logs }), reason);
    assert.equal(classifyEcvrfPurchaseError({ err: null, logs }), 'other');
    assert.equal(classifyEcvrfPurchaseError(err), 'other');
  }
});
