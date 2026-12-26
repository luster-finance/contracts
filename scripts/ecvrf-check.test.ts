import { expect, test } from 'bun:test';
import type { EcvrfAdmission } from '../client/gacha.mjs';
import fixtures from '../tests/fixtures/ecvrf-contract.json';
import {
  createEcvrfChecker,
  type CheckChain,
  type CheckEvent,
  type CheckStore,
  type DrawOutcome,
  type SlotHashReading,
} from './ecvrf-check';
import { newJob, type SettlementJob } from './ecvrf-settlement';
import type { SavedProof } from './ecvrf-proofs';
import { RpcFailure } from './ecvrf-settler';

const fixed = fixtures.find(({ kind }) => kind === 'inventory')!;
const accepted = Number(fixed.acceptedSlot);
const { ticket } = fixed;
const admission: EcvrfAdmission = {
  ...fixed,
  kind: 'inventory',
  deadlineSlot: String(accepted + 96),
  quoteSigner: fixed.buyer,
  quoteSignature: '00'.repeat(64),
  signature: 'purchase',
};
const settled: DrawOutcome = {
  status: 'settled',
  signature: 'settle-1',
  slot: accepted + 5,
  slotHash: fixed.slotHash,
};

/** SlotHashes as of `slot`, with `hash` at the accepted slot. */
function sysvar(slot: number, hash: string | null = fixed.slotHash) {
  const data = Buffer.alloc(20_488);
  const slots = Array.from({ length: 512 }, (_, i) => slot - 1 - i).filter(
    (n) => n >= 0 && !(hash === null && n === accepted),
  );
  data.writeBigUInt64LE(BigInt(slots.length));
  slots.forEach((n, row) => {
    data.writeBigUInt64LE(BigInt(n), 8 + row * 40);
    data.write(n === accepted ? hash! : 'cc'.repeat(32), 16 + row * 40, 'hex');
  });
  return data;
}

function fixture(outcome: DrawOutcome = settled) {
  const s = {
    slot: accepted + 6,
    job: {
      ...newJob({
        ticket,
        pool: fixed.pool,
        buyer: fixed.buyer,
        acceptedSlot: accepted,
        deadlineSlot: accepted + 96,
      }),
      outcome: outcome.status,
    } as SettlementJob,
    hashes: { own: fixed.slotHash, public: fixed.slotHash } as Record<string, string | null>,
    down: new Set<string>(),
    reads: [] as string[],
    events: [] as CheckEvent[],
    readings: [] as SlotHashReading[],
    draft: null as string | null,
    files: new Map<string, string>(),
    published: false,
    deployedSlot: 10,
    history: [] as Awaited<ReturnType<CheckChain['readProgramHistory']>>,
    crashAfterPublish: false,
    proof: null as SavedProof | null,
    ticketState: 'settled',
    /** The RPC does not have the transactions of the ticket. */
    forgotten: false,
    /** A transaction of the ticket has a version that the SDK does not read. */
    newer: false,
    missed: 0,
    readAt: 0,
    saved: [] as SavedProof[],
  };
  const source = (name: string) => ({
    name,
    async read() {
      s.reads.push(name);
      if (s.down.has(name)) throw new RpcFailure('rateLimit');
      return { contextSlot: s.slot, data: sysvar(s.slot, s.hashes[name]) };
    },
  });
  const chain: CheckChain = {
    sources: [source('own'), source('public')],
    finalizedSlot: async () => s.slot,
    async readRecord() {
      if (s.forgotten) throw new RpcFailure('history');
      if (s.newer) throw new RpcFailure('version');
      return { outcome, admission, proof: s.proof };
    },
    readTicket: async () => ({ state: s.ticketState }),
    readAdmissionBlock: async () => ({ time: 1_790_000_000, leader: 'leader' }),
    readProgramHistory: async () => s.history,
    async readPrograms() {
      const program = { deployedSlot: s.deployedSlot, upgradeAuthority: 'authority' };
      return {
        contextSlot: s.slot,
        gacha: program,
        payments: { ...program, deployedSlot: 11 },
        quoteSigner: 'quote-signer',
        treasury: 'treasury',
      };
    },
  };
  const store: CheckStore = {
    unpublished: async (now) => (s.published || now < s.readAt ? [] : [ticket]),
    missedHistory: async () => s.missed,
    async awaitHistory(_, at) {
      s.missed++;
      s.readAt = at;
    },
    loadJob: async () => s.job,
    readings: async () => s.readings,
    async addReading(_, reading) {
      if (!s.readings.some((saved) => saved.source === reading.source)) s.readings.push(reading);
    },
    loadDraft: async () => s.draft,
    saveProof: async (_, proof) => void s.saved.push(proof),
    async saveDraft(_, body) {
      s.draft ??= body;
    },
    async publish(key, body) {
      const existing = s.files.get(key);
      if (existing !== undefined) return existing === body ? 'same' : 'different';
      s.files.set(key, body);
      if (s.crashAfterPublish) throw new Error('process stopped');
      return 'stored';
    },
    async markPublished() {
      s.published = true;
    },
  };
  let now = 1_790_000_100_000;
  const checker = createEcvrfChecker({
    genesisHash: 'genesis',
    store,
    chain,
    clock: { now: () => (now += 1_000) },
    report: (event) => s.events.push(event),
  });
  const key = `ecvrf-checks/genesis/${fixed.program}/${ticket}.json`;
  const setTime = (at: number) => void (now = at);
  return { s, chain, store, checker, key, setTime, record: () => JSON.parse(s.files.get(key)!) };
}

test('a settlement publishes both readings, the recorded hash and the program state', async () => {
  const { s, checker, record } = fixture();
  await checker.check(ticket);
  expect(record()).toMatchObject({
    format: 'ecvrf-check-1',
    genesisHash: 'genesis',
    program: fixed.program,
    pool: fixed.pool,
    ticket,
    admission: {
      signature: 'purchase',
      acceptedSlot: accepted,
      blockTime: 1_790_000_000,
      leader: 'leader',
      quoteExpiresAt: Number(fixed.quoteExpiresAt),
    },
    slotHashes: [
      { source: 'own', status: 'found', contextSlot: accepted + 6, slotHash: fixed.slotHash },
      { source: 'public', status: 'found', contextSlot: accepted + 6, slotHash: fixed.slotHash },
    ],
    outcome: { ...settled, comparison: 'match' },
    programs: { gacha: { deployedSlot: 10, upgradeAuthority: 'authority' }, quoteSigner: 'quote-signer' },
    deployedAfterAdmission: false,
  });
  expect(Buffer.from(record().slotHashes[1].data, 'base64')).toEqual(sysvar(accepted + 6));
  expect(s.published).toBe(true);
  expect(s.events).toEqual([]);
  expect(s.reads).toEqual(['own', 'public']);
});

test('a refund publishes what the closed record account would have shown', async () => {
  const { checker, record } = fixture({ status: 'refunded', signature: 'refund-1', slot: accepted + 97 });
  await checker.check(ticket);
  expect(record().outcome).toEqual({
    status: 'refunded',
    signature: 'refund-1',
    slot: accepted + 97,
    bound: {
      receipt: ticket,
      deployment: fixed.deployment,
      publicKey: fixed.publicKey,
      root: fixed.root,
      snapshot: fixed.snapshot,
      available: fixed.masks,
      weights: fixed.weights,
      quoteBinding: fixed.quoteBinding,
      quoteDigest: fixed.quoteDigest,
      acceptedSlot: fixed.acceptedSlot,
      timeout: fixed.timeout,
      proceeds: fixed.proceeds,
      poolMint: fixed.poolMint,
      poolPrice: fixed.poolPrice,
      quoteSigner: admission.quoteSigner,
    },
  });
});

test('readings are taken before the outcome and nothing is published until it is final', async () => {
  const { s, checker } = fixture();
  s.job = { ...s.job, outcome: null };
  await checker.check(ticket);
  expect(s.readings.map(({ source }) => source)).toEqual(['own', 'public']);
  expect(s.files.size).toBe(0);
  s.job = { ...s.job, outcome: 'settled' };
  await checker.check(ticket);
  expect(s.reads).toEqual(['own', 'public']);
  expect(s.files.size).toBe(1);
});

test('a failed second RPC is retried for 512 slots and then recorded as unreadable', async () => {
  const { s, checker, record } = fixture();
  s.down.add('public');
  await checker.check(ticket);
  s.slot = accepted + 512;
  await checker.check(ticket);
  expect(s.files.size).toBe(0);
  expect(s.events).toContainEqual({
    code: 'slot-hash-unreadable',
    ticket,
    source: 'public',
    reason: 'rateLimit',
  });
  s.slot++;
  await checker.check(ticket);
  expect(record().slotHashes[1]).toEqual({
    source: 'public',
    status: 'unreadable',
    contextSlot: null,
    slotHash: null,
    data: null,
  });
  expect(record().outcome.comparison).toBe('unconfirmed');
});

test('a recovered second RPC completes the record', async () => {
  const { s, checker, record } = fixture();
  s.down.add('public');
  await checker.check(ticket);
  s.down.clear();
  await checker.check(ticket);
  expect(record().outcome.comparison).toBe('match');
});

test('a reading under a former RPC name does not end the retries of the present one', async () => {
  const { s, checker, record } = fixture();
  // The settling RPC was called `former` when it was read.
  s.down.add('own');
  s.down.add('public');
  const data = Buffer.from(sysvar(s.slot, fixed.slotHash)).toString('base64');
  const { slotHash } = fixed;
  s.readings.push({ source: 'former', status: 'found', contextSlot: s.slot, slotHash, data });
  s.down.delete('public');
  await checker.check(ticket);
  expect(s.files.size).toBe(0);
  s.down.clear();
  await checker.check(ticket);
  expect(record().slotHashes.map(({ source }: SlotHashReading) => source)).toEqual(['own', 'public']);
  expect(record().outcome.comparison).toBe('match');
});

test('a different or missing row in any source is a mismatch with a warning', async () => {
  for (const hash of ['ab'.repeat(32), null]) {
    const { s, checker, record } = fixture();
    s.hashes.public = hash;
    await checker.check(ticket);
    expect(record().outcome.comparison).toBe('mismatch');
    expect(s.events).toEqual([{ code: 'slot-hash-mismatch', ticket }]);
  }
});

test('a restart after publishing writes the same body and never replaces another file', async () => {
  const { s, checker, key } = fixture();
  s.crashAfterPublish = true;
  await checker.check(ticket);
  expect(s.published).toBe(false);
  const body = s.files.get(key);
  s.crashAfterPublish = false;
  await checker.check(ticket);
  expect(s.files.get(key)).toBe(body);
  expect(s.published).toBe(true);
  expect(s.events.map(({ code }) => code)).toEqual(['check-unavailable']);

  const other = fixture();
  other.s.files.set(other.key, 'someone else');
  await other.checker.check(ticket);
  expect(other.s.files.get(other.key)).toBe('someone else');
  expect(other.s.events).toEqual([{ code: 'record-conflict', ticket }]);
});

test('a program changed after the admission is flagged with the changes that could be read', async () => {
  const { s, checker, record } = fixture();
  s.deployedSlot = accepted;
  s.history = null;
  await checker.check(ticket);
  expect(record()).toMatchObject({ deployedAfterAdmission: true, programHistory: null });
  expect(s.events).toEqual([{ code: 'program-changed', ticket }]);
});

test('a worker that starts after the window records that the value is no longer readable', async () => {
  const { s, checker, record } = fixture();
  s.slot = accepted + 2_000;
  await checker.check(ticket);
  expect(record().slotHashes.map(({ status }: SlotHashReading) => status)).toEqual(['expired', 'expired']);
  expect(record().outcome.comparison).toBe('unconfirmed');
});

test('a source name that could carry a URL is refused, and errors are reported without their text', async () => {
  const { chain, store, s, checker } = fixture();
  const create = (name: string) => () =>
    createEcvrfChecker({
      genesisHash: 'genesis',
      store,
      chain: { ...chain, sources: [{ ...chain.sources[0], name }, chain.sources[1]] },
      clock: { now: () => 0 },
      report: () => {},
    });
  expect(create('https://rpc.example/?api-key=hidden')).toThrow('Invalid RPC source name');
  expect(create('https://rpc.example/?api-key=hidden')).not.toThrow('hidden');
  expect(create('public')).toThrow('Invalid RPC source name');
  chain.readPrograms = async () => {
    throw new Error('https://rpc.example/?api-key=hidden');
  };
  await checker.check(ticket);
  expect(s.events).toEqual([{ code: 'check-unavailable', ticket, reason: 'unexpected' }]);
});

test('a changed upgrade authority is recorded although the deployed slot stays', async () => {
  const { s, checker, record } = fixture();
  s.history = [{ program: 'gacha', signature: 'change', slot: accepted + 2, kind: 'set-authority' }];
  await checker.check(ticket);
  expect(record()).toMatchObject({ deployedAfterAdmission: false, programHistory: s.history });
  expect(s.events).toEqual([{ code: 'program-changed', ticket }]);
});

test('one RPC alone is never recorded as a match', async () => {
  const { s, chain, store, record } = fixture();
  const alone = createEcvrfChecker({
    genesisHash: 'genesis',
    store,
    chain: { ...chain, sources: [chain.sources[0]] },
    clock: { now: () => 0 },
    report: (event) => s.events.push(event),
  });
  await alone.check(ticket);
  expect(record().outcome.comparison).toBe('single-source');
  expect(record().slotHashes).toHaveLength(1);
});

test('a refund drill is named in the public record', async () => {
  const { s, checker, record } = fixture({ status: 'refunded', signature: 'refund-1', slot: accepted + 97 });
  s.job = { ...s.job, drill: 3 };
  await checker.check(ticket);
  expect(record().drill).toBe(3);
});

test('a record whose history is missing stays unpublished, and is read again after longer and longer waits', async () => {
  const { s, checker, setTime, record } = fixture();
  Object.assign(s, { slot: accepted + 1_000, forgotten: true, ticketState: 'closed' });
  const waits: number[] = [];
  let now = 1_790_000_100_000;
  for (let missed = 1; missed <= 6; missed++) {
    setTime(now);
    await checker.checkAll();
    waits.push(Math.floor((s.readAt - now) / 60_000));
    // It is left alone until then.
    setTime(s.readAt - 10_000);
    await checker.checkAll();
    expect(s.missed).toBe(missed);
    now = s.readAt;
  }
  expect(waits).toEqual([1, 8, 64, 512, 1_440, 1_440]);
  expect(s.published).toBe(false);
  expect(s.events).toEqual([{ code: 'history-unavailable', ticket }]);
  s.forgotten = false;
  setTime(now);
  await checker.checkAll();
  expect(s.published).toBe(true);
  expect(record().outcome.status).toBe('settled');
});

test('a record with a transaction in a newer version waits for a client that reads it', async () => {
  const { s, checker, setTime, record } = fixture();
  Object.assign(s, { slot: accepted + 1_000, newer: true });
  for (let missed = 1; missed <= 3; missed++) {
    await checker.checkAll();
    await checker.checkAll();
    expect(s).toMatchObject({ published: false, missed });
    setTime(s.readAt);
  }
  expect(s.events).toEqual([{ code: 'check-unavailable', ticket, reason: 'version' }]);
  s.newer = false;
  await checker.checkAll();
  expect(s.published).toBe(true);
  expect(record().outcome.status).toBe('settled');
});

test('a missing history of an open ticket is no reason to wait', async () => {
  const { s, checker } = fixture();
  Object.assign(s, { slot: accepted + 1_000, forgotten: true });
  await checker.checkAll();
  await checker.checkAll();
  expect(s).toMatchObject({ published: false, missed: 0, readAt: 0 });
  expect(s.events.map(({ code }) => code)).toEqual(['check-unavailable', 'check-unavailable']);
});
