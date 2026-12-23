import { expect, test } from 'bun:test';
import type { DrawOutcome } from '../scripts/ecvrf-check';
import { newJob, type Purchase, type SettlementJob } from '../scripts/ecvrf-settlement';
import { RpcFailure, type PurchaseView, type SettlementProgress } from '../scripts/ecvrf-settler';
import fixtures from '../tests/fixtures/ecvrf-contract.json';
import { createPoolService, drillOf, utcDay, type ServiceEvent, type StateFile } from './service';
import { openSqliteHost } from './sqlite-host';
import { createPoolStore } from './store';

const fixed = fixtures.find(({ kind }) => kind === 'inventory')!;
const accepted = 1_000;
const pool = fixed.pool;
const start = 1_790_000_000;
const purchaseOf = (ticket: string, buyer = fixed.buyer): Purchase => ({
  ticket,
  pool,
  buyer,
  acceptedSlot: accepted,
  deadlineSlot: accepted + 96,
});
type Config = Parameters<typeof createPoolService>[0]['config'];
const normal: Config = { issues: [], resumeStop: '', manualStop: false, drill: null, dailyRequests: 5_000 };
const id = (n: number) => n.toString(16).padStart(32, '0');

function fixture() {
  const s = {
    now: start * 1_000,
    slot: accepted + 10,
    balance: 10_000_000,
    failure: null as null | RpcFailure,
    limited: false,
    rightPool: true,
    history: true,
    tickets: new Map<string, PurchaseView>(),
    events: [] as ServiceEvent[],
    files: [] as StateFile[],
    fileFails: false,
    outcomes: new Map<string, DrawOutcome>(),
    progress: new Map<string, SettlementProgress>(),
    resumed: [] as string[],
    alarm: null as number | null,
    reads: { balance: 0, slot: 0 },
    duringBalance: null as null | (() => void | Promise<void>),
    duringAlarm: null as null | (() => void),
    background: [] as Promise<void>[],
  };
  const store = createPoolStore(openSqliteHost());
  const read =
    <T>(value: () => T) =>
    async () => {
      if (s.failure) throw s.failure;
      return value();
    };
  /** Start the service on the same storage, as after an eviction or a deployment. */
  const boot = (config: Partial<Config> = {}) =>
    createPoolService({
      pool,
      store,
      clock: { now: () => s.now },
      alarm: {
        next: async () => s.alarm,
        async set(at) {
          s.alarm = at;
          s.duringAlarm?.();
        },
        clear: async () => void (s.alarm = null),
      },
      settler: {
        advanceAll: async () => s.progress,
        recover: async () => true,
        async resume(ticket) {
          s.resumed.push(ticket);
          const job = (await store.settlement.load(ticket))!;
          return store.settlement.save({ ...job, failures: {}, revision: job.revision + 1 });
        },
      },
      checkAll: async () => {},
      chain: {
        rightCluster: read(() => true),
        rightPool: read(() => s.rightPool),
        servesHistory: read(() => s.history),
        async readPurchase(ticket) {
          if (s.failure) throw s.failure;
          return s.tickets.get(ticket)!;
        },
        queueHead: read(() => null),
        finalizedSlot: read(() => {
          s.reads.slot++;
          return s.slot;
        }),
        async readOutcome(ticket) {
          if (s.failure) throw s.failure;
          return { outcome: s.outcomes.get(ticket)! };
        },
        async feePayerBalance() {
          await s.duringBalance?.();
          if (s.failure) throw s.failure;
          s.reads.balance++;
          return s.balance;
        },
      },
      sources: ['settle', 'check'],
      limited: () => s.limited,
      async writeState(state) {
        if (s.fileFails) throw new Error('https://r2.example/?token=hidden');
        s.files.push(state);
      },
      config: { ...normal, ...config },
      report: (event) => s.events.push(event),
      background: (work) => void s.background.push(work),
    });
  async function save(ticket: string, changes: Partial<SettlementJob> = {}) {
    const existing = await store.settlement.load(ticket);
    const job = existing ?? newJob(purchaseOf(ticket));
    const revision = existing ? existing.revision + 1 : 1;
    expect(await store.settlement.save({ ...job, ...changes, revision })).toBe(true);
  }
  const settle = async (ticket: string, slots: number) => {
    s.outcomes.set(ticket, {
      status: 'settled',
      signature: 'settle-1',
      slot: accepted + slots,
      slotHash: fixed.slotHash,
    });
    await save(ticket, { outcome: 'settled', finished: true });
  };
  const request = (n: number, seconds = 90) => ({
    pool,
    requestId: id(n),
    expiresAt: Math.floor(s.now / 1_000) + seconds,
  });
  const flush = () => Promise.all(s.background.splice(0));
  return { s, store, boot, save, settle, request, flush };
}

const stops = (events: ServiceEvent[]) => events.filter(({ code }) => code === 'stopped');

test('a settlement 73 slots after its purchase stops new reservations, and 72 only warns', async () => {
  for (const [slots, state, warned] of [
    [48, 'open', false],
    [49, 'open', true],
    [72, 'open', true],
    [73, 'stopped', false],
  ] as const) {
    const { s, boot, settle, request, flush } = fixture();
    const service = boot();
    await settle('ticket', slots);
    await service.wake();
    await flush();
    expect((await service.status(pool)).state).toBe(state);
    expect((await service.reserve(request(1))).state).toBe(state === 'open' ? 'reserved' : 'stopped');
    expect(s.events.some(({ code }) => code === 'slow-settlement')).toBe(warned);
    if (state === 'stopped') {
      expect(await service.status(pool)).toEqual({ state: 'stopped', since: start, reason: 'late' });
      const incident = { number: start, reason: 'late', since: start, ticket: 'ticket', slots: 73 };
      expect(stops(s.events)).toEqual([{ code: 'stopped', ...incident }] as ServiceEvent[]);
      expect(s.files.at(-1)).toMatchObject({ state: 'stopped', stops: [incident] });
    }
  }
});

test('one refund stops new reservations while accepted purchases continue', async () => {
  const { s, boot, save, request, store } = fixture();
  const service = boot();
  await save('refunded', { outcome: 'refunded' });
  await save('accepted');
  s.progress.set('accepted', { status: 'waiting', for: 'finality' });
  await service.wake();
  expect(await service.reserve(request(1))).toEqual({ state: 'stopped', since: start, reason: 'refunded' });
  expect(await store.settlement.unfinished()).toEqual(['refunded', 'accepted']);
  expect(s.alarm).toBe(s.now + 3_000);
});

test('a stop outlives a restart and ends only with its own number', async () => {
  const { s, boot, settle, request, flush } = fixture();
  await settle('late', 80);
  await boot().wake();
  s.now += 60_000;
  // Another process, another deployment with a wrong number, and one without a number.
  for (const resumeStop of ['', String(start + 1), '1', `${start}0`]) {
    const service = boot({ resumeStop });
    await service.wake();
    expect(await service.reserve(request(1))).toEqual({ state: 'stopped', since: start, reason: 'late' });
  }
  const resumed = boot({ resumeStop: String(start) });
  expect((await resumed.status(pool)).state).toBe('open');
  expect((await resumed.reserve(request(1))).state).toBe('reserved');
  expect(s.events).toContainEqual({ code: 'resumed', number: start });
  await resumed.wake();
  await flush();
  expect(s.files.at(-1)).toMatchObject({ state: 'open', stops: [] });

  // The same number stays configured and does not end the next stop.
  await settle('late again', 75);
  await resumed.wake();
  expect((await resumed.status(pool)).state).toBe('stopped');
  expect((await boot({ resumeStop: String(start) }).status(pool)).state).toBe('stopped');
});

test('a number that was latest at deployment does not end an incident found since', async () => {
  const { boot, settle } = fixture();
  const first = boot();
  await settle('one', 80);
  await first.wake();
  await settle('two', 90);
  const service = boot({ resumeStop: String(start) });
  // The pass applies the configuration before it finds the second incident.
  await first.wake();
  expect((await service.status(pool)).state).toBe('stopped');
  expect((await boot({ resumeStop: String(start + 1) }).status(pool)).state).toBe('open');
});

test('a transaction that failed too often stops the pool, and resuming lets the ticket continue', async () => {
  const { s, boot, save, store } = fixture();
  const failures = { refund: { reasons: { WaitForHead: 3 }, charged: 0, halted: 'WaitForHead' } };
  await save('stuck', { failures });
  s.progress.set('stuck', { status: 'stopped', purpose: 'refund', reason: 'WaitForHead' });
  const service = boot();
  await service.wake();
  await service.wake();
  expect(stops(s.events)).toHaveLength(1);
  expect(await service.status(pool)).toEqual({ state: 'stopped', since: start, reason: 'limit' });
  // Nothing can move without an operator, so the passes slow down.
  expect(s.alarm).toBe(s.now + 60_000);
  s.progress.clear();
  expect((await boot({ resumeStop: String(start) }).status(pool)).state).toBe('open');
  expect(s.resumed).toEqual(['stuck']);
  expect((await store.settlement.load('stuck'))?.failures).toEqual({});
});

test('an unconfirmed purchase keeps the pool open for 72 slots and then makes it unavailable', async () => {
  const { s, boot, save, request } = fixture();
  const service = boot();
  await save('pending');
  s.slot = accepted + 72;
  expect((await service.status(pool)).state).toBe('open');
  expect((await service.reserve(request(1))).state).toBe('reserved');
  s.slot++;
  expect((await service.status(pool)).state).toBe('unavailable');
  expect((await service.reserve(request(2))).state).toBe('unavailable');
});

test('a repeated reservation counts once and keeps the later expiry', async () => {
  const { s, boot, request, store } = fixture();
  s.balance = 329_600 + 30_000;
  const service = boot();
  expect(await service.reserve(request(1, 90))).toEqual({ state: 'reserved', expiresAt: start + 90 });
  expect(await service.reserve(request(1, 60))).toEqual({ state: 'reserved', expiresAt: start + 90 });
  expect(await service.reserve(request(1, 100))).toEqual({ state: 'reserved', expiresAt: start + 100 });
  expect(store.countReservations(start)).toBe(1);
  expect(store.number('watchUntil')).toBe((start + 100) * 1_000);
  expect((await service.reserve(request(2))).state).toBe('stopped');
});

test('an unused reservation ends 30 seconds after its quote expires', async () => {
  const { s, boot, request } = fixture();
  s.balance = 329_600 + 30_000;
  const service = boot();
  await service.reserve(request(1, 90));
  s.now += 119_000;
  expect(await service.reserve(request(2))).toMatchObject({ state: 'stopped', reason: 'funds' });
  s.now += 1_000;
  expect((await service.reserve(request(2))).state).toBe('reserved');
});

test('expired, distant, foreign and malformed reservations are refused without a read', async () => {
  const { s, boot, request, store } = fixture();
  const service = boot();
  expect((await service.reserve(request(1, 120))).state).toBe('reserved');
  const before = { ...s.reads };
  for (const input of [
    request(2, 0),
    request(2, -5),
    request(2, 121),
    { ...request(2), pool: fixed.buyer },
    { ...request(2), requestId: '' },
    { ...request(2), requestId: 'a'.repeat(31) },
    { ...request(2), requestId: 'a'.repeat(33) },
    { ...request(2), requestId: 'A'.repeat(32) },
    { ...request(2), requestId: 'g'.repeat(32) },
    { ...request(2), expiresAt: Number.NaN },
    null as never,
  ])
    expect(await service.reserve(input)).toEqual({ state: 'unavailable' });
  expect(await service.status(fixed.buyer)).toEqual({ state: 'unavailable' });
  expect(s.reads).toEqual(before);
  expect(store.countReservations(start)).toBe(1);
});

test('each open reservation and unsettled ticket needs 30,000 lamports more', async () => {
  const { s, boot, save, request } = fixture();
  const service = boot();
  await save('accepted');
  s.balance = 329_600 + 30_000 * 2 - 1;
  expect(await service.reserve(request(1))).toEqual({ state: 'stopped', since: start, reason: 'funds' });
  expect(s.events).toContainEqual({ code: 'low-balance', balance: 389_599, required: 389_600 });
  s.balance++;
  s.now += 5_000;
  expect((await service.reserve(request(1))).state).toBe('reserved');
  expect((await service.reserve(request(2))).state).toBe('stopped');
  s.balance += 30_000;
  expect((await service.reserve(request(2))).state).toBe('reserved');
  // Low funds are no incident, so nothing has to be resumed.
  expect(stops(s.events)).toEqual([]);
});

test('two reservations at once cannot share one balance', async () => {
  const { s, boot, request, store } = fixture();
  s.balance = 329_600 + 30_000;
  const service = boot();
  const states = await Promise.all([1, 2, 3].map(async (n) => (await service.reserve(request(n))).state));
  expect(states.toSorted()).toEqual(['reserved', 'stopped', 'stopped']);
  expect(store.countReservations(start)).toBe(1);
});

test('a reservation that a stop overtakes is refused', async () => {
  const { s, boot, save, request, store } = fixture();
  const service = boot();
  s.duringBalance = async () => {
    s.duringBalance = null;
    await save('refunded', { outcome: 'refunded' });
    await service.wake();
  };
  expect(await service.reserve(request(1))).toMatchObject({ state: 'stopped', reason: 'refunded' });
  expect(store.countReservations(start)).toBe(0);
});

test('a stop found while the reservation is being saved is returned', async () => {
  const { s, boot, store, request } = fixture();
  s.duringAlarm = () => {
    s.duringAlarm = null;
    store.addStop({ reason: 'late', ticket: 'ticket', slots: 80, now: start });
  };
  expect(await boot().reserve(request(1))).toEqual({ state: 'stopped', since: start, reason: 'late' });
});

test('an older number ends nothing once another incident is saved', () => {
  const { store } = fixture();
  const incident = { reason: 'late', ticket: 'ticket', slots: 80, now: start } as const;
  expect([store.addStop(incident).number, store.addStop(incident).number]).toEqual([start, start + 1]);
  expect(store.resume(start, start)).toBe(false);
  expect(store.activeStops()).toHaveLength(2);
  expect(store.resume(start + 1, start)).toBe(true);
  expect(store.activeStops()).toEqual([]);
});

test('an RPC that fails, times out or answers 429 makes the pool unavailable without a reservation', async () => {
  for (const reason of ['rateLimit', 'transport'] as const) {
    const { s, boot, request, store } = fixture();
    const service = boot();
    s.failure = new RpcFailure(reason);
    expect(await service.reserve(request(1))).toEqual({ state: 'unavailable' });
    expect(await service.status(pool)).toEqual({ state: 'unavailable' });
    expect(store.countReservations(start)).toBe(0);
    s.failure = null;
    s.limited = true;
    expect(await service.reserve(request(1))).toEqual({ state: 'unavailable' });
    expect(s.reads).toEqual({ balance: 0, slot: 0 });
    s.limited = false;
    expect((await service.reserve(request(1))).state).toBe('reserved');
    // Every reservation reads both again.
    expect((await service.reserve(request(2))).state).toBe('reserved');
    expect(s.reads).toEqual({ balance: 2, slot: 2 });
  }
});

test('a stop is reported even while the RPC is down', async () => {
  const { s, boot, settle } = fixture();
  await settle('late', 73);
  await boot().wake();
  s.failure = new RpcFailure('transport');
  expect((await boot().status(pool)).state).toBe('stopped');
});

test('the manual stop follows the configuration and leaves an automatic stop in place', async () => {
  const { s, boot, settle, request, flush } = fixture();
  const stopped = boot({ manualStop: true });
  expect(await stopped.reserve(request(1))).toEqual({ state: 'stopped', since: start, reason: 'limit' });
  await stopped.kick();
  await flush();
  expect(s.files.at(-1)).toMatchObject({ state: 'stopped', manualStopSince: start, stops: [] });
  s.now += 60_000;
  expect(await boot({ manualStop: true }).status(pool)).toMatchObject({ since: start });
  await settle('late', 73);
  await stopped.wake();
  const open = boot();
  expect(await open.status(pool)).toEqual({ state: 'stopped', since: start + 60, reason: 'late' });
  expect(s.events.map(({ code }) => code).filter((code) => code.startsWith('manual'))).toEqual([
    'manual-stop',
    'manual-stop-ended',
  ]);
  const resumed = boot({ resumeStop: String(start + 60) });
  expect((await resumed.status(pool)).state).toBe('open');
  await resumed.wake();
  await flush();
  expect(s.files.at(-1)).toMatchObject({ state: 'open', manualStopSince: null });
});

test('a drill withholds the first later purchase of its buyer, once per number', async () => {
  const { s, store, boot } = fixture();
  const drill = { number: 1, buyer: fixed.buyer };
  await boot({ drill }).status(pool);
  const later = (ticket: string, buyer?: string, slot = s.slot + 1) => ({
    ...purchaseOf(ticket, buyer),
    acceptedSlot: slot,
  });
  expect(drillOf(store, null, later('a'))).toBeNull();
  expect(drillOf(store, drill, later('a', fixed.pool))).toBeNull();
  expect(drillOf(store, drill, later('a', fixed.buyer, s.slot))).toBeNull();
  expect(drillOf(store, drill, later('a'))).toBe(1);
  // Two workers can pick two purchases, and only one of them is saved as the drill.
  expect(await store.settlement.save(newJob(later('a'), 1))).toBe(true);
  expect(await store.settlement.save(newJob(later('b'), 1))).toBe(false);
  expect(await store.settlement.load('b')).toBeNull();
  s.slot += 50;
  await boot({ drill }).status(pool);
  expect(drillOf(store, drill, later('b'))).toBeNull();
  await boot({ drill: { ...drill, number: 2 } }).status(pool);
  expect(drillOf(store, { ...drill, number: 2 }, later('b'))).toBe(2);
});

test('a failed state file is written again and its error is not repeated', async () => {
  const { s, boot, settle, flush } = fixture();
  s.fileFails = true;
  await settle('late', 73);
  const service = boot();
  await service.wake();
  await flush();
  expect(s.events).toContainEqual({ code: 'state-file-unavailable', reason: 'unexpected' });
  expect(JSON.stringify(s.events)).not.toContain('hidden');
  s.fileFails = false;
  await service.wake();
  await flush();
  expect(s.files).toHaveLength(1);
});

const today = utcDay(start * 1_000);
const midnight = (today + 1) * 86_400;

test('the last purchase that fits into the requests of the day is reserved, and the next is not', async () => {
  for (const [used, state] of [
    [4_799, 'reserved'],
    [4_800, 'reserved'],
    [4_801, 'stopped'],
    [5_000, 'stopped'],
    [9_000, 'stopped'],
  ] as const) {
    const { s, store, boot, request, flush } = fixture();
    for (let i = 0; i < used; i++) store.countRequest('settle', today);
    const service = boot();
    const reads = { ...s.reads };
    expect((await service.reserve(request(1))).state).toBe(state);
    if (state === 'reserved') continue;
    // The refusal itself sends nothing.
    expect(s.reads).toEqual(reads);
    expect(await service.status(pool)).toEqual({ state: 'stopped', since: start, reason: 'limit' });
    await service.kick();
    await flush();
    expect(s.files.at(-1)).toMatchObject({ state: 'stopped', requestLimitSince: start, stops: [] });
    expect(s.events).toEqual([{ code: 'request-limit', requests: { settle: used, check: 0 }, limit: 5_000 }]);
  }
});

test('open reservations and purchases keep their share of the requests', async () => {
  const { store, boot, save, request } = fixture();
  for (let i = 0; i < 4_401; i++) store.countRequest('settle', today);
  await save('accepted');
  const service = boot();
  expect((await service.reserve(request(1))).state).toBe('reserved');
  // A repeated call is the same purchase, and another one no longer fits.
  expect((await service.reserve(request(1))).state).toBe('reserved');
  expect((await service.reserve(request(2))).state).toBe('stopped');
});

test('accepted purchases continue past the limit, and midnight UTC opens the pool', async () => {
  const { s, store, boot, save, request, flush } = fixture();
  s.now = (midnight - 10) * 1_000;
  for (let i = 0; i < 6_000; i++) store.countRequest('settle', today);
  await save('accepted');
  s.progress.set('accepted', { status: 'sent', purpose: 'refund', signature: 'refund-1' });
  const service = boot();
  await service.wake();
  expect(s.alarm).toBe(s.now + 3_000);
  store.countRequest('settle', today);
  // The count is saved, so a restart does not reset it.
  expect(await boot().reserve(request(1))).toMatchObject({ state: 'stopped', reason: 'limit' });
  expect(store.requests('settle', today)).toBe(6_001);
  s.now = midnight * 1_000 - 1;
  expect((await boot().status(pool)).state).toBe('stopped');
  s.now = midnight * 1_000;
  expect((await boot().reserve(request(1))).state).toBe('reserved');
  await service.wake();
  await flush();
  expect(s.files.at(-1)).toMatchObject({ state: 'open', requestLimitSince: null });
  store.countRequest('settle', today + 1);
  expect([store.requests('settle', today), store.requests('settle', today + 1)]).toEqual([0, 1]);
});

test('a numbered stop stays when the requests of a new day are available', async () => {
  const { s, store, boot, settle } = fixture();
  for (let i = 0; i < 5_000; i++) store.countRequest('settle', today);
  await settle('late', 80);
  await boot().wake();
  s.now = midnight * 1_000;
  expect(await boot().status(pool)).toEqual({ state: 'stopped', since: start, reason: 'late' });
});

test('each RPC has its own count, and a checking RPC stops only at the limit itself', async () => {
  const { store, boot, request } = fixture();
  for (let i = 0; i < 4_999; i++) store.countRequest('check', today);
  const service = boot();
  expect((await service.reserve(request(1))).state).toBe('reserved');
  store.countRequest('check', today);
  expect((await service.reserve(request(2))).state).toBe('stopped');
  expect(store.requests('settle', today)).toBe(0);
});

test('the daily budget drops the priority fee and starts again the next day', () => {
  const { store } = fixture();
  expect([1, 2, 3].map(() => store.spendPriorityFee(20_000, 400, 1_000))).toEqual([true, true, false]);
  expect(store.spendPriorityFee(20_000, 200, 1_000)).toBe(true);
  expect(store.spendPriorityFee(20_001, 1_000, 1_000)).toBe(true);
  expect(store.spendPriorityFee(20_001, 1, 1_000)).toBe(false);
});

test('a saved job is replaced only from its own revision', async () => {
  const { store } = fixture();
  const job = newJob(purchaseOf('ticket'));
  expect(await store.settlement.save({ ...job, revision: 2 })).toBe(false);
  expect(await store.settlement.save(job)).toBe(true);
  expect(await store.settlement.save(job)).toBe(false);
  expect(await store.settlement.save({ ...job, revision: 2, retryAt: 5 })).toBe(true);
  expect((await store.settlement.load('ticket'))?.retryAt).toBe(5);
});

test('a wrong setting refuses reservations, but a stop is still named', async () => {
  const { s, store, boot, settle, request } = fixture();
  const service = boot({ issues: ['MANUAL_STOP'], manualStop: null });
  expect(await service.reserve(request(1))).toEqual({ state: 'unavailable' });
  expect(await service.status(pool)).toEqual({ state: 'unavailable' });
  expect(s.reads).toEqual({ balance: 0, slot: 0 });
  expect(store.countReservations(start)).toBe(0);
  await settle('late', 80);
  await service.wake();
  expect(await service.status(pool)).toMatchObject({ state: 'stopped', reason: 'late' });
});

test('a typo in the manual stop does not end one that is active', async () => {
  const { boot, store } = fixture();
  await boot({ manualStop: true }).status(pool);
  await boot({ issues: ['MANUAL_STOP'], manualStop: null }).status(pool);
  expect(store.number('manualSince')).toBe(start);
});

test('a pool that registered another deployment or key takes no reservation', async () => {
  const { s, boot, request, store } = fixture();
  s.rightPool = false;
  const service = boot();
  expect(await service.reserve(request(1))).toEqual({ state: 'unavailable' });
  expect(s.events).toContainEqual({ code: 'wrong-pool-config' });
  expect(store.countReservations(start)).toBe(0);
  s.rightPool = true;
  expect((await service.reserve(request(1))).state).toBe('reserved');
});

test('an RPC without transaction history takes no reservation until it serves one', async () => {
  const { s, boot, request, store } = fixture();
  s.history = false;
  const service = boot();
  expect(await service.status(pool)).toEqual({ state: 'unavailable' });
  expect(await service.reserve(request(1))).toEqual({ state: 'unavailable' });
  expect(s.events).toContainEqual({ code: 'no-history' });
  expect(store.countReservations(start)).toBe(0);
  s.history = true;
  expect((await service.reserve(request(1))).state).toBe('reserved');
});

test('a pending ticket without a job closes the pool after 72 slots, and its refund stops it', async () => {
  for (const [status, first] of [
    [{ status: 'unsupported', reason: 'not-sol-payment', acceptedSlot: accepted }, accepted],
    // Nothing is known about an unreadable ticket, so its age starts when it is first seen.
    [{ status: 'unavailable', reason: 'transport' }, accepted + 10],
  ] as const) {
    const { s, boot, request, store } = fixture();
    s.progress.set('head', status);
    const service = boot();
    await service.wake();
    s.slot = first + 72;
    expect((await service.reserve(request(1))).state).toBe('reserved');
    s.slot++;
    expect((await service.status(pool)).state).toBe('unavailable');
    expect((await boot().reserve(request(2))).state).toBe('unavailable');

    s.progress.clear();
    const view = { unsupported: 'not-sol-payment', acceptedSlot: accepted };
    // The queue was unreadable in one pass, and the ticket is still there.
    s.tickets.set('head', { state: 'pending', ...view });
    await service.wake();
    expect(store.unsaved()).toEqual(['head']);
    s.tickets.set('head', { state: 'refunded', ...view });
    await service.wake();
    expect(store.unsaved()).toEqual([]);
    expect(await service.status(pool)).toMatchObject({ state: 'stopped', reason: 'refunded' });
    expect(stops(s.events)).toHaveLength(1);
  }
});

test('a ticket that gets its job is no longer followed on its own', async () => {
  const { s, boot, save, store } = fixture();
  s.progress.set('head', { status: 'unavailable', reason: 'transport' });
  const service = boot();
  await service.wake();
  expect(store.countUnfinished()).toBe(1);
  await save('head');
  await service.wake();
  expect(store.unsaved()).toEqual([]);
  expect(store.countUnfinished()).toBe(1);
});

test('a stopped settlement keeps three seconds, and a record alone waits a minute', async () => {
  const { s, boot, save, settle } = fixture();
  await save('stuck');
  s.progress.set('stuck', { status: 'stopped', purpose: 'settle', reason: 'WrongAsset' });
  const service = boot();
  await service.wake();
  expect(s.alarm).toBe(s.now + 3_000);
  s.progress.clear();
  await save('stuck', { outcome: 'settled', finished: true });
  await settle('stuck', 20);
  await service.wake();
  expect(s.alarm).toBe(s.now + 60_000);
});
