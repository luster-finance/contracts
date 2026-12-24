import { expect, test } from 'bun:test';
import type { EcvrfAdmission } from '../client/gacha.mjs';
import fixtures from '../tests/fixtures/ecvrf-contract.json';
import type { Purchase, Purpose, SettlementJob, SettlementLimits, SignatureView } from './ecvrf-settlement';
import {
  BuildFailure,
  createEcvrfSettler,
  RpcFailure,
  type SettlementChain,
  type SettlementEvent,
  type SettlementStore,
} from './ecvrf-settler';
import { createEcvrfWatch } from './ecvrf-watch';

const fixed = fixtures.find(({ kind }) => kind === 'inventory')!;
const accepted = Number(fixed.acceptedSlot);
const deadline = accepted + 96;
const admissionOf = (ticket: string): EcvrfAdmission => ({
  ...fixed,
  kind: 'inventory',
  ticket,
  deadlineSlot: String(deadline),
  quoteSigner: fixed.buyer,
  quoteSignature: '00'.repeat(64),
  signature: 'purchase',
});

const purchaseOf = (ticket: string): Purchase => ({
  ticket,
  pool: fixed.pool,
  buyer: fixed.buyer,
  acceptedSlot: accepted,
  deadlineSlot: deadline,
});

type Fault =
  | 'drop' // The request never reaches the RPC.
  | 'lose-reply' // The RPC forwards the transaction, but its reply is lost.
  | 'ignore' // The RPC replies, but no leader includes the transaction.
  | { slow: number } // As a lost reply, and the transaction lands that many slots later.
  | { reject: string; rentAccountIndex?: number }
  | { fail: string; rentAccountIndex?: number };
type Tx = { signature: string; ticket: string; purpose: Purpose; lastValid: number; minContextSlot: number };
type Ticket = { state: 'pending' | 'settled' | 'refunded'; claimed: boolean };

/** The contract's rules for one fixed pool, with a slot clock that only the test moves. */
function world({ tickets = ['ticket'], validity = 150 } = {}) {
  const history = new Map(tickets.map((id) => [id, [{ slot: accepted, state: 'pending', claimed: false }]]));
  const statuses = new Map<string, SignatureView>();
  const flying = new Map<string, { tx: Tx; failure?: Extract<Fault, { fail: string }>; from: number }>();
  const txs = new Map<string, Tx>();
  const w = {
    // The accepted slot's hash is final from here on.
    slot: accepted + 2,
    now: 1_000_000,
    lag: 1,
    faults: { settle: [], refund: [], claim: [] } as Record<Purpose, Fault[]>,
    builds: [] as { signature: string; purpose: Purpose; ticket: string; alternate: number }[],
    sends: [] as { signature: string; skipPreflight: boolean; slot: number }[],
    events: [] as SettlementEvent[],
    fees: 0,
    down: false,
    /** The RPC answers, but it finds no status of any transaction. */
    forgetful: false,
    /** Every call of the settler, in order. */
    calls: [] as (keyof SettlementChain)[],
    /** Calls that the RPC answers with 429. */
    limited: new Set<keyof SettlementChain>(),
    queue: [...tickets],
    unclaimed: [] as string[],
    beforeSend: null as null | (() => void),
    buildFaults: [] as Error[],
    slotDuringBuild: 0,
    read(id: string, at?: number): Ticket {
      return history.get(id)!.findLast(({ slot }) => slot <= (at ?? w.slot)) as Ticket & { slot: number };
    },
    status: (signature: string) => statuses.get(signature),
    /** Move the chain and the clock together, at 250 ms per slot. */
    pass(slots: number) {
      for (let i = 0; i < slots; i++) {
        w.slot++;
        w.now += 250;
        for (const [signature, { tx, failure, from }] of flying) {
          if (w.slot < from) continue;
          flying.delete(signature);
          if (w.slot > tx.lastValid) continue;
          const error = failure?.fail ?? execute(tx);
          statuses.set(signature, { slot: w.slot, error, rentAccountIndex: failure?.rentAccountIndex });
          w.fees += 5_000;
        }
      }
    },
  };
  function execute({ ticket, purpose }: Tx) {
    const now = w.read(ticket);
    const allowed = {
      settle: now.state === 'pending' && w.slot < deadline,
      refund: now.state === 'pending' && w.slot >= deadline,
      claim: now.state !== 'pending' && !now.claimed,
    }[purpose];
    if (!allowed) return 'InvalidState';
    const next = {
      settle: { state: 'settled', claimed: false },
      refund: { state: 'refunded', claimed: false },
      claim: { state: now.state, claimed: true },
    }[purpose];
    history.get(ticket)!.push({ slot: w.slot, ...next });
    return null;
  }
  const up = () => {
    if (w.down) throw new RpcFailure('transport');
  };
  const chain: SettlementChain = {
    async readPurchase(ticket) {
      up();
      return { state: w.read(ticket).state, purchase: purchaseOf(ticket) };
    },
    async readAdmission(ticket) {
      up();
      return { admission: admissionOf(ticket), withheld: null };
    },
    async readOutcome(ticket) {
      up();
      const { state } = w.read(ticket);
      if (w.forgetful || state === 'pending') throw new RpcFailure('history');
      return { outcome: { status: state } };
    },
    async readTicket({ ticket }) {
      up();
      const slot = w.slot - w.lag;
      const { state, claimed } = w.read(ticket, slot);
      return { slot, state, claimed, treasury: 'treasury' };
    },
    async readStatuses(signatures) {
      up();
      if (w.forgetful) return new Map();
      return new Map(signatures.flatMap((id) => (statuses.has(id) ? [[id, statuses.get(id)!]] : [])));
    },
    async confirmedSlot() {
      up();
      return w.slot;
    },
    async finalizedBlockHeight() {
      up();
      return w.slot - w.lag;
    },
    async queueHead() {
      up();
      return w.queue.find((id) => w.read(id).state === 'pending') ?? null;
    },
    async unclaimedRefunds() {
      up();
      return w.unclaimed;
    },
    async build(purpose, { ticket }, { alternate, admission }) {
      expect(admission?.ticket ?? null).toBe(purpose === 'settle' ? ticket : (admission?.ticket ?? null));
      up();
      const fault = w.buildFaults.shift();
      if (fault) throw fault;
      const signature = `${purpose}-${w.builds.length + 1}`;
      const tx = {
        signature,
        ticket,
        purpose,
        lastValid: w.slot + validity,
        minContextSlot: w.slot,
      };
      txs.set(signature, tx);
      w.builds.push({ signature, purpose, ticket, alternate });
      w.slot += w.slotDuringBuild;
      return {
        signature,
        transaction: `signed ${signature}`,
        lastValidBlockHeight: tx.lastValid,
        minContextSlot: tx.minContextSlot,
        ...(purpose === 'claim' && { buyerIndex: 1 }),
      };
    },
    async send(attempt, { skipPreflight }) {
      w.beforeSend?.();
      const tx = txs.get(attempt.signature)!;
      expect(attempt.transaction).toBe(`signed ${attempt.signature}`);
      w.sends.push({ signature: attempt.signature, skipPreflight, slot: w.slot });
      const fault = w.faults[tx.purpose].shift();
      if (w.down || fault === 'drop') return { status: 'unknown', reason: 'transport' };
      if (!skipPreflight) {
        if (statuses.has(tx.signature)) return { status: 'duplicate' };
        if (typeof fault === 'object' && 'reject' in fault)
          return { status: 'rejected', reason: fault.reject, rentAccountIndex: fault.rentAccountIndex };
      }
      if (fault !== 'ignore' && !statuses.has(tx.signature))
        flying.set(tx.signature, {
          tx,
          from: w.slot + (typeof fault === 'object' && 'slow' in fault ? fault.slow : 1),
          failure: typeof fault === 'object' && 'fail' in fault ? fault : undefined,
        });
      return fault === 'lose-reply' || (typeof fault === 'object' && 'slow' in fault)
        ? { status: 'unknown', reason: 'transport' }
        : { status: 'accepted' };
    },
  };
  for (const name of Object.keys(chain) as (keyof SettlementChain)[]) {
    const call = chain[name] as (...values: unknown[]) => Promise<unknown>;
    Object.assign(chain, {
      async [name](...values: unknown[]) {
        w.calls.push(name);
        if (!w.limited.has(name)) return call(...values);
        if (name !== 'send') throw new RpcFailure('rateLimit');
        w.sends.push({ signature: (values[0] as Tx).signature, skipPreflight: false, slot: w.slot });
        return { status: 'unknown', reason: 'rateLimit' };
      },
    });
  }
  return { ...bind(w, chain), w };
}

function memoryStore() {
  const rows = new Map<string, string>();
  const store: SettlementStore = {
    async load(ticket) {
      const row = rows.get(ticket);
      return row ? (JSON.parse(row) as SettlementJob) : null;
    },
    async save(next) {
      const stored = rows.get(next.ticket);
      const revision = stored ? (JSON.parse(stored) as SettlementJob).revision : 0;
      if (revision !== next.revision - 1) return false;
      rows.set(next.ticket, JSON.stringify(next));
      return true;
    },
    async unfinished() {
      return [...rows].flatMap(([id, row]) => ((JSON.parse(row) as SettlementJob).finished ? [] : [id]));
    },
  };
  return { rows, store };
}

type World = ReturnType<typeof world>['w'];

function bind(
  w: { now: number; events: SettlementEvent[]; pass(slots: number): void },
  chain: SettlementChain,
) {
  const memory = memoryStore();
  const start = (store = memory.store, limits: Partial<SettlementLimits> = {}) =>
    createEcvrfSettler({
      store,
      chain,
      clock: { now: () => w.now },
      limits: {
        maxSameFailures: 3,
        maxRebuildsAfterLanding: 4,
        retryDelayMs: 10_000,
        haltedCheckMs: 600_000,
        deferredClaimMs: 5_400_000,
        unsupportedCheckMs: 3_600_000,
        ...limits,
      },
      report: (event) => w.events.push(event),
    });
  /** Run a pass every 12 slots, or three seconds. */
  async function run(settler: ReturnType<typeof start>, passes: number) {
    for (let i = 0; i < passes; i++) {
      await settler.advanceAll();
      w.pass(12);
    }
  }
  return { ...memory, chain, start, run };
}

const signatures = (w: World) => w.sends.map(({ signature }) => signature);
const purposes = (w: World) => w.builds.map(({ purpose }) => purpose);

test('a win enters a separate claim pass only after finality and resumes the same send after restart', async () => {
  const { w, start, store } = world();
  const settler = start();
  await settler.advanceAll();
  w.pass(1);
  await settler.advanceClaim('ticket');
  expect(purposes(w)).toEqual(['settle']);
  w.pass(1);
  await settler.advanceAll();
  expect(await store.unfinished()).toEqual([]);

  w.faults.claim = ['drop', 'lose-reply'];
  await settler.advanceClaim('ticket');
  const restarted = start();
  await restarted.advanceClaim('ticket');
  w.pass(2);
  await restarted.advanceClaim('ticket');
  await start().advanceClaim('ticket');
  expect(w.read('ticket')).toMatchObject({ state: 'settled', claimed: true });
  expect(signatures(w)).toEqual(['settle-1', 'claim-2', 'claim-2']);
  expect(w.fees).toBe(10_000);
});

test('a win needs no read after its settlement, and one once it is paid', async () => {
  const { w, start, run, store } = world();
  const settler = start();
  await run(settler, 3);
  w.calls.length = 0;
  await settler.advanceClaim('ticket');
  // The settlement has just read the finalized ticket.
  expect(w.calls).toEqual(['build', 'send']);
  w.pass(2);
  w.calls.length = 0;
  await settler.advanceClaim('ticket');
  expect(w.calls).toEqual(['readTicket']);
  expect(await store.load('ticket')).toMatchObject({ claimState: 'done' });
  w.calls.length = 0;
  await settler.advanceClaim('ticket');
  expect(w.calls).toEqual([]);
});

test('an unpaid win is sent again from its height, status and one read of the ticket', async () => {
  const { w, start, run } = world({ validity: 20 });
  const settler = start();
  await run(settler, 3);
  w.faults.claim = ['ignore'];
  await settler.advanceClaim('ticket');
  w.pass(10);
  w.calls.length = 0;
  await settler.advanceClaim('ticket');
  expect(w.calls).toEqual(['readTicket', 'finalizedBlockHeight', 'readStatuses', 'send']);
  w.pass(1);
  await settler.advanceClaim('ticket');
  expect(w.read('ticket').claimed).toBe(true);
  expect(new Set(signatures(w)).size).toBe(2);
});

test('a claim that is sent again without a read says so, and a win and a refund end the same way', async () => {
  for (const refunded of [false, true]) {
    const { w, chain, start, run } = world();
    const settler = start();
    if (refunded) {
      w.faults.settle = Array(9).fill('drop');
      w.faults.claim = [{ reject: 'InsufficientFundsForRent', rentAccountIndex: 1 }];
      w.pass(1);
    }
    await run(settler, refunded ? 90 : 3);
    if (refunded) w.now += 5_400_000;
    w.faults.claim = ['ignore'];
    expect(await settler.advanceClaim('ticket')).toMatchObject({ status: 'sent' });
    const { readTicket, finalizedBlockHeight } = chain;
    const limited = () => Promise.reject(new RpcFailure('rateLimit'));
    Object.assign(chain, { readTicket: limited, finalizedBlockHeight: limited });
    w.faults.claim = ['ignore'];
    expect(await settler.advanceClaim('ticket')).toMatchObject({ status: 'sent', unread: true });
    Object.assign(chain, { readTicket, finalizedBlockHeight });
    expect(await settler.advanceClaim('ticket')).not.toHaveProperty('unread');
  }
});

test('repeated win claim failures back off and report without halting', async () => {
  const { w, start, run, store } = world();
  const settler = start();
  await run(settler, 3);
  w.faults.claim = Array(4).fill({ reject: 'InvalidPayment' });
  for (let i = 0; i < 10; i++) {
    await settler.advanceClaim('ticket');
    w.pass(40_000);
  }
  expect(w.read('ticket').claimed).toBe(true);
  expect(await store.unfinished()).toEqual([]);
  expect(w.events.map(({ code }) => code)).toEqual(Array(4).fill('failed'));
});

test('a win that always fails is tried less and less, up to every six hours', async () => {
  const { w, start, run } = world();
  const settler = start();
  await run(settler, 3);
  w.faults.claim = Array(200).fill({ reject: 'InvalidPayment' });
  const tries = async (hours: number) => {
    const before = w.builds.length;
    for (let i = 0; i < hours * 60; i++) {
      await settler.advanceClaim('ticket');
      w.pass(240);
    }
    return w.builds.length - before;
  };
  expect(await tries(24)).toBeLessThan(16);
  await tries(24);
  expect(await tries(24)).toBeLessThanOrEqual(4);
});

test.each(['preflight', 'landed'])(
  'a buyer rent failure at %s defers the refund claim without counting it',
  async (phase) => {
    const { w, start, run, store } = world();
    w.slot = deadline + 1;
    w.faults.claim = [
      phase === 'preflight'
        ? { reject: 'InsufficientFundsForRent', rentAccountIndex: 1 }
        : { fail: 'InsufficientFundsForRent', rentAccountIndex: 1 },
    ];
    await run(start(), 4);
    expect(w.read('ticket')).toMatchObject({ state: 'refunded', claimed: false });
    expect(await store.load('ticket')).toMatchObject({ claimState: 'deferred_zero_balance', failures: {} });
    expect(w.events).toContainEqual({
      code: 'refund-claim-deferred',
      ticket: 'ticket',
      reason: 'InsufficientFundsForRent',
    });
    const restarted = start();
    await restarted.advanceClaim('ticket');
    expect(purposes(w)).toEqual(['refund', 'claim']);
    // It is tried again after 90 minutes.
    w.pass(21_000);
    await restarted.advanceClaim('ticket');
    expect(purposes(w)).toEqual(['refund', 'claim']);
    w.pass(600);
    w.faults.claim = [{ reject: 'InsufficientFundsForRent', rentAccountIndex: 1 }];
    w.calls.length = 0;
    await restarted.advanceClaim('ticket');
    w.pass(2);
    await restarted.advanceClaim('ticket');
    expect(await store.load('ticket')).toMatchObject({ claimState: 'deferred_zero_balance', failures: {} });
    // Each is one request. `build` adds a read of the ticket, and of the cluster after a restart.
    expect(w.calls.length + 2).toBeLessThanOrEqual(11);
    w.pass(21_600);
    await restarted.advanceClaim('ticket');
    w.pass(2);
    await restarted.advanceClaim('ticket');
    expect(w.read('ticket').claimed).toBe(true);
  },
);

test('a purchase settles with one transaction and then needs no reads or sends', async () => {
  const { w, start, run, store } = world();
  const settler = start();
  await run(settler, 3);
  expect(w.read('ticket').state).toBe('settled');
  expect(signatures(w)).toEqual(['settle-1']);
  expect(await store.unfinished()).toEqual([]);
  expect((await store.load('ticket'))?.past).toEqual([
    { purpose: 'settle', signature: 'settle-1', end: 'landed', reason: null },
  ]);
  w.down = true;
  expect(await settler.advance('ticket')).toEqual({ status: 'settled' });
  expect(w.events).toEqual([]);
});

test('a dropped send is repeated with the same signature until it lands', async () => {
  const { w, start, run } = world();
  w.faults.settle = ['drop', 'drop', 'ignore'];
  await run(start(), 6);
  expect(w.read('ticket').state).toBe('settled');
  expect(purposes(w)).toEqual(['settle']);
  expect(signatures(w)).toEqual(Array(4).fill('settle-1'));
  // Preflight is skipped only after it has passed once.
  expect(w.sends.map(({ skipPreflight }) => skipPreflight)).toEqual([false, false, false, true]);
  expect(w.fees).toBe(5_000);
});

test('a lost reply is not treated as unsent', async () => {
  const { w, start } = world();
  w.faults.settle = ['lose-reply'];
  const settler = start();
  expect(await settler.advance('ticket')).toEqual({
    status: 'unconfirmed',
    purpose: 'settle',
    signature: 'settle-1',
  });
  w.pass(1);
  // The transaction is confirmed but not final.
  expect(await settler.advance('ticket')).toEqual({ status: 'waiting', for: 'finality' });
  w.pass(1);
  expect(await settler.advance('ticket')).toEqual({ status: 'settled' });
  expect(signatures(w)).toEqual(['settle-1']);
  expect(w.builds).toHaveLength(1);
});

test('an "already processed" reply reads the result instead of building again', async () => {
  for (const [fault, outcome] of [
    ['lose-reply', { status: 'waiting', for: 'finality' }],
    [{ fail: 'EntropyUnavailable' }, { status: 'waiting', for: 'finality' }],
  ] as const) {
    const { w, start, chain } = world();
    const settler = start();
    w.faults.settle = ['drop', fault];
    await settler.advance('ticket');
    // The second send lands before the reply of a third one that starts from a stale status read.
    const readStatuses = chain.readStatuses;
    let stale = true;
    chain.readStatuses = async (ids) => (stale ? new Map() : readStatuses(ids));
    await settler.advance('ticket');
    w.pass(1);
    w.beforeSend = () => void (stale = false);
    // Forget that preflight passed, as when the worker stops before saving the reply.
    chain.send = (
      (send) => (attempt, options) =>
        send(attempt, { ...options, skipPreflight: false })
    )(chain.send);
    expect(await settler.advance('ticket')).toEqual(outcome);
    expect(w.builds).toHaveLength(1);
  }
});

test('a restart right after the save sends the saved transaction', async () => {
  const { w, start, store, run } = world();
  w.beforeSend = () => {
    throw new Error('process stopped');
  };
  await start().advance('ticket');
  expect(w.sends).toEqual([]);
  expect((await store.load('ticket'))?.attempt).toMatchObject({
    signature: 'settle-1',
    transaction: 'signed settle-1',
    lastValidBlockHeight: accepted + 2 + 150,
  });
  w.beforeSend = null;
  await run(start(), 3);
  expect(w.read('ticket').state).toBe('settled');
  expect(signatures(w)).toEqual(['settle-1']);
});

test('a restart right after the send continues with the same transaction', async () => {
  const { w, start, run, store } = world();
  let stopped = false;
  const failing: SettlementStore = {
    ...store,
    async save(next) {
      if (stopped) throw new Error('process stopped');
      return store.save(next);
    },
  };
  w.beforeSend = () => void (stopped = true);
  w.faults.settle = ['ignore'];
  await start(failing).advance('ticket');
  expect(signatures(w)).toEqual(['settle-1']);
  w.beforeSend = null;
  await run(start(), 3);
  expect(w.read('ticket').state).toBe('settled');
  expect(signatures(w)).toEqual(['settle-1', 'settle-1']);
  expect(w.builds).toHaveLength(1);
});

test('nothing is sent when the save fails', async () => {
  const { w, start, store } = world();
  await start({
    ...store,
    save: async (next) => (next.attempt ? Promise.reject(new Error('disk')) : store.save(next)),
  }).advance('ticket');
  expect(w.builds).toHaveLength(1);
  expect(w.sends).toEqual([]);
});

test('two workers never send two different transactions', async () => {
  const { w, start, run } = world({ validity: 20 });
  const [a, b] = [start(), start()];
  const race = () => Promise.all([a.advance('ticket'), b.advance('ticket')]);
  // Save the admission first, so that both workers then race to save a transaction.
  w.slot = accepted + 1;
  await a.advance('ticket');
  w.pass(1);
  w.faults.settle = Array(4).fill('ignore');
  // One of them loses the save of the purchase transaction and builds nothing.
  const first = await race();
  expect(w.builds).toHaveLength(1);
  expect(first.map(({ status }) => status).toSorted()).toEqual(['contended', 'sent']);
  expect(signatures(w)).toHaveLength(1);
  await race();
  expect(new Set(signatures(w)).size).toBe(1);
  // They race again to replace the expired transaction.
  w.pass(22);
  const second = await race();
  // Both signed a replacement, and only the saved one is sent.
  expect(w.builds).toHaveLength(3);
  expect(second.map(({ status }) => status).toSorted()).toEqual(['contended', 'sent']);
  expect(new Set(signatures(w)).size).toBe(2);
  await run(a, 3);
  expect(w.read('ticket').state).toBe('settled');
  expect(new Set(signatures(w)).size).toBe(2);
  expect(w.fees).toBe(5_000);
});

test('an earlier transaction that lands late stops the sends of its replacement', async () => {
  const { w, start, store } = world();
  w.faults.settle = [{ slow: 3 }, { reject: 'BlockhashNotFound' }, 'ignore'];
  const settler = start();
  await settler.advance('ticket');
  await settler.advance('ticket');
  w.pass(1);
  await settler.advance('ticket');
  w.pass(2);
  expect(await settler.advance('ticket')).toEqual({ status: 'waiting', for: 'finality' });
  w.pass(1);
  expect(await settler.advance('ticket')).toEqual({ status: 'settled' });
  expect(signatures(w)).toEqual(['settle-1', 'settle-1', 'settle-2']);
  expect(w.fees).toBe(5_000);
  expect((await store.load('ticket'))?.past.map(({ end }) => end)).toEqual(['rejected', 'superseded']);
});

test('a preflight failure is rebuilt once a finalized read still shows the ticket pending', async () => {
  const { w, start, run } = world();
  w.faults.settle = [{ reject: 'EntropyUnavailable' }];
  const settler = start();
  expect(await settler.advance('ticket')).toMatchObject({ status: 'rejected', reason: 'EntropyUnavailable' });
  expect(await settler.advance('ticket')).toEqual({ status: 'waiting', for: 'finality' });
  expect(w.builds).toHaveLength(1);
  w.pass(1);
  await run(settler, 3);
  expect(w.read('ticket').state).toBe('settled');
  expect(signatures(w)).toEqual(['settle-1', 'settle-2']);
  expect(w.fees).toBe(5_000);
});

test('a preflight failure after a send of unknown outcome does not replace a landed transaction', async () => {
  const { w, start, run } = world();
  w.faults.settle = ['lose-reply', { reject: 'BlockhashNotFound' }];
  const settler = start();
  await settler.advance('ticket');
  await settler.advance('ticket');
  await run(settler, 1);
  w.pass(1);
  await run(settler, 2);
  expect(w.read('ticket').state).toBe('settled');
  expect(w.builds).toHaveLength(1);
});

test('a landed failure is rebuilt, and a lost race costs only its fee', async () => {
  const { w, start, run, store } = world();
  w.faults.settle = [{ fail: 'EntropyUnavailable' }];
  await run(start(), 4);
  expect(w.read('ticket').state).toBe('settled');
  expect(signatures(w)).toEqual(['settle-1', 'settle-2']);
  expect(w.fees).toBe(10_000);
  expect((await store.load('ticket'))?.past).toEqual([
    { purpose: 'settle', signature: 'settle-1', end: 'failed', reason: 'EntropyUnavailable' },
    { purpose: 'settle', signature: 'settle-2', end: 'landed', reason: null },
  ]);
});

test('an expired transaction is replaced before the deadline, but not one block earlier', async () => {
  const { w, start } = world({ validity: 20 });
  w.faults.settle = ['ignore', 'ignore', 'ignore'];
  const settler = start();
  await settler.advance('ticket');
  const lastValid = w.slot + 20;
  w.pass(lastValid + w.lag - w.slot);
  await settler.advance('ticket');
  expect(w.builds).toHaveLength(1);
  w.pass(1);
  await settler.advance('ticket');
  expect(signatures(w)).toEqual(['settle-1', 'settle-1', 'settle-2']);
  expect(w.fees).toBe(0);
});

test('repeated failures for one reason stop at the limit with one warning, and the refund still runs', async () => {
  const { w, start, run } = world();
  w.faults.settle = Array(9).fill({ fail: 'WrongAsset' });
  await run(start(), 12);
  expect(purposes(w)).toEqual(['settle', 'settle', 'settle', 'refund', 'claim']);
  expect(w.events.filter(({ code }) => code === 'halted')).toEqual([
    { code: 'halted', ticket: 'ticket', purpose: 'settle', reason: 'WrongAsset' },
  ]);
  expect(w.read('ticket')).toMatchObject({ state: 'refunded', claimed: true });
});

test('alternating reasons cannot avoid the limit', async () => {
  const { w, start, run } = world();
  const [a, b] = [{ reject: 'WrongAsset' }, { reject: 'InvalidPolicy' }];
  w.faults.settle = [a, b, a, b, a, b, a, b];
  await run(start(), 8);
  expect(purposes(w)).toEqual(Array(5).fill('settle'));
});

test('a wrong proof switches the next proof to another RPC', async () => {
  const { w, start, run } = world();
  w.faults.settle = [{ reject: 'WrongProof' }];
  w.buildFaults = [new BuildFailure('SlotHashMissing')];
  await run(start(), 5);
  expect(w.builds.map(({ alternate }) => alternate)).toEqual([1, 2]);
  expect(w.read('ticket').state).toBe('settled');
});

test('the last slot before the deadline sends and the deadline itself does not', async () => {
  for (const [slot, sent] of [
    [deadline - 1, 1],
    [deadline, 0],
  ]) {
    const { w, start } = world();
    w.slot = slot;
    expect((await start().advance('ticket')).status).toBe(sent ? 'sent' : 'waiting');
    expect(w.sends).toHaveLength(sent);
  }
});

test('a settlement that reaches the deadline while it is built is discarded', async () => {
  const { w, start, store } = world();
  w.slot = deadline - 1;
  w.slotDuringBuild = 1;
  expect(await start().advance('ticket')).toEqual({ status: 'waiting', for: 'deadline' });
  expect(w.sends).toEqual([]);
  expect((await store.load('ticket'))?.attempt).toBeNull();
});

test('a saved settlement is not repeated from the deadline on', async () => {
  const { w, start } = world();
  w.faults.settle = ['ignore'];
  const settler = start();
  w.slot = deadline - 1;
  await settler.advance('ticket');
  w.pass(1);
  expect(await settler.advance('ticket')).toEqual({ status: 'waiting', for: 'deadline' });
  expect(signatures(w)).toEqual(['settle-1']);
});

test('the refund starts only after a finalized block at the deadline', async () => {
  const { w, start } = world();
  w.slot = deadline;
  const settler = start();
  expect(await settler.advance('ticket')).toEqual({ status: 'waiting', for: 'deadline' });
  w.pass(1);
  expect(await settler.advance('ticket')).toMatchObject({ status: 'sent', purpose: 'refund' });
});

test('a missed deadline refunds and then claims in separate transactions', async () => {
  const { w, start } = world();
  w.faults.settle = Array(20).fill('drop');
  const settler = start();
  w.slot = deadline + 1;
  await settler.advance('ticket');
  w.pass(1);
  // The refund is confirmed but not final, so the claim waits.
  expect(await settler.advance('ticket')).toEqual({ status: 'waiting', for: 'finality' });
  expect(purposes(w)).toEqual(['refund']);
  w.pass(1);
  expect(await settler.advance('ticket')).toMatchObject({ status: 'sent', purpose: 'claim' });
  w.pass(2);
  expect(await settler.advance('ticket')).toEqual({ status: 'refunded' });
  expect(signatures(w)).toEqual(['refund-1', 'claim-2']);
});

test('refunds and claims resend one transaction and replace it only after it expires', async () => {
  const { w, start, run } = world({ validity: 40 });
  w.slot = deadline + 1;
  w.faults.refund = ['drop', 'lose-reply'];
  w.faults.claim = ['ignore', 'drop', 'drop', 'drop'];
  await run(start(), 12);
  expect(w.read('ticket')).toMatchObject({ state: 'refunded', claimed: true });
  expect(purposes(w)).toEqual(['refund', 'claim', 'claim']);
  expect(w.fees).toBe(10_000);
  expect(w.events.filter(({ code }) => code === 'expired')).toHaveLength(1);
});

test('a failing claim leaves the refund and the next purchase unaffected', async () => {
  const { w, start, run, store } = world({ tickets: ['first', 'second'] });
  const { read } = w;
  // The second purchase is admitted once the first one is refunded.
  w.queue = ['first'];
  w.faults.settle = Array(9).fill('drop');
  w.faults.claim = Array(9).fill({ fail: 'InsufficientFundsForRent', rentAccountIndex: 2 });
  const settler = start();
  w.slot = deadline + 1;
  await run(settler, 1);
  expect(read('first').state).toBe('refunded');
  w.queue.push('second');
  await run(settler, 40);
  expect(read('first')).toMatchObject({ state: 'refunded', claimed: false });
  expect(read('second').state).toBe('refunded');
  expect(await store.unfinished()).toContain('first');
  expect(w.events).toContainEqual({
    code: 'halted',
    ticket: 'first',
    purpose: 'claim',
    reason: 'InsufficientFundsForRent',
  });
});

test('a stopped claim resumes on request, or ends when someone else claims', async () => {
  for (const resume of [true, false]) {
    const { w, start, run, store, chain } = world();
    w.slot = deadline + 1;
    w.faults.claim = Array(3).fill({ reject: 'InsufficientFundsForRent' });
    const settler = start();
    await run(settler, 30);
    expect(purposes(w)).toEqual(['refund', 'claim', 'claim', 'claim']);
    const before = w.builds.length;
    if (resume) await settler.resume('ticket');
    else {
      const other = (await chain.build('claim', purchaseOf('ticket'), {
        fromSlot: 0,
        alternate: 0,
        admission: null,
      }))!;
      await chain.send(
        { ...other, purpose: 'claim', preflightPassed: false, rejected: null },
        { skipPreflight: false },
      );
    }
    await run(settler, 210);
    expect(w.read('ticket').claimed).toBe(true);
    expect(w.builds).toHaveLength(before + 1);
    expect(await store.unfinished()).toEqual([]);
  }
});

test('failed refunds back off on the clock, not on the number of passes', async () => {
  const { w, start } = world();
  w.slot = deadline + 1;
  w.faults.refund = [{ reject: 'WaitForHead' }];
  const settler = start();
  await settler.advance('ticket');
  w.pass(1);
  for (let i = 0; i < 5; i++)
    expect(await settler.advance('ticket')).toEqual({ status: 'waiting', for: 'retry' });
  w.pass(40);
  expect(await settler.advance('ticket')).toMatchObject({ status: 'sent', purpose: 'refund' });
});

test('a queue head that the caller has read is advanced without a second read', async () => {
  const { w, start, store } = world();
  w.queue = [];
  await start().advanceAll('ticket');
  expect(w.builds).toHaveLength(1);
  expect(await store.unfinished()).toEqual(['ticket']);
});

test('an RPC outage changes nothing and is not counted as a failure', async () => {
  const { w, start, run, store } = world();
  w.down = true;
  const settler = start();
  await run(settler, 2);
  w.down = false;
  await settler.advanceAll();
  w.down = true;
  await run(settler, 2);
  expect((await store.load('ticket'))?.failures).toEqual({});
  w.down = false;
  await run(settler, 2);
  expect(w.read('ticket').state).toBe('settled');
  expect(w.builds).toHaveLength(1);
});

test('lost state is rebuilt from the queue head and from unclaimed refunds on chain', async () => {
  const { w, rows, start, run } = world();
  w.slot = deadline + 1;
  await run(start(), 1);
  expect(w.read('ticket').state).toBe('refunded');
  rows.clear();
  // A refund leaves the queue, so only the scan can find this ticket.
  const settler = start();
  await run(settler, 2);
  expect(w.read('ticket').claimed).toBe(false);
  w.unclaimed = ['ticket'];
  await settler.recover();
  await run(settler, 2);
  expect(w.read('ticket').claimed).toBe(true);
  expect(purposes(w)).toEqual(['refund', 'claim']);
});

test('an unsupported ticket is reported with its reason and never sent', async () => {
  const { w, start, chain, rows } = world();
  chain.readPurchase = async () => ({
    state: 'pending',
    unsupported: 'spl-payment',
    acceptedSlot: accepted,
  });
  expect(await start().advance('ticket')).toEqual({
    status: 'unsupported',
    reason: 'spl-payment',
    acceptedSlot: accepted,
  });
  expect(w.builds).toEqual([]);
  expect(rows.size).toBe(0);
  expect(w.events).toEqual([{ code: 'unsupported', ticket: 'ticket', reason: 'spl-payment' }]);
});

test('an unexpected error is reported without its message', async () => {
  const { w, start, chain } = world();
  chain.readTicket = async () => {
    throw new Error('https://rpc.example/?api-key=hidden');
  };
  expect(await start().advance('ticket')).toEqual({ status: 'unavailable', reason: 'unexpected' });
  expect(JSON.stringify(w.events)).not.toContain('hidden');
});

test('the landed failures of one ticket stay within the configured number of rebuilds', async () => {
  const { w, start, run, store } = world();
  const reasons = ['WrongAsset', 'InvalidPolicy', 'Overflow', 'WrongProof', 'UnsafeAsset'];
  for (const purpose of ['settle', 'refund', 'claim'] as const)
    w.faults[purpose] = reasons.map((reason) => ({ fail: `${purpose}${reason}` }));
  await run(start(store, { maxRebuildsAfterLanding: 1 }), 60);
  // One transaction and one rebuild settle, and the refund then has the same limit.
  expect(purposes(w)).toEqual(['settle', 'settle', 'refund', 'refund']);
  expect(w.fees).toBe(20_000);
});

test('settlements that expire without a status count as possible fees, and the refund still runs', async () => {
  const { w, start, run, store } = world({ validity: 20 });
  w.forgetful = true;
  w.faults.settle = Array(9).fill({ fail: 'WrongAsset' });
  await run(start(store, { maxRebuildsAfterLanding: 1 }), 20);
  expect(purposes(w)).toEqual(['settle', 'settle', 'refund', 'claim']);
  expect(w.read('ticket')).toMatchObject({ state: 'refunded', claimed: true });
  expect(w.fees).toBe(20_000);
});

test('refunds and claims that never arrive are repeated until they do, with a growing wait', async () => {
  for (const purpose of ['refund', 'claim'] as const) {
    const { w, start, run, store } = world();
    w.forgetful = true;
    w.slot = deadline + 1;
    w.faults[purpose] = Array(10_000).fill('ignore');
    const settler = start(store, { maxRebuildsAfterLanding: 1 });
    // Two hours without one arrival. A transaction expires after 150 blocks, or 37.5 seconds.
    await run(settler, 2_400);
    const built = purposes(w).filter((name) => name === purpose).length;
    expect(built).toBeGreaterThan(10);
    expect(built).toBeLessThan(20);
    expect((await store.load('ticket'))?.failures).toEqual({});
    w.faults[purpose] = [];
    await run(settler, 230);
    expect(w.read('ticket')).toMatchObject({ state: 'refunded', claimed: true });
    expect(w.fees).toBe(10_000);
  }
});

test('a refund that loses to another one costs one fee, although its failure is never seen', async () => {
  const { w, start, run, chain, store } = world();
  w.forgetful = true;
  w.slot = deadline + 1;
  w.faults.refund = [{ slow: 3 }];
  const settler = start(store, { maxRebuildsAfterLanding: 1 });
  await settler.advance('ticket');
  const options = { fromSlot: 0, alternate: 0, admission: null };
  const other = (await chain.build('refund', purchaseOf('ticket'), options))!;
  const attempt = { ...other, purpose: 'refund' as const, preflightPassed: false, rejected: null };
  await chain.send(attempt, { skipPreflight: false });
  await run(settler, 20);
  expect(w.read('ticket')).toMatchObject({ state: 'refunded', claimed: true });
  expect(purposes(w)).toEqual(['refund', 'refund', 'claim']);
  // The refund that failed, the other one and the claim.
  expect(w.fees).toBe(15_000);
});

test('a rejection after an unknown send counts as a possible fee', async () => {
  const { w, start, run, store } = world();
  w.faults.settle = ['drop', { reject: 'WrongAsset' }, 'drop', { reject: 'InvalidPolicy' }, 'drop'];
  await run(start(store, { maxRebuildsAfterLanding: 1 }), 7);
  expect(purposes(w)).toEqual(['settle', 'settle']);
});

test('a refused scan for unclaimed refunds is a warning and leaves the queue head running', async () => {
  const { w, start, run, chain } = world();
  chain.unclaimedRefunds = async () => {
    throw new RpcFailure('transport');
  };
  const settler = start();
  expect(await settler.recover()).toBe(false);
  expect(w.events).toEqual([{ code: 'scan-unavailable', reason: 'transport' }]);
  await run(settler, 3);
  expect(w.read('ticket').state).toBe('settled');
});

test('no proof is built until a block after the admission slot is final', async () => {
  const { w, start } = world();
  w.slot = accepted + 1;
  const settler = start();
  expect(await settler.advance('ticket')).toEqual({ status: 'waiting', for: 'slot-hash' });
  expect(w.builds).toEqual([]);
  w.pass(1);
  expect(await settler.advance('ticket')).toMatchObject({ status: 'sent', purpose: 'settle' });
});

test('a second RPC that fails or never answers changes neither the transactions nor their number', async () => {
  for (const checkAll of [
    () => Promise.reject(new RpcFailure('transport')),
    () => new Promise<void>(() => {}),
  ]) {
    const { w, start, store, chain } = world();
    const settler = start();
    let next: number | null = null;
    const watch = createEcvrfWatch({
      clock: { now: () => w.now },
      intervalMs: () => 3_000,
      alarm: {
        next: async () => next,
        set: async (at) => void (next = at),
        clear: async () => void (next = null),
      },
      store: { watchUntil: async () => 0, extendWatch: async () => {} },
      slowIntervalMs: 60_000,
      settler: {
        ...settler,
        advanceAll: async () => (await settler.advanceAll()).size > 0,
      },
      checkAll,
      hasWork: async () => (await store.unfinished()).length > 0,
      queueHead: chain.queueHead,
      background: () => {},
    });
    await watch.start();
    for (let i = 0; i < 3; i++) {
      w.pass(12);
      await watch.wake();
    }
    expect(w.read('ticket').state).toBe('settled');
    expect(signatures(w)).toEqual(['settle-1']);
    expect(w.builds).toHaveLength(1);
  }
});

test('a read from an RPC that fell behind does not replace a refund or a claim', async () => {
  const { w, start, store } = world();
  const settler = start();
  w.slot = deadline + 1;
  w.faults.refund = ['ignore'];
  await settler.advance('ticket');
  // The finalized view is behind the deadline again.
  w.lag = 5;
  expect(await settler.advance('ticket')).toMatchObject({ status: 'sent', signature: 'refund-1' });
  w.lag = 1;
  w.pass(2);
  w.faults.claim = ['ignore'];
  expect(await settler.advance('ticket')).toMatchObject({ status: 'sent', signature: 'claim-2' });
  w.lag = 3;
  expect(await settler.advance('ticket')).toMatchObject({ status: 'sent', signature: 'claim-2' });
  expect((await store.load('ticket'))?.outcome).toBe('refunded');
  w.lag = 1;
  w.pass(2);
  expect(await settler.advance('ticket')).toEqual({ status: 'refunded' });
  expect(purposes(w)).toEqual(['refund', 'claim']);
});

test('a stale read after a refund does not start another refund', async () => {
  const { w, start } = world();
  const settler = start();
  w.slot = deadline + 1;
  await settler.advance('ticket');
  w.pass(2);
  w.faults.claim = [{ reject: 'InsufficientFundsForRent' }];
  await settler.advance('ticket');
  w.pass(1);
  await settler.advance('ticket');
  w.now += 60_000;
  w.lag = 4;
  expect(await settler.advance('ticket')).toEqual({ status: 'waiting', for: 'finality' });
  expect(purposes(w)).toEqual(['refund', 'claim']);
});

test('a recovery that could not read a found ticket is not complete', async () => {
  const { w, start, chain } = world();
  w.unclaimed = ['ticket'];
  const { readPurchase } = chain;
  chain.readPurchase = async () => {
    throw new RpcFailure('transport');
  };
  const settler = start();
  expect(await settler.recover()).toBe(false);
  chain.readPurchase = readPurchase;
  expect(await settler.recover()).toBe(true);
});

const reads = [
  'readPurchase',
  'readAdmission',
  'readTicket',
  'readStatuses',
  'confirmedSlot',
  'finalizedBlockHeight',
  'queueHead',
  'build',
] as const;

test('429 right after the purchase delays the settlement until the RPC answers', async () => {
  const { w, start, run } = world();
  reads.forEach((name) => w.limited.add(name));
  const settler = start();
  await run(settler, 3);
  expect(w.builds).toEqual([]);
  w.limited.clear();
  await run(settler, 2);
  expect(w.read('ticket').state).toBe('settled');
  expect(signatures(w)).toEqual(['settle-1']);
});

test('429 on every read does not hold back the saved transaction', async () => {
  const { w, start } = world();
  const settler = start();
  w.faults.settle = ['drop'];
  await settler.advance('ticket');
  reads.forEach((name) => w.limited.add(name));
  w.pass(12);
  expect(await settler.advance('ticket')).toMatchObject({ status: 'sent', signature: 'settle-1' });
  w.pass(12);
  expect(w.read('ticket').state).toBe('settled');
  expect(w.builds).toHaveLength(1);
});

test('a failed read after the known deadline does not send the settlement again', async () => {
  const { w, start } = world();
  w.faults.settle = ['ignore'];
  const settler = start();
  w.slot = deadline - 6;
  await settler.advance('ticket');
  w.pass(6);
  expect(await settler.advance('ticket')).toEqual({ status: 'waiting', for: 'deadline' });
  w.limited.add('readTicket');
  for (let i = 0; i < 3; i++) {
    expect(await settler.advance('ticket')).toEqual({ status: 'unavailable', reason: 'rateLimit' });
    w.pass(2);
  }
  expect(signatures(w)).toEqual(['settle-1']);
  w.limited.clear();
  for (let i = 0; i < 8; i++) {
    await settler.advance('ticket');
    w.pass(4);
  }
  expect(w.read('ticket')).toMatchObject({ state: 'refunded', claimed: true });
  // Only the refund and the claim cost a fee.
  expect(w.fees).toBe(10_000);
});

test('unreadable statuses alone do not hold back the refund and the claim', async () => {
  // The settlement is lost, or it lands and fails without the settler seeing why.
  for (const fault of ['ignore', { fail: 'WrongAsset' }] as const) {
    const { w, start, run, store } = world({ validity: 60 });
    w.faults.settle = Array(40).fill(fault);
    const settler = start();
    await settler.advance('ticket');
    w.limited.add('readStatuses');
    w.pass(12);
    // The first refund expires, and the next one replaces it.
    w.faults.refund = Array(6).fill('ignore');
    await run(settler, 25);
    expect(w.read('ticket')).toMatchObject({ state: 'refunded', claimed: true });
    expect(purposes(w)).toEqual(['settle', 'refund', 'refund', 'claim']);
    expect(w.fees).toBe(fault === 'ignore' ? 10_000 : 15_000);
    expect(await store.unfinished()).toEqual([]);
  }
});

test('unreadable statuses do not send a settlement after its deadline', async () => {
  const { w, start } = world();
  w.faults.settle = ['ignore'];
  const settler = start();
  w.slot = deadline - 6;
  await settler.advance('ticket');
  w.limited.add('readStatuses');
  w.lag = 8;
  w.pass(6);
  for (let i = 0; i < 2; i++) {
    expect(await settler.advance('ticket')).toEqual({ status: 'unavailable', reason: 'rateLimit' });
    w.pass(1);
  }
  expect(signatures(w)).toEqual(['settle-1']);
});

test('a refund that already landed is not repeated in a loop while statuses are unreadable', async () => {
  const { w, start, chain } = world();
  w.slot = deadline + 1;
  const settler = start();
  await settler.advance('ticket');
  w.limited.add('readStatuses');
  w.lag = 20;
  w.pass(2);
  let sends = 0;
  chain.send = async () => {
    if (++sends > 5) throw new Error('loop');
    return { status: 'duplicate' };
  };
  expect(await settler.advance('ticket')).toMatchObject({ purpose: 'refund', signature: 'refund-1' });
  expect(sends).toBeLessThan(3);
});

test('429 on the send repeats the same transaction', async () => {
  const { w, start, run } = world();
  w.limited.add('send');
  const settler = start();
  await run(settler, 3);
  expect(signatures(w)).toEqual(Array(3).fill('settle-1'));
  w.limited.clear();
  await run(settler, 2);
  expect(w.read('ticket').state).toBe('settled');
  expect(w.builds).toHaveLength(1);
});

test('429 through the deadline still ends in one refund and one claim', async () => {
  const { w, start, run } = world();
  const settler = start();
  await run(settler, 0);
  reads.forEach((name) => w.limited.add(name));
  w.slot = deadline + 1;
  await run(settler, 3);
  w.limited.clear();
  w.limited.add('send');
  await run(settler, 2);
  w.limited.clear();
  await run(settler, 4);
  expect(w.read('ticket')).toMatchObject({ state: 'refunded', claimed: true });
  expect(purposes(w)).toEqual(['refund', 'claim']);
});

test('a refund drill withholds the settlement and keeps the refund and claim', async () => {
  const { w, chain, store } = world();
  const settler = createEcvrfSettler({
    store,
    chain,
    clock: { now: () => w.now },
    limits: {
      maxSameFailures: 3,
      maxRebuildsAfterLanding: 1,
      retryDelayMs: 10_000,
      haltedCheckMs: 600_000,
      deferredClaimMs: 5_400_000,
      unsupportedCheckMs: 3_600_000,
    },
    report: (event) => w.events.push(event),
    drill: () => 7,
  });
  for (let i = 0; i < 12; i++) {
    await settler.advanceAll();
    w.pass(12);
  }
  expect(purposes(w)).toEqual(['refund', 'claim']);
  expect(w.read('ticket')).toMatchObject({ state: 'refunded', claimed: true });
  expect(w.events).toEqual([{ code: 'refund-drill', ticket: 'ticket', drill: 7 }]);
  expect((await store.load('ticket'))?.drill).toBe(7);
});

test('an unsupported queue head is read and reported once an hour', async () => {
  const { w, start, chain } = world();
  let count = 0;
  chain.readPurchase = async () => {
    count++;
    return { state: 'pending', unsupported: 'not-sol-payment', acceptedSlot: null };
  };
  const settler = start();
  for (let i = 0; i < 5; i++) await settler.advanceAll();
  expect(count).toBe(1);
  expect(w.events).toHaveLength(1);
  w.now += 3_600_000;
  await settler.advanceAll();
  expect(count).toBe(2);
});

test('an unreadable purchase transaction delays the settlement and never the refund', async () => {
  for (const recovers of [true, false]) {
    const { w, start, run, chain, store } = world();
    const { readAdmission } = chain;
    chain.readAdmission = async () => {
      throw new RpcFailure('transport');
    };
    const settler = start();
    await run(settler, 2);
    expect(w.builds).toEqual([]);
    // The ticket is saved, so its age and its refund no longer depend on the history.
    expect((await store.load('ticket'))?.admission).toBeNull();
    if (recovers) chain.readAdmission = readAdmission;
    await run(settler, 12);
    expect(purposes(w)).toEqual(recovers ? ['settle'] : ['refund', 'claim']);
  }
});

test('a purchase that must not be settled is reported once, refunded and claimed', async () => {
  const { w, start, run, chain } = world();
  chain.readAdmission = async (ticket) => ({
    admission: admissionOf(ticket),
    withheld: 'other-deployment',
  });
  await run(start(), 14);
  expect(purposes(w)).toEqual(['refund', 'claim']);
  expect(w.read('ticket')).toMatchObject({ state: 'refunded', claimed: true });
  expect(w.events).toEqual([{ code: 'withheld', ticket: 'ticket', reason: 'other-deployment' }]);
});

test('a worker that may not settle also stops repeating a saved settlement', async () => {
  const { w, start, chain, store } = world();
  w.faults.settle = ['ignore'];
  await start().advance('ticket');
  const paused = createEcvrfSettler({
    store,
    chain,
    clock: { now: () => w.now },
    limits: {
      maxSameFailures: 3,
      maxRebuildsAfterLanding: 1,
      retryDelayMs: 10_000,
      haltedCheckMs: 600_000,
      deferredClaimMs: 5_400_000,
      unsupportedCheckMs: 3_600_000,
    },
    report: () => {},
    canSettle: false,
  });
  w.pass(12);
  expect(await paused.advance('ticket')).toEqual({ status: 'waiting', for: 'deadline' });
  w.limited.add('finalizedBlockHeight');
  expect((await paused.advance('ticket')).status).toBe('unavailable');
  w.limited.clear();
  expect(signatures(w)).toEqual(['settle-1']);
  for (let i = 0; i < 12; i++) {
    await paused.advance('ticket');
    w.pass(12);
  }
  expect(purposes(w)).toEqual(['settle', 'refund', 'claim']);
});
