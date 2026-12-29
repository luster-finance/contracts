import { expect, test } from 'bun:test';
import type { DrawOutcome } from '../scripts/ecvrf-check';
import { newJob, type Purchase, type SettlementJob } from '../scripts/ecvrf-settlement';
import { RpcFailure, type PurchaseView, type SettlementProgress } from '../scripts/ecvrf-settler';
import fixtures from '../tests/fixtures/ecvrf-contract.json';
import type { FeedState } from './feed';
import {
  requiredBalance,
  REQUESTS_PER_PURCHASE,
  WINNER_REQUESTS_PER_DAY,
  WINNER_REQUESTS_PER_PASS,
  winnerRequestsFit,
} from './guard';
import {
  createPoolService,
  drillOf,
  utcDay,
  type ServiceEvent,
  type StateFile,
  type WinnerRun,
} from './service';
import { openSqliteHost } from './sqlite-host';
import { createPoolStore, PUBLISH_OVERDUE_MS, type Closing } from './store';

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
const normal: Config = {
  fingerprint: 1,
  issues: [],
  resumeStop: '',
  manualStop: false,
  drill: null,
  dailyRequests: 5_000,
};
const id = (n: number) => n.toString(16).padStart(32, '0');

type ServicePorts = Parameters<typeof createPoolService>[0];

function fixture(closing?: Closing) {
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
    head: null as string | null,
    reads: { balance: 0, slot: 0, target: 0, head: 0, outcome: 0 },
    /** RPC requests of the calls below. The history takes two. */
    requests: 0,
    recoveries: 0,
    passes: 0,
    /** The queue head that each pass handed over. */
    heads: [] as (string | null | undefined)[],
    recovered: true,
    duringBalance: null as null | (() => void | Promise<void>),
    duringAlarm: null as null | (() => void),
    duringRecover: null as null | (() => Promise<void>),
    duringPass: null as null | (() => Promise<void>),
    background: [] as Promise<void>[],
    feed: null as null | (Omit<NonNullable<FeedState>, 'until'> & { until?: number }),
    feedTickets: new Map<string, number>(),
    feedLostAt: 0,
    feedOpens: 0,
  };
  const host = openSqliteHost();
  const store = createPoolStore(host, closing);
  const read =
    <T>(value: () => T) =>
    async () => {
      s.requests++;
      if (s.failure) throw s.failure;
      return value();
    };
  /** Start the service on the same storage, as after an eviction or a deployment. */
  const boot = (
    config: Partial<Config> = {},
    claims?: ServicePorts['claims'],
    returns?: ServicePorts['returns'],
  ) =>
    createPoolService({
      pool,
      store,
      clock: { now: () => s.now },
      claims,
      returns,
      alarm: {
        next: async () => s.alarm,
        async set(at) {
          s.alarm = at;
          s.duringAlarm?.();
        },
        clear: async () => void (s.alarm = null),
      },
      settler: {
        async advanceAll(head) {
          s.passes++;
          s.heads.push(head);
          await s.duringPass?.();
          return s.progress;
        },
        async recover() {
          s.recoveries++;
          await s.duringRecover?.();
          return s.recovered;
        },
        async resume(ticket) {
          s.resumed.push(ticket);
          const job = (await store.settlement.load(ticket))!;
          return store.settlement.save({ ...job, failures: {}, revision: job.revision + 1 });
        },
      },
      checkAll: async () => {},
      chain: {
        rightCluster: read(() => {
          s.reads.target++;
          return true;
        }),
        rightPool: read(() => s.rightPool),
        servesHistory: read(() => {
          s.requests++;
          return s.history;
        }),
        async readPurchase(ticket) {
          if (s.failure) throw s.failure;
          return s.tickets.get(ticket)!;
        },
        queueHead: read(() => {
          s.reads.head++;
          return s.head;
        }),
        finalizedSlot: read(() => {
          s.reads.slot++;
          return s.slot;
        }),
        async readOutcome(ticket) {
          s.reads.outcome++;
          if (s.failure) throw s.failure;
          return { outcome: s.outcomes.get(ticket)! };
        },
        async feePayerBalance() {
          s.requests++;
          await s.duringBalance?.();
          if (s.failure) throw s.failure;
          s.reads.balance++;
          return s.balance;
        },
      },
      feed: {
        open: () => void s.feedOpens++,
        state: () => s.feed && { until: s.feed.since + 12_000, ...s.feed },
        pending: () => ({ tickets: s.feedTickets, accountUntil: 0 }),
        acknowledge: (ticket) => void s.feedTickets.delete(ticket),
        reconcileAccount: () => undefined,
        lostAt: () => s.feedLostAt,
        distrust: () => void (s.feed = null),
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
  return { s, host, store, boot, save, settle, request, flush };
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

test('RESUME_STOP keeps a buyer-rent refund deferred without another stop', async () => {
  const { s, store, boot, save, request, flush } = fixture();
  const retried: string[] = [];
  const claims = {
    advance: async () => undefined,
    advanceRefund: async (ticket: string) => {
      retried.push(ticket);
      return { status: 'waiting', for: 'retry' } as const;
    },
    recover: async () => true,
    feeLamports: 5_000,
  };
  await save('buyer-rent', { outcome: 'refunded', claimState: 'deferred_zero_balance' });
  const initial = boot({}, claims);
  await initial.wake();
  await flush();
  expect(await initial.status(pool)).toEqual({ state: 'stopped', reason: 'refunded', since: start });
  const resumed = boot({ resumeStop: String(start) }, claims);
  s.now += 10_000;
  await resumed.wake();
  await flush();
  expect((await resumed.reserve(request(1))).state).toBe('reserved');
  expect(retried).toEqual(['buyer-rent', 'buyer-rent']);
  expect(await store.settlement.load('buyer-rent')).toMatchObject({
    outcome: 'refunded',
    claimState: 'deferred_zero_balance',
  });
  expect(stops(s.events)).toHaveLength(1);
});

test('claims overdue for 48 hours alert once per UTC day without closing admission', async () => {
  const { s, store, boot, save, request, flush } = fixture();
  const day = 86_400_000;
  s.now = (utcDay(s.now) + 1) * day + day / 2;
  const firstSeen = s.now;
  await save('old', { outcome: 'settled', claimState: 'pending', finished: true });
  const attempts: string[] = [];
  const claims = {
    async advance(ticket: string) {
      attempts.push(ticket);
      return { status: 'unavailable', reason: 'transport' } as const;
    },
    advanceRefund: async () => ({ status: 'refunded' }) as const,
    recover: async () => true,
    feeLamports: 5_000,
  };
  const service = boot({ dailyRequests: 10_000 }, claims);
  await service.kick();
  expect((await service.reserve(request(1))).state).toBe('reserved');
  for (const t of [
    firstSeen,
    firstSeen + 2 * day,
    firstSeen + 2 * day + 1,
    firstSeen + 2 * day + 300_001,
    firstSeen + 3 * day,
  ]) {
    s.now = t;
    await service.wake();
    await flush();
  }
  const overdue = s.events.filter(({ code }) => code === 'winner-claims-overdue');
  expect(overdue).toEqual(Array(2).fill({ code: 'winner-claims-overdue', count: 1, oldestAt: firstSeen }));
  // The second failure waits for ten minutes, so the alert after five comes without a read.
  expect(attempts).toEqual(['old', 'old', 'old']);
  expect(store.countUnfinished()).toBe(0);
  expect((await service.reserve(request(2))).state).toBe('reserved');
  expect(stops(s.events)).toEqual([]);
});

test('refunds still run at the winner cap and the oldest win gets the next day’s fee headroom', async () => {
  const { s, store, boot, save, flush } = fixture();
  const day = 86_400_000;
  s.now = (utcDay(s.now) + 1) * day + day / 2;
  for (let i = 0; i < WINNER_REQUESTS_PER_DAY; i++) store.countWinnerRequest('settle', utcDay(s.now));
  await save('second', {
    outcome: 'settled',
    finished: true,
    claimState: 'pending',
    purchase: purchaseOf('second'),
  });
  await save('first', {
    outcome: 'settled',
    finished: true,
    claimState: 'pending',
    purchase: { ...purchaseOf('first'), acceptedSlot: accepted - 96 },
  });
  await save('refund', { outcome: 'refunded', claimState: 'deferred_zero_balance' });
  const attempted: string[] = [];
  const service = boot(
    { dailyRequests: 10_000 },
    {
      async advance(ticket, run) {
        attempted.push(ticket);
        const held = requiredBalance({ reservations: Infinity, unfinished: 1 });
        expect(run.maySend(held + 4_999)).toBe(false);
        expect(run.maySend(held + 5_000)).toBe(true);
        return { status: 'waiting', for: 'finality' };
      },
      async advanceRefund(ticket) {
        attempted.push(ticket);
        return { status: 'waiting', for: 'retry' };
      },
      recover: async () => true,
      feeLamports: 5_000,
    },
  );
  await service.wake();
  await flush();
  expect(attempted).toEqual(['refund']);
  s.now += day;
  await service.wake();
  await flush();
  expect(attempted).toEqual(['refund', 'refund', 'first']);
});

/** Claims of winners at noon UTC, when an unused day leaves room for them. */
async function winners(tickets: string[]) {
  const f = fixture();
  const day = 86_400_000;
  f.s.now = (utcDay(f.s.now) + 1) * day + day / 2;
  f.store.setNumber('winnerScannedAt', f.s.now / 1_000);
  for (const ticket of tickets) {
    await f.save(ticket, { outcome: 'settled', finished: true, claimState: 'pending' });
    f.store.markJudged(ticket);
    await f.store.checks.markPublished(ticket);
  }
  const claims = {
    advance: async (_ticket: string, _run: WinnerRun): Promise<SettlementProgress | undefined> => undefined,
    advanceRefund: async () => ({ status: 'waiting', for: 'retry' }) as const,
    recover: async (_run: WinnerRun) => true,
    feeLamports: 5_000,
  };
  /** Wake at every alarm for so many hours. */
  async function follow(service: ReturnType<typeof f.boot>, hours: number) {
    for (const end = f.s.now + hours * 3_600_000; f.s.alarm !== null && f.s.alarm <= end;) {
      f.s.now = Math.max(f.s.now + 1, f.s.alarm);
      await service.wake();
      await f.flush();
    }
  }
  return { ...f, claims, follow, start: () => f.boot({ dailyRequests: 10_000 }, claims) };
}

test('a claim that never answers holds back neither settlements nor refunds', async () => {
  const { s, store, save, request, claims, start } = await winners(['slow']);
  claims.advance = () => new Promise(() => {});
  const refunds: string[] = [];
  Object.assign(claims, {
    async advanceRefund(ticket: string) {
      refunds.push(ticket);
      return { status: 'waiting', for: 'retry' };
    },
  });
  const service = start();
  expect((await service.reserve(request(1))).state).toBe('reserved');
  await service.wake();
  await save('bought');
  await save('unpaid', { outcome: 'refunded', claimState: 'deferred_zero_balance' });
  store.markJudged('unpaid');
  s.progress.set('bought', { status: 'waiting', for: 'finality' });
  for (let pass = 1; pass <= 3; pass++) {
    s.now += 3_000;
    await service.wake();
    expect(s.passes).toBe(pass);
    expect(s.alarm).toBeLessThanOrEqual(s.now + 3_000);
  }
  expect(refunds[0]).toBe('unpaid');
});

test.each([
  ['nothing', 0, 0],
  ['an unpaid refund', 1, 0],
  ['an unpaid refund and a purchase', 1, 1],
] as const)(
  'a claim leaves the requests of reservations, of the rest of the day and of %s',
  async (_name, refunds, purchases) => {
    // Half of 9,847 is left at noon, 2,750 belong to reservations, 200 to each ticket and 8 to this pass.
    const most = 10_000 - 2_750 - 200 * (refunds + purchases) - 4_924 - 8;
    for (const [used, sent] of [
      [most, ['win']],
      [most + 1, []],
    ] as const) {
      const { s, store, save, request, flush, claims, start } = await winners(['win']);
      if (refunds) await save('refund', { outcome: 'refunded', claimState: 'deferred_zero_balance' });
      if (refunds) store.markJudged('refund');
      if (purchases) {
        await save('bought');
        s.progress.set('bought', { status: 'waiting', for: 'finality' });
      }
      store.reserve(request(1).requestId, request(1).expiresAt);
      const day = utcDay(s.now);
      for (let i = 0; i < used; i++) store.countRequest('settle', day);
      const attempted: string[] = [];
      claims.advance = async (ticket) => {
        attempted.push(ticket);
        return undefined;
      };
      await start().wake();
      await flush();
      expect(attempted).toEqual([...sent]);
    }
  },
);

test('an RPC that fails for two hours leaves most requests of the day to the wins', async () => {
  const { s, store, claims, follow, start } = await winners(['win']);
  claims.advance = async (_ticket, run) => {
    for (let i = 0; i < 3; i++) run.request();
    return { status: 'unavailable', reason: 'transport' };
  };
  const service = start();
  await service.kick();
  await follow(service, 2);
  expect(store.winnerRequests(utcDay(s.now))).toBeLessThan(90);
});

test.each<[string, SettlementProgress]>([
  ['is not sent yet', { status: 'unavailable', reason: 'transport' }],
  ['is sent again', { status: 'unconfirmed', purpose: 'claim', signature: 'claim-1', unread: true }],
])('a refund that %s keeps to its requests while the RPC fails for two hours', async (_name, failed) => {
  const { s, store, save, follow, claims, start } = await winners([]);
  await save('refund', { outcome: 'refunded', claimState: 'deferred_zero_balance' });
  store.markJudged('refund');
  await store.checks.markPublished('refund');
  const tries: number[] = [];
  let answers = false;
  Object.assign(claims, {
    async advanceRefund() {
      tries.push(s.now);
      return answers ? { status: 'sent', purpose: 'claim', signature: 'claim-1' } : failed;
    },
  });
  const service = start();
  await service.kick();
  await follow(service, 2);
  expect(tries.length).toBeGreaterThan(1);
  // One try makes at most 11 requests.
  expect(tries.length * 11).toBeLessThanOrEqual(REQUESTS_PER_PURCHASE);
  answers = true;
  tries.length = 0;
  const recovered = s.now;
  await follow(service, 1.5);
  expect(tries[0] - recovered).toBeLessThanOrEqual(90 * 60_000);
  // A transaction that was sent is followed as closely as before.
  expect(tries[1] - tries[0]).toBe(3_000);
});

test.each([
  ['cannot be read', false],
  ['cannot be read since it was sent', true],
] as const)('one win that %s does not hold back the others', async (_name, wasSent) => {
  const { s, store, save, follow, claims, start } = await winners(['first', 'second', 'third']);
  if (wasSent) {
    await save('first', { attempt: { purpose: 'claim', signature: 'claim-1' } as SettlementJob['attempt'] });
    expect(store.reserveWinnerFee('first', 'claim-1')).toBe(true);
  }
  const paid: string[] = [];
  let tries = 0;
  const held = requiredBalance({ reservations: Infinity, unfinished: 0 }) + 5_000;
  claims.advance = async (ticket, run) => {
    run.request();
    if (ticket === 'first') {
      tries++;
      return wasSent
        ? { status: 'sent', purpose: 'claim', signature: 'claim-1', unread: true }
        : { status: 'unavailable', reason: 'format' };
    }
    // The fee that the first one may still owe stays covered.
    if (wasSent && ticket === 'third') expect(run.maySend(held + 4_999)).toBe(false);
    expect(run.maySend(held + (wasSent ? 5_000 : 0))).toBe(true);
    const job = (await store.settlement.load(ticket))!;
    await store.settlement.save({ ...job, claimState: 'done', revision: job.revision + 1 });
    paid.push(ticket);
    return { status: 'settled' };
  };
  const service = start();
  await service.kick();
  await follow(service, 0.5);
  expect(paid).toEqual(['second', 'third']);
  await follow(service, 11);
  expect(tries).toBeLessThan(12);
  expect(store.winnerRequests(utcDay(s.now))).toBeLessThan(20);
});

test('eighteen old wins that cannot be read hold back a later one for less than two hours', async () => {
  const unreadable = Array.from({ length: 18 }, (_, i) => `old${i}`);
  const { s, store, follow, claims, start } = await winners([...unreadable, 'readable']);
  const begin = s.now;
  let paidAfter = Infinity;
  claims.advance = async (ticket, run) => {
    run.request();
    if (ticket !== 'readable') return { status: 'unavailable', reason: 'format' };
    const job = (await store.settlement.load(ticket))!;
    await store.settlement.save({ ...job, claimState: 'done', revision: job.revision + 1 });
    paidAfter = s.now - begin;
    return { status: 'settled' };
  };
  const service = start();
  await service.kick();
  await follow(service, 11);
  expect(paidAfter).toBeLessThanOrEqual(2 * 3_600_000);
});

test('the oldest refund that is due goes first, also after a failed read', async () => {
  const { s, store, save } = await winners([]);
  for (const ticket of ['older', 'newer'])
    await save(ticket, { outcome: 'refunded', claimState: 'deferred_zero_balance' });
  store.backOffClaim('older', s.now, { first: 1, longest: 1 });
  expect(store.nextDueClaim(s.now, 'deferred_zero_balance')).toBe('newer');
  expect(store.nextDueClaim(s.now + 1, 'deferred_zero_balance')).toBe('older');
});

const unavailable = { status: 'unavailable', reason: 'transport' } as const;
const gaps = (times: number[]) => times.slice(1).map((time, i) => (time - times[i]) / 60_000);

test('an RPC that fails for every win makes all of them wait for five minutes', async () => {
  const { s, follow, claims, start } = await winners(['first', 'second', 'third']);
  const tried: string[] = [];
  const times: number[] = [];
  claims.advance = async (ticket) => {
    tried.push(ticket);
    times.push(s.now);
    return unavailable;
  };
  const service = start();
  await service.kick();
  await follow(service, 0.2);
  expect(tried).toEqual(['first', 'second', 'third']);
  expect(gaps(times)).toEqual([5, 5]);
});

test('a win that cannot be read waits up to 90 minutes, and for five again once it was read', async () => {
  const { s, follow, claims, start } = await winners(['win']);
  const times: number[] = [];
  claims.advance = async () => {
    times.push(s.now);
    // The ninth try reads the ticket.
    return times.length === 9 ? { status: 'waiting', for: 'finality' } : unavailable;
  };
  const service = start();
  await service.kick();
  await follow(service, 8);
  expect(gaps(times).slice(0, 10)).toEqual([5, 10, 20, 40, 80, 90, 90, 90, 0.25, 5]);
});

test.each<[string, number, (run: WinnerRun) => SettlementProgress]>([
  [
    'requests',
    5,
    (run) => {
      expect(() => {
        for (let i = 0; i <= WINNER_REQUESTS_PER_PASS; i++) run.request();
      }).toThrow();
      return unavailable;
    },
  ],
  [
    'balance',
    60,
    (run) => {
      expect(run.maySend(0)).toBe(false);
      return { status: 'unconfirmed', purpose: 'claim', signature: 'claim-1', unread: true };
    },
  ],
])('a pass that ends for lack of %s leaves the wait of its win as it was', async (_name, pause, end) => {
  const { s, follow, claims, start } = await winners(['win']);
  const times: number[] = [];
  claims.advance = async (_ticket, run) => {
    times.push(s.now);
    return times.length === 3 ? end(run) : unavailable;
  };
  const service = start();
  await service.kick();
  await follow(service, 3);
  // Two failed reads, the pass that ended early, and the third failed read.
  expect(gaps(times).slice(0, 4)).toEqual([5, 10, pause, 20]);
});

test('a claim that is sent again reserves its own fee once', async () => {
  const { store, save, flush, claims, start } = await winners(['win']);
  await save('win', { attempt: { purpose: 'claim', signature: 'claim-1' } as SettlementJob['attempt'] });
  expect(store.reserveWinnerFee('win', 'claim-1')).toBe(true);
  const held = requiredBalance({ reservations: Infinity, unfinished: 0 }) + 5_000;
  const sent: boolean[] = [];
  claims.advance = async (_ticket, run) => {
    sent.push(run.maySend(held, 'claim-1'), run.maySend(held - 1, 'claim-1'));
    return undefined;
  };
  await start().wake();
  await flush();
  expect(sent).toEqual([true, false]);
});

test('winners wait until 6:21 UTC on a day without any request, and longer after some', () => {
  const at = (hours: number, minutes: number) => (hours * 60 + minutes) * 60_000;
  const first = (used: number) => {
    for (let minute = 0; ; minute++)
      if (winnerRequestsFit(used, 0, WINNER_REQUESTS_PER_PASS, 10_000, 0, at(0, minute)))
        return at(0, minute);
  };
  // The times of docs/SETTLER.md.
  expect([0, 1_000, 2_000].map(first)).toEqual([at(6, 21), at(8, 48), at(11, 14)]);
});

test('a claim that meets a purchase pass waits for 15 seconds', async () => {
  const { s, flush, claims, request, start } = await winners(['win']);
  let send = () => {};
  const sent: boolean[] = [];
  claims.advance = async (_ticket, run) => {
    await new Promise<void>((resolve) => (send = resolve));
    sent.push(run.maySend(10_000_000));
    return undefined;
  };
  const service = start();
  await service.reserve(request(1));
  s.now = s.alarm!;
  await service.wake();
  // The next pass reads the pool when the claim is ready to send.
  s.duringAlarm = () => send();
  s.now += 3_000;
  await service.wake();
  await flush();
  expect(sent).toEqual([false]);
  s.duringAlarm = null;
  s.now += 15_000;
  await service.wake();
  send();
  await flush();
  expect(sent).toEqual([false, true]);
});

test('one win at a time may owe a fee, and a refund does not wait for it', async () => {
  const { s, store, save, flush, claims, start } = await winners(['first', 'second']);
  const attempt = { purpose: 'claim', signature: 'claim-1' } as SettlementJob['attempt'];
  await save('first', { attempt });
  const attempted: string[] = [];
  claims.advance = async (ticket, run) => {
    attempted.push(ticket);
    if (ticket === 'first' && attempted.length === 1) expect(run.maySend(10_000_000, 'claim-1')).toBe(true);
    return undefined;
  };
  const service = start();
  await service.wake();
  await flush();
  s.now += 5_000;
  await save('refund', { outcome: 'refunded', claimState: 'deferred_zero_balance' });
  expect(store.nextDueClaim(s.now, 'pending')).toBeUndefined();
  expect(store.nextDueClaim(s.now, 'deferred_zero_balance')).toBe('refund');
  expect(store.pendingWinnerFees()).toBe(1);
  s.now += 10_000;
  await service.wake();
  await flush();
  // The transaction is over, paid or not.
  await save('first', { attempt: null, retryAt: s.now + 60_000 });
  await service.wake();
  await flush();
  expect(attempted).toEqual(['first', 'first', 'second']);
  expect(store.pendingWinnerFees()).toBe(0);
});

test('a balance that is too low is read again every hour, so a top-up still finds requests', async () => {
  const { s, store, claims, follow, start } = await winners(['old', 'older']);
  const held = requiredBalance({ reservations: Infinity, unfinished: 0 }) + 5_000;
  let balance = held - 1;
  const paid: string[] = [];
  claims.advance = async (ticket, run) => {
    for (let i = 0; i < 4; i++) run.request();
    if (!run.maySend(balance)) return undefined;
    paid.push(ticket);
    const job = (await store.settlement.load(ticket))!;
    await store.settlement.save({ ...job, claimState: 'done', revision: job.revision + 1 });
    return { status: 'settled' };
  };
  const service = start();
  await service.kick();
  await follow(service, 11);
  expect(paid).toEqual([]);
  expect(store.winnerRequests(utcDay(s.now))).toBeLessThanOrEqual(48);
  balance = held;
  // The first claim pays its fee from the same balance.
  await follow(service, 0.99);
  expect(paid.length).toBeGreaterThan(0);
});

test('a scan for wins runs once a day, and one that the RPC refuses once an hour', async () => {
  const { s, claims, follow, start } = await winners([]);
  let scans = 0;
  let answers = false;
  claims.recover = async (run) => {
    run.request();
    scans++;
    return answers;
  };
  s.now += 86_400_000;
  const service = start();
  await service.kick();
  await follow(service, 3);
  expect(scans).toBeLessThanOrEqual(4);
  answers = true;
  await follow(service, 1);
  scans = 0;
  await follow(service, 72);
  expect(scans).toBe(3);
});

test('a purchase is found although the previous version ran since the last alarm was saved', async () => {
  const { s, store, boot, request, flush, claims, start } = await winners(['win']);
  // Claims wait for five minutes, and no purchase is expected.
  claims.advance = async (_ticket, run) => {
    for (let i = 0; i < 9; i++) run.request();
    return undefined;
  };
  const before = start();
  await before.wake();
  await flush();
  expect(store.number('settlementWakeAt')).toBeGreaterThan(s.now + 40 * 60_000);
  // Without `claims` the service sets the one alarm as the version before this one did.
  s.now += 60_000;
  expect((await boot({ dailyRequests: 10_000 }).reserve(request(1))).state).toBe('reserved');
  s.now = s.alarm!;
  s.head = 'bought';
  const after = start();
  await after.wake();
  expect(s.heads.at(-1)).toBe('bought');
  expect(s.alarm).toBeLessThanOrEqual(s.now + 3_000);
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
  s.now += 250;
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
  let service = boot();
  await save('accepted');
  s.balance = 329_600 + 30_000 * 2 - 1;
  expect(await service.reserve(request(1))).toEqual({ state: 'stopped', since: start, reason: 'funds' });
  expect(s.events).toContainEqual({ code: 'low-balance', balance: 389_599, required: 389_600 });
  s.balance++;
  // Another process reads the balance itself.
  service = boot();
  expect((await service.reserve(request(1))).state).toBe('reserved');
  expect((await service.reserve(request(2))).state).toBe('stopped');
  s.balance += 30_000;
  expect((await boot().reserve(request(2))).state).toBe('reserved');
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
  expect([store.addStop(incident)?.number, store.addStop(incident)?.number]).toEqual([start, start + 1]);
  expect(store.resume(start, start)).toBe(false);
  expect(store.activeStops()).toHaveLength(2);
  expect(store.resume(start + 1, start)).toBe(true);
  expect(store.activeStops()).toEqual([]);
});

test('the same refund keeps one stop record through a resume', () => {
  const { host, store } = fixture();
  const refund = { reason: 'refunded', ticket: 'first', slots: null, now: start } as const;
  expect(store.addStop(refund)?.number).toBe(start);
  expect(store.addStop(refund)).toBeNull();
  expect(store.activeStops()).toHaveLength(1);
  expect(store.resume(start, start + 1)).toBe(true);

  const resumed = createPoolStore(host);
  expect(resumed.addStop({ ...refund, now: start + 2 })).toBeNull();
  expect(resumed.activeStops()).toEqual([]);
  expect(resumed.addStop({ ...refund, ticket: 'second' })?.number).toBe(start + 1);
  expect(resumed.activeStops()).toMatchObject([{ reason: 'refunded', ticket: 'second' }]);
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
    expect(s.reads.balance).toBe(0);
    s.limited = false;
    // The next read waits three seconds, or everyone who asks would use up the requests of the day.
    s.now += 2_999;
    expect(await service.reserve(request(1))).toEqual({ state: 'unavailable' });
    s.now += 1;
    expect((await service.reserve(request(1))).state).toBe('reserved');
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
  expect(s.reads).toMatchObject({ balance: 0, slot: 0 });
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
  s.now += 3_000;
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
  s.now += 3_000;
  expect((await service.reserve(request(1))).state).toBe('reserved');
});

test('an RPC that stops serving history closes a running worker within ten minutes', async () => {
  for (const first of ['status', 'reserve'] as const) {
    const { s, boot, request } = fixture();
    const service = boot();
    let calls = 0;
    const ask = {
      status: async () => (await service.status(pool)).state,
      reserve: async () => (await service.reserve(request(++calls))).state,
    };
    expect(await ask.reserve()).toBe('reserved');
    s.history = false;
    s.now += 599_000;
    expect([await ask.status(), await ask.reserve()]).toEqual(['open', 'reserved']);
    s.now += 1_000;
    // Whichever comes first finds it, and then neither accepts anything.
    expect(await ask[first]()).toBe('unavailable');
    s.now += 3_000;
    expect([await ask.status(), await ask.reserve()]).toEqual(['unavailable', 'unavailable']);
    s.history = true;
    s.now += 60_000;
    expect([await ask.reserve(), await ask.status()]).toEqual(['reserved', 'open']);
  }
});

test('an accepted purchase continues after lost history has closed a running worker', async () => {
  const { s, store, boot, save, settle, request } = fixture();
  const service = boot();
  expect((await service.reserve(request(1))).state).toBe('reserved');
  s.history = false;
  s.now += 600_000;
  await save('ticket');
  s.progress.set('ticket', { status: 'sent', purpose: 'settle', signature: 'settle-1' });
  expect(await service.reserve(request(2))).toEqual({ state: 'unavailable' });
  const { passes } = s;
  await service.wake();
  expect(s.passes).toBe(passes + 1);
  expect(s.alarm).toBe(s.now + 3_000);
  s.now += 3_000;
  s.progress.clear();
  await settle('ticket', 10);
  await service.wake();
  // It is judged as a settlement in time, so nothing stops the pool once the history is back.
  expect([store.unjudged(), store.activeStops()]).toEqual([[], []]);
  s.history = true;
  s.now += 3_000;
  expect((await service.reserve(request(3))).state).toBe('reserved');
});

test('a pending ticket without a job closes the pool after 72 slots, and its refund stops it', async () => {
  for (const [status, first] of [
    [{ status: 'unsupported', reason: 'not-sol-payment', acceptedSlot: accepted }, accepted],
    // Nothing is known about an unreadable ticket, so its age starts when it is first seen.
    [{ status: 'unavailable', reason: 'transport' }, accepted + 10],
  ] as const) {
    const { s, boot, request, store } = fixture();
    s.progress.set('head', status);
    s.head = 'head';
    const service = boot();
    await service.wake();
    s.slot = first + 72;
    expect((await service.reserve(request(1))).state).toBe('reserved');
    s.slot++;
    s.now += 250;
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
  s.head = 'head';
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

test('a purchase found while the balance is read closes the pool before the reservation is saved', async () => {
  const { s, boot, save, request, store } = fixture();
  const service = boot();
  s.slot = accepted + 73;
  s.duringBalance = async () => {
    s.duringBalance = null;
    await save('pending');
  };
  expect(await service.reserve(request(1))).toEqual({ state: 'unavailable' });
  expect(store.countReservations(start)).toBe(0);
});

test('a purchase found while the alarm is set still refuses the quote', async () => {
  const { s, boot, request, store } = fixture();
  s.slot = accepted + 73;
  s.duringAlarm = () => {
    s.duringAlarm = null;
    store.addUnsaved('head', accepted);
  };
  expect(await boot().reserve(request(1))).toEqual({ state: 'unavailable' });
});

test('1,000 unused reservations never stop a pool that can pay for the purchases they allow', async () => {
  const { s, boot, request, store } = fixture();
  s.balance = 329_600 + 285_000;
  const service = boot();
  for (let n = 0; n < 1_000; n++) {
    if (n && n % 30 === 0) s.now += 60_000;
    expect((await service.reserve(request(n, 120))).state).toBe('reserved');
  }
  // 34 minutes, and one balance for every five minutes at most.
  expect(s.reads.balance).toBeLessThanOrEqual(7);
  expect(s.reads.slot).toBe(0);
  // All of them at once, as if there were no limit per minute.
  for (let n = 0; n < 1_000; n++) store.reserve(id(n), Math.floor(s.now / 1_000) + 120);
  s.now += 60_000;
  expect((await service.reserve(request(2_000))).state).toBe('reserved');
  s.balance--;
  expect(await boot().reserve(request(2_001))).toMatchObject({ state: 'stopped', reason: 'funds' });
});

test('a reservation reads the balance every five minutes, however many arrive', async () => {
  const { s, boot, request } = fixture();
  s.balance = 329_600 + 29_999;
  const service = boot();
  expect((await service.reserve(request(1))).state).toBe('stopped');
  s.balance++;
  for (let n = 2; n < 76; n++) {
    s.now += 4_000;
    expect((await service.reserve(request(n))).state).toBe('stopped');
  }
  expect(s.reads.balance).toBe(1);
  s.now += 4_000;
  expect((await service.reserve(request(100))).state).toBe('reserved');
  expect(s.reads.balance).toBe(2);
});

test('an accepted purchase needs its own fees next to the full reserve', async () => {
  const { s, boot, save, request, store } = fixture();
  for (let n = 0; n < 1_000; n++) store.reserve(id(n), start + 120);
  await save('accepted');
  s.balance = 329_600 + 285_000 + 29_999;
  const service = boot();
  expect((await service.reserve(request(2_000))).state).toBe('stopped');
  s.balance++;
  expect((await boot().reserve(request(2_000))).state).toBe('reserved');
});

test('the requests kept for reservations have a limit, also when the day allows fewer', async () => {
  for (const [dailyRequests, reservations, used, state] of [
    [10_000, 1_000, 7_250, 'reserved'],
    [10_000, 1_000, 7_251, 'stopped'],
    // Below the full reserve, the pool stays open for as many reservations as fit.
    [1_000, 4, 0, 'reserved'],
    [1_000, 5, 0, 'stopped'],
    [200, 0, 0, 'reserved'],
    [199, 0, 0, 'stopped'],
  ] as const) {
    const { store, boot, request } = fixture();
    for (let n = 0; n < reservations; n++) store.reserve(id(n), start + 120);
    for (let n = 0; n < used; n++) store.countRequest('settle', today);
    expect((await boot({ dailyRequests }).reserve(request(2_000))).state).toBe(state);
  }
});

test('the pool takes 30 new reservations a minute, and a refused one reads nothing', async () => {
  const { s, boot, request, store } = fixture();
  s.now = Math.ceil(start / 60) * 60_000;
  const service = boot();
  const reserve = async (n: number, on = service) => (await on.reserve(request(n))).state;
  for (let n = 1; n <= 29; n++) expect(await reserve(n)).toBe('reserved');
  // A repeated call is the same purchase.
  for (let n = 0; n < 50; n++) expect(await reserve(1)).toBe('reserved');
  expect(await reserve(30)).toBe('reserved');
  s.now += 20_000;
  const before = structuredClone(s.reads);
  expect(await reserve(31)).toBe('unavailable');
  // The count is saved, so a restart does not reset it.
  expect(await reserve(31, boot())).toBe('unavailable');
  expect(s.reads).toEqual(before);
  expect(store.countReservations(Math.floor(s.now / 1_000))).toBe(30);
  expect(s.events.filter(({ code }) => code === 'reservation-limit')).toHaveLength(2);
  expect(await reserve(30)).toBe('reserved');
  expect((await service.status(pool)).state).toBe('open');
  s.now += 39_999;
  expect(await reserve(31)).toBe('unavailable');
  s.now += 1;
  expect(await reserve(31)).toBe('reserved');
  // A reservation of the last minute is still the same one.
  for (let n = 32; n <= 60; n++) expect(await reserve(n)).toBe('reserved');
  expect(await reserve(2)).toBe('reserved');
  expect(await reserve(61)).toBe('unavailable');
});

test('a call that failed keeps its place among the 30', async () => {
  const { s, boot, request } = fixture();
  s.now = Math.ceil(start / 60) * 60_000;
  const service = boot();
  s.failure = new RpcFailure('transport');
  expect((await service.reserve(request(1))).state).toBe('unavailable');
  s.failure = null;
  s.now += 3_000;
  for (let n = 2; n <= 30; n++) expect((await service.reserve(request(n))).state).toBe('reserved');
  expect((await service.reserve(request(1))).state).toBe('reserved');
  expect((await service.reserve(request(31))).state).toBe('unavailable');
});

test('calls at the same moment share their reads', async () => {
  const { s, boot, save, request } = fixture();
  await save('pending');
  const service = boot();
  const calls = Array.from({ length: 20 }, (_, n) => [service.reserve(request(n)), service.status(pool)]);
  await Promise.all(calls.flat());
  expect(s.reads).toMatchObject({ balance: 1, slot: 1, target: 1 });
});

test('repeated status calls next to an open purchase read the slot only when it matters', async () => {
  const { s, boot, save } = fixture();
  await save('pending');
  const service = boot();
  // From 10 to 72 slots after the purchase, at 250 ms per slot, with four calls a second.
  for (; s.slot <= accepted + 72; s.slot++, s.now += 250)
    expect((await service.status(pool)).state).toBe('open');
  expect(s.reads.slot).toBeLessThan(12);
  expect((await service.status(pool)).state).toBe('unavailable');
  const before = s.reads.slot;
  for (let i = 0; i < 100; i++, s.now += 250) await service.status(pool);
  expect(s.reads.slot).toBe(before);
  expect(s.reads.balance).toBe(1);
});

test('a finished ticket makes the saved balance unusable', async () => {
  const { s, boot, save, settle, request } = fixture();
  await save('ticket');
  s.balance = 329_600 + 60_000;
  const service = boot();
  expect((await service.reserve(request(1))).state).toBe('reserved');
  // Its fees left the wallet after the balance was read, and it no longer counts as unfinished.
  s.balance -= 30_000;
  await settle('ticket', 10);
  expect(await service.reserve(request(2))).toMatchObject({ state: 'stopped', reason: 'funds' });
});

test('an unreadable outcome is not read again for every call', async () => {
  const { s, boot, settle } = fixture();
  const service = boot();
  await service.status(pool);
  await settle('ticket', 10);
  s.failure = new RpcFailure('transport');
  for (let i = 0; i < 20; i++) await service.status(pool);
  expect(s.reads.outcome).toBe(1);
});

test('the scan for lost refunds is repeated every 50 minutes in one process', async () => {
  const { s, boot } = fixture();
  const service = boot();
  await service.kick();
  expect(s.recoveries).toBe(1);
  const wakeUntil = async (end: number) => {
    while (s.alarm !== null && s.alarm <= end) {
      s.now = s.alarm;
      await service.wake();
    }
  };
  const first = s.now;
  await wakeUntil(first + 50 * 60_000 - 1);
  expect(s.recoveries).toBe(1);
  await wakeUntil(first + 50 * 60_000);
  expect(s.recoveries).toBe(2);
  // A refused scan is repeated every minute, although the pool has nothing else to do.
  s.recovered = false;
  await wakeUntil(first + 100 * 60_000);
  expect(s.recoveries).toBe(3);
  await wakeUntil(first + 103 * 60_000);
  expect(s.recoveries).toBe(6);
});

test('a low balance is logged before it stops the pool, once for each value', async () => {
  const { s, boot, request } = fixture();
  const service = boot();
  const warnings = () => s.events.filter(({ code }) => code === 'balance-warning');
  s.balance = 644_600;
  await service.reserve(request(1));
  expect(warnings()).toEqual([]);
  s.balance--;
  for (let n = 2; n < 5; n++) {
    s.now += 300_000;
    expect((await service.reserve(request(n))).state).toBe('reserved');
  }
  expect(warnings()).toEqual([{ code: 'balance-warning', balance: 644_599 }]);
});

const DAY = 86_400;

test('a page left open costs few requests, although the worker forgets its memory before every call', async () => {
  for (const seconds of [11, 30, 60]) {
    const { s, boot } = fixture();
    for (let at = 0; at < DAY; at += seconds, s.now += seconds * 1_000)
      expect((await boot().status(pool)).state).toBe('open');
    expect(s.requests).toBeLessThan(1_000);
  }
});

test('a page left open costs few requests while the RPC fails or a purchase stays open', async () => {
  const failing = fixture();
  failing.s.failure = new RpcFailure('transport');
  const { s, boot, store } = fixture();
  store.addUnsaved('stuck', accepted);
  s.slot = accepted + 80;
  for (let at = 0; at < DAY; at += 11, s.now += 11_000, failing.s.now += 11_000) {
    expect((await failing.boot().status(pool)).state).toBe('unavailable');
    expect((await boot().status(pool)).state).toBe('unavailable');
  }
  expect(failing.s.requests).toBeLessThan(1_500);
  expect(s.requests).toBeLessThan(1_000);
});

test('a status recovers soon after a failed check, and later after a long outage', async () => {
  const { s, boot } = fixture();
  s.failure = new RpcFailure('transport');
  // Callers of the same moment are one failure.
  const service = boot();
  await Promise.all(Array.from({ length: 20 }, () => service.status(pool)));
  s.failure = null;
  s.now += 3_000;
  expect((await boot().status(pool)).state).toBe('open');
  s.now += 11 * 60_000;
  s.history = false;
  for (let i = 0; i < 60; i++, s.now += 11_000) expect((await boot().status(pool)).state).toBe('unavailable');
  s.history = true;
  s.now += 60_000;
  expect((await boot().status(pool)).state).toBe('open');
});

test('a deployment with another setting or RPC uses no saved check', async () => {
  const { s, boot } = fixture();
  expect((await boot().status(pool)).state).toBe('open');
  s.rightPool = false;
  s.now += 1_000;
  expect((await boot().status(pool)).state).toBe('open');
  expect((await boot({ fingerprint: 2 }).status(pool)).state).toBe('unavailable');
  // The next deployment repairs it, and nothing waits for the pause of the failed check.
  s.rightPool = true;
  expect((await boot({ fingerprint: 3 }).status(pool)).state).toBe('open');
});

test('a reservation in a new process relies on no saved check or balance', async () => {
  const { s, boot, request, store } = fixture();
  expect((await boot().status(pool)).state).toBe('open');
  s.now += 1_000;
  s.balance = 329_600 + 29_999;
  expect((await boot().status(pool)).state).toBe('open');
  expect(await boot().reserve(request(1))).toMatchObject({ state: 'stopped', reason: 'funds' });
  // What the reservation read is also what the next status shows.
  expect(await boot().status(pool)).toMatchObject({ state: 'stopped', reason: 'funds' });
  s.balance = 10_000_000;
  for (const broken of ['rightPool', 'history'] as const) {
    s[broken] = false;
    expect(await boot().reserve(request(1))).toEqual({ state: 'unavailable' });
    s[broken] = true;
  }
  expect(store.countReservations(start)).toBe(0);
});

test('a reservation that finds lost history also discards the saved check', async () => {
  const { s, boot, request } = fixture();
  expect((await boot().status(pool)).state).toBe('open');
  s.history = false;
  s.now += 1_000;
  expect((await boot().status(pool)).state).toBe('open');
  expect(await boot().reserve(request(1))).toEqual({ state: 'unavailable' });
  // The pause of the failed check is over, and the saved one would still count for nine minutes.
  s.now += 3_000;
  const { target } = s.reads;
  expect((await boot().status(pool)).state).toBe('unavailable');
  expect(s.reads.target).toBe(target + 1);
});

test('a ticket that finished makes the saved balance unusable for the status too', async () => {
  const { s, boot, save, settle } = fixture();
  await save('ticket');
  s.balance = 329_600 + 60_000;
  expect((await boot().status(pool)).state).toBe('open');
  s.balance -= 30_001;
  await settle('ticket', 10);
  expect(await boot().status(pool)).toMatchObject({ state: 'stopped', reason: 'funds' });
});

test('stops, limits and wrong settings are never answered from saved reads', async () => {
  const { s, boot, settle, store, request } = fixture();
  let calls = 0;
  /** The first two calls of a new version, a second after the last one. */
  async function first(config: Partial<Config> = {}) {
    s.now += 1_000;
    const status = await boot(config).status(pool);
    const reserve = await boot(config).reserve(request(++calls));
    return [status.state, reserve.state, 'reason' in status ? status.reason : null] as (string | null)[];
  }
  const open = ['open', 'reserved', null];
  expect(await first()).toEqual(open);
  const before = { ...s.reads };
  expect(await first({ manualStop: true })).toEqual(['stopped', 'stopped', 'limit']);
  // A stop needs no read, also while everything that was read before is still valid.
  expect(s.reads).toEqual(before);
  expect(await first()).toEqual(open);
  expect(await first({ issues: ['RPC_NAMES'] })).toEqual(['unavailable', 'unavailable', null]);
  expect(await first({ dailyRequests: 100 })).toEqual(['stopped', 'stopped', 'limit']);
  expect(await first()).toEqual(open);
  await settle('late', 80);
  await boot().wake();
  expect(await first()).toEqual(['stopped', 'stopped', 'late']);
  expect(await first({ resumeStop: '1' })).toEqual(['stopped', 'stopped', 'late']);
  const { number } = store.activeStops()[0];
  expect(await first({ resumeStop: String(number) })).toEqual(open);
});

test('the longer pause of a failing status does not hold back a reservation', async () => {
  const { s, boot, request } = fixture();
  s.failure = new RpcFailure('transport');
  for (let i = 0; i < 10; i++) {
    s.now += 60_000;
    await boot().status(pool);
  }
  s.failure = null;
  s.now += 3_000;
  // The status waits for its minute, and a buyer does not.
  expect((await boot().status(pool)).state).toBe('unavailable');
  expect((await boot().reserve(request(1))).state).toBe('reserved');
});

test('a reservation in a new process reads the slot itself', async () => {
  const { s, boot, save, request } = fixture();
  await save('pending');
  for (let i = 0; i < 2; i++) expect((await boot().status(pool)).state).toBe('open');
  expect(s.reads.slot).toBe(1);
  expect((await boot().reserve(request(1))).state).toBe('reserved');
  expect(s.reads.slot).toBe(2);
});

test('ten open pages cost no more requests than one', async () => {
  /** Two hours of pages that each ask every five seconds, in pairs at the same moment. */
  async function requests(pages: number, restarts: boolean) {
    const { s, boot } = fixture();
    let service = boot();
    let failed = 0;
    for (let at = 0; at < 2 * 3_600_000; at += 5_000)
      for (let page = 0; page < pages; page += 2) {
        s.now = start * 1_000 + at + page * 500;
        if (restarts) service = boot();
        const pair = Array.from({ length: Math.min(2, pages - page) }, () => service.status(pool));
        for (const { state } of await Promise.all(pair)) failed += Number(state !== 'open');
      }
    expect(failed).toBe(0);
    return s.requests;
  }
  for (const restarts of [false, true]) {
    const [one, ten] = [await requests(1, restarts), await requests(10, restarts)];
    expect(ten).toBe(one);
    // 24 balances and 12 checks of four requests: 864 in a day.
    expect(one).toBe(72);
  }
});

/** A pool whose reads for unused reservations are used up for the next hours. */
async function saving() {
  const f = fixture();
  const day = utcDay(f.s.now);
  for (let i = 0; i < 3_300; i++) f.store.countWatchRead(day);
  const service = f.boot();
  await service.reserve(f.request(1, 120));
  const wake = async () => {
    f.s.now = f.s.alarm!;
    await service.wake();
  };
  // The first pass has no earlier reading.
  await wake();
  expect(f.s.reads.head).toBe(1);
  return { ...f, service, wake };
}

test('behind the schedule, the pool is read every 15 seconds without a feed and every 30 with one', async () => {
  for (const [feed, gap, interval] of [
    [null, 15_000, 3_000],
    [{ since: 1, purchase: false }, 30_000, 7_500],
    // A purchase that the feed names is read at once, and then with every pass.
    [{ since: 1, purchase: true }, 3_000, 3_000],
  ] as const) {
    const { s, wake } = await saving();
    s.feed = feed;
    await wake();
    const { head } = s.reads;
    const from = s.now;
    // Continue until the pool is read twice, because the first reading can follow the change at once.
    const at: number[] = [];
    while (at.length < 2) {
      const before = s.reads.head;
      await wake();
      if (s.reads.head > before) at.push(s.now);
      expect(s.now - from).toBeLessThan(90_000);
    }
    expect(s.reads.head).toBe(head + 2);
    expect(at[1] - at[0]).toBe(gap);
    expect(s.alarm! - s.now).toBe(interval);
  }
});

test('a feed counts only after the pool was read since its connection', async () => {
  const { s, wake } = await saving();
  s.feed = { since: s.now, purchase: false };
  const since = s.now;
  while (s.now < since + 12_000) {
    const before = s.reads.head;
    await wake();
    expect(s.reads.head).toBe(before + 1);
  }
  const before = s.reads.head;
  await wake();
  expect(s.reads.head).toBe(before);
});

test('a lost feed is followed by one read at once', async () => {
  const { s, wake } = await saving();
  s.feed = { since: 1, purchase: false };
  await wake();
  const before = s.reads.head;
  s.feed = null;
  s.feedLostAt = s.now;
  s.alarm = s.now + 1;
  await wake();
  expect(s.reads.head).toBe(before + 1);
  const readAt = s.now;
  while (s.reads.head === before + 1) await wake();
  expect(s.now - readAt).toBe(15_000);
});

test('a purchase that only the logs name does not end the feed', async () => {
  const { s, service, save, store, wake } = await saving();
  s.feed = { since: 1, purchase: false };
  s.feedTickets.set('ticket', s.now + 30_000);
  s.head = 'ticket';
  s.duringPass = () => save('ticket');
  const { passes } = s;
  await service.notifyPurchase();
  await wake();
  expect(s.passes).toBe(passes + 1);
  expect(s.heads.at(-1)).toBe('ticket');
  expect(store.hasJob('ticket')).toBe(true);
  expect(s.feedTickets.size).toBe(0);
  expect(s.feed).not.toBeNull();

  const next = s.alarm;
  s.feedTickets.set('ticket', s.now + 30_000);
  await service.notifyPurchase();
  expect(s.feedTickets.size).toBe(0);
  expect(s.alarm).toBe(next);
});

test('durably tracked purchases answer their own receipt hints', async () => {
  const { s, service, save, store } = await saving();
  s.feed = { since: 1, purchase: false };
  await save('finished', { outcome: 'settled', finished: true });
  store.addUnsaved('tracked', accepted);
  s.feedTickets.set('finished', s.now + 30_000);
  s.feedTickets.set('tracked', s.now + 30_000);
  const next = s.alarm;

  await service.notifyPurchase();
  expect(s.feedTickets.size).toBe(0);
  expect(s.alarm).toBe(next);

  s.feedTickets.set('open', s.now + 30_000);
  await service.notifyPurchase();
  expect([...s.feedTickets.keys()]).toEqual(['open']);
  expect(s.alarm).toBe(s.now);
});

test('a finalized receipt can pass to its own tracking record', async () => {
  const { s, store, wake } = await saving();
  s.feed = { since: 1, purchase: true };
  s.feedTickets.set('head', s.now + 30_000);
  s.feedTickets.set('other', s.now + 30_000);
  s.head = 'head';
  s.progress.set('head', { status: 'waiting', for: 'finality' });

  await wake();
  expect(s.heads.at(-1)).toBe('head');
  expect(store.hasUnsaved('head')).toBe(true);
  expect(store.hasUnsaved('other')).toBe(false);
  expect([...s.feedTickets.keys()]).toEqual(['other']);
});

test('scheduled pool checks can find a purchase without a subscription', async () => {
  const { s, wake } = await saving();
  s.head = 'ticket';
  for (let pass = 0; pass < 5 && s.heads.length === 0; pass++) await wake();
  expect(s.heads).toEqual(['ticket']);
});

test('an accepted purchase gets a pass every three seconds, also while the feed watches', async () => {
  const { s, save, wake } = await saving();
  s.feed = { since: 1, purchase: false };
  await wake();
  await wake();
  expect(s.alarm! - s.now).toBe(7_500);
  await save('ticket');
  await wake();
  expect(s.alarm! - s.now).toBe(3_000);
  await wake();
  expect(s.alarm! - s.now).toBe(3_000);
});

test('a settlement pass reuses the finalized read that checks the subscription', async () => {
  const { s, save, wake } = await saving();
  await save('ticket');
  s.feed = { since: 1, purchase: true };
  s.feedTickets.set('ticket', s.now + 30_000);
  s.head = 'ticket';
  const { head } = s.reads;

  await wake();
  expect(s.reads.head).toBe(head + 1);
  expect(s.heads.at(-1)).toBe('ticket');
  expect(s.feedTickets.size).toBe(0);
});

test('a purchase that was found but not saved is read again with the next pass', async () => {
  for (const feed of [null, { since: 1, purchase: false }, { since: start * 1_000, purchase: true }]) {
    const { s, save, wake } = await saving();
    s.feed = feed;
    s.head = 'ticket';
    s.alarm = s.now + 30_000;
    const { head } = s.reads;
    await wake();
    // The pass uses the head that was read, because a second read could fail.
    expect(s.heads).toEqual(['ticket']);
    expect(s.reads.head).toBe(head + 1);
    expect(s.alarm! - s.now).toBe(3_000);
    await wake();
    expect(s.heads).toEqual(['ticket', 'ticket']);
    expect(s.reads.head).toBe(head + 2);
    await save('ticket');
    await wake();
    expect(s.reads.head).toBe(head + 3);
  }
});

test('a failed read of the pool is repeated with the next pass', async () => {
  const { s, wake } = await saving();
  s.alarm = s.now + 15_000;
  s.failure = new RpcFailure('rateLimit');
  await wake();
  await wake();
  expect(s.reads.head).toBe(1);
  expect(s.events).toContainEqual({ code: 'queue-unavailable', reason: 'rateLimit' });
  s.failure = null;
  const { passes } = s;
  s.head = 'ticket';
  await wake();
  expect(s.passes).toBe(passes + 1);
});

test('a feed that contradicts the settling RPC is dropped', async () => {
  const wrong = await saving();
  wrong.s.feed = { since: 1, purchase: true };
  for (let i = 0; i < 4; i++) await wrong.wake();
  expect(wrong.s.feed).not.toBeNull();
  await wrong.wake();
  expect(wrong.s.feed).toBeNull();

  for (const late of [null, 'logs', 'account']) {
    const missed = await saving();
    missed.s.feed = { since: 1, purchase: false };
    missed.s.head = 'ticket';
    missed.s.alarm = missed.s.now + 30_000;
    await missed.wake();
    expect(missed.s.feed).not.toBeNull();
    // The message can also arrive a moment after the read.
    const at = missed.s.now + 100;
    if (late === 'logs') missed.s.feedTickets.set('ticket', at + 30_000);
    if (late === 'account') missed.s.feed = { since: 1, until: at + 30_000, purchase: true };
    missed.s.alarm = missed.s.now + 12_000;
    await missed.wake();
    if (late) expect(missed.s.feed).not.toBeNull();
    else expect(missed.s.feed).toBeNull();
  }
});

test('the feed opens only behind the schedule, and it is logged once a day', async () => {
  const early = fixture();
  await early.boot().reserve(early.request(1));
  early.s.now = early.s.alarm!;
  await early.boot().wake();
  expect(early.s.feedOpens).toBe(0);

  const { s, wake } = await saving();
  for (let i = 0; i < 10; i++) await wake();
  expect(s.feedOpens).toBe(11);
  expect(s.events.filter(({ code }) => code === 'watch-saving')).toEqual([
    { code: 'watch-saving', reads: 3_300 },
  ]);
});

test('the read after the last reservation counts for the day, and answers the pass alone', async () => {
  const f = fixture();
  const { s, store } = f;
  const service = f.boot();
  await service.reserve(f.request(1));
  s.now += 151_000;
  const day = Math.floor(s.now / 86_400_000);
  const [head, counted] = [s.reads.head, store.watchReads(day)];
  await service.wake();
  expect(s.reads.head).toBe(head + 1);
  expect(store.watchReads(day)).toBe(counted + 1);
  // Nothing more to do until the next scan.
  expect(s.alarm! - s.now).toBeGreaterThan(600_000);
});

test('a failed read after the last reservation is repeated until it shows no purchase', async () => {
  const f = fixture();
  const { s } = f;
  const service = f.boot();
  await service.reserve(f.request(1));
  await service.wake();
  s.now += 121_000;
  s.failure = new RpcFailure('transport');
  await service.wake();
  expect(s.alarm! - s.now).toBe(3_000);
  s.failure = null;
  s.head = 'ticket';
  const { passes } = s;
  s.now = s.alarm!;
  await service.wake();
  expect(s.passes).toBe(passes + 1);
});

test('a failed read is repeated soon, although the last reservation ends during its pass', async () => {
  const f = fixture();
  const { s } = f;
  const service = f.boot();
  await service.reserve(f.request(1));
  s.now += 119_000;
  s.failure = new RpcFailure('transport');
  s.duringRecover = async () => {
    // The scan ends after the failed read.
    await Bun.sleep(1);
    s.now += 2_000;
  };
  await service.wake();
  expect(s.alarm! - s.now).toBeLessThanOrEqual(3_000);
});

test('news of the feed that arrives after the last read of a pass keeps its own alarm', async () => {
  const f = fixture();
  const { s } = f;
  const service = f.boot();
  await service.reserve(f.request(1));
  s.now += 151_000;
  s.duringRecover = async () => {
    // The scan runs next to the read of the pool and ends after it.
    await Bun.sleep(1);
    expect(s.reads.head).toBe(1);
    s.feed = { since: s.now, purchase: true };
    s.alarm = s.now;
  };
  await service.wake();
  expect(s.recoveries).toBe(1);
  expect(s.alarm! - s.now).toBeLessThanOrEqual(3_000);
});

test('an answer that contradicts fresh news of the feed does not end the watch', async () => {
  for (const purchase of [true, false]) {
    const f = fixture();
    const { s } = f;
    const service = f.boot();
    await service.reserve(f.request(1));
    s.now += 151_000;
    s.feed = { since: s.now - 1_000, purchase };
    await service.wake();
    expect(s.alarm! - s.now).toBeLessThanOrEqual(3_000);
  }
});

/** A promise that a test ends itself. */
function held() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

const sentReturn = {
  signature: 'return-1',
  transaction: 'c2lnbmVk',
  lastValidBlockHeight: 2_000,
  minContextSlot: 1_500,
  claims: ['win'],
  sentAt: 0,
};

/** Every lane at noon UTC, when each has requests left. `running` names the lanes whose work has not ended. */
async function lanes() {
  const f = fixture({ mode: 'all' });
  const day = 86_400_000;
  f.s.now = (utcDay(f.s.now) + 1) * day + day / 2;
  f.s.slot = accepted + 1_000;
  const running = new Set<string>();
  const started: string[] = [];
  const holds: Record<string, ReturnType<typeof held>> = {};
  /** The next work of this lane does not end before `release`. */
  const hold = (lane: string) => (holds[lane] = held());
  async function work(lane: string, ticket = '') {
    // A ticket is in the hands of one lane only.
    expect([...running].filter((other) => other !== lane)).toEqual([]);
    running.add(lane);
    started.push(`${lane} ${ticket}`.trim());
    await holds[lane]?.promise;
    running.delete(lane);
  }
  const scanned = () => {
    f.store.setNumber('winnerScannedAt', f.s.now / 1_000);
    f.store.setNumber('returnScannedAt', f.s.now / 1_000);
  };
  scanned();
  const claims = {
    advance: async (ticket: string) => void (await work('claim', ticket)),
    async advanceRefund(ticket: string) {
      await work('refund', ticket);
      return { status: 'waiting', for: 'retry' } as const;
    },
    recover: async () => true,
    feeLamports: 5_000,
  };
  const returns = {
    enabled: true,
    advance: () => work('return', f.store.returns.due(f.s.now)[0]?.purchase.ticket),
    recover: async () => {},
  };
  const win = (ticket: string) =>
    f.save(ticket, { outcome: 'settled', finished: true, claimState: 'pending' });
  const refund = (ticket: string) =>
    f.save(ticket, { outcome: 'refunded', claimState: 'deferred_zero_balance' });
  /** Publish the proof and the record, so the ticket can be returned. */
  async function document(ticket: string) {
    f.store.markJudged(ticket);
    await f.store.returns.saveProof(ticket, { purchase: 'bought', body: '{}', slot: f.s.slot }, f.s.now);
    f.store.markProofPublished(ticket);
    await f.store.checks.markPublished(ticket);
  }
  const start = () => f.boot({ dailyRequests: 10_000 }, claims, returns);
  /** Let everything run that can run, without waiting for what is held. */
  async function pass(service: ReturnType<typeof start>, ms = 1_000) {
    f.s.now += ms;
    await service.wake();
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }
  return { ...f, started, hold, win, refund, document, start, pass };
}

test('a return waits while the claim of the same win runs, and follows it', async () => {
  const { s, store, started, hold, win, document, start, pass } = await lanes();
  await win('win');
  store.markJudged('win');
  const service = start();
  await pass(service);
  expect(started).toEqual([]);
  // Its record was not published for ten minutes, so the claim goes out by itself.
  const claim = hold('claim');
  await pass(service, PUBLISH_OVERDUE_MS);
  expect(started).toEqual(['claim win']);
  await document('win');
  expect(store.returns.due(s.now)).toHaveLength(1);
  await pass(service);
  await pass(service);
  expect(started).toEqual(['claim win']);
  // Nothing asks for a pass that could do nothing.
  expect(s.alarm).toBeGreaterThan(s.now + 1_000);
  claim.release();
  await pass(service);
  await pass(service);
  expect(started).toEqual(['claim win', 'return win']);
});

test('a return waits while the refund of the same ticket runs, and the refund while the return does', async () => {
  const { started, hold, refund, document, start, pass } = await lanes();
  await refund('refund');
  await document('refund');
  const service = start();
  const single = hold('refund');
  await pass(service);
  await pass(service);
  expect(started).toEqual(['refund refund']);
  const combined = hold('return');
  single.release();
  await pass(service);
  await pass(service);
  expect(started).toEqual(['refund refund', 'return refund']);
  // The next look at the refund is due, but the return already has the ticket.
  await pass(service, 60_000);
  await pass(service, 90 * 60_000);
  expect(started).toEqual(['refund refund', 'return refund']);
  combined.release();
  await pass(service);
  await pass(service);
  expect(started.slice(0, 3)).toEqual(['refund refund', 'return refund', 'refund refund']);
});

test('the claims of winners wait while a return runs', async () => {
  const { s, store, started, hold, win, document, start, pass } = await lanes();
  await win('documented');
  await document('documented');
  await win('win');
  store.markJudged('win');
  const service = start();
  const combined = hold('return');
  await pass(service);
  expect(started).toEqual(['return documented']);
  await pass(service, PUBLISH_OVERDUE_MS);
  expect(store.nextDueClaim(s.now, 'pending')).toBe('win');
  await pass(service);
  expect(started).toEqual(['return documented']);
  combined.release();
  store.returns.postpone('documented', s.now + 3_600_000);
  await pass(service);
  await pass(service);
  expect(started).toEqual(['return documented', 'claim win']);
});

test('a return waits while a purchase is followed', async () => {
  const { s, started, win, document, save, start, pass } = await lanes();
  await win('win');
  await save('bought');
  s.progress.set('bought', { status: 'waiting', for: 'finality' });
  const service = start();
  const settling = held();
  s.duringPass = () => settling.promise;
  s.alarm = s.now;
  const purchase = service.wake();
  await document('win');
  await pass(service);
  await pass(service);
  expect(s.passes).toBe(1);
  expect(started).toEqual([]);
  s.duringPass = null;
  settling.release();
  await purchase;
  expect(started).toEqual(['return win']);
});

test.each(['win', 'refund'] as const)(
  'after a restart, a %s in the transaction of a return is claimed by nobody else',
  async (kind) => {
    const { s, host, store, started, start, pass, document, ...add } = await lanes();
    await add[kind]('ticket');
    await document('ticket');
    // The wait for the record is long over, and the transaction was saved before the process ended.
    store.claimQueue(s.now - 2 * PUBLISH_OVERDUE_MS, 'pending');
    expect(await store.returns.saveAttempt(['ticket'], sentReturn, s.now + 5_000)).toBe(true);
    const state = kind === 'win' ? 'pending' : 'deferred_zero_balance';
    const restarted = createPoolStore(host, { mode: 'all' });
    expect(restarted.nextDueClaim(s.now + 86_400_000, state)).toBeUndefined();
    expect(restarted.claimQueue(s.now, state)).toMatchObject({ n: 0, next: null });
    // Also after the returns were turned off, the transaction may still land.
    expect(createPoolStore(host).nextDueClaim(s.now + 86_400_000, state)).toBeUndefined();
    const service = start();
    await pass(service);
    expect(started).toEqual([]);
    await pass(service, 5_000);
    expect(started).toHaveLength(1);
    expect(started[0]).toStartWith('return');
  },
);

test('a ticket is returned only when its proof, its record and its verdict are done', async () => {
  const steps = {
    proof: (f: ReturnType<typeof fixture>) => f.store.markProofPublished('win'),
    record: (f: ReturnType<typeof fixture>) => f.store.checks.markPublished('win'),
    verdict: (f: ReturnType<typeof fixture>) => f.store.markJudged('win'),
  };
  const names = Object.keys(steps) as (keyof typeof steps)[];
  for (const missing of [...names, null]) {
    const f = fixture({ mode: 'all' });
    await f.save('win', { outcome: 'settled', finished: true, claimState: 'pending' });
    await f.store.returns.saveProof('win', { purchase: 'bought', body: '{}', slot: 5_000 }, f.s.now);
    for (const name of names) if (name !== missing) await steps[name](f);
    const due = f.store.returns.due(f.s.now).map(({ purchase }) => purchase.ticket);
    expect([missing, due]).toEqual([missing, missing ? [] : ['win']]);
    expect([missing, f.store.returnWakeAt(f.s.now) === null]).toEqual([missing, missing !== null]);
  }
});

test('a reservation needs a balance that also covers the fee of a sent return', async () => {
  const { s, store, win, document, start, request } = await lanes();
  await win('win');
  await document('win');
  const required = requiredBalance({ reservations: 0, unfinished: 0 });
  s.balance = required + 4_999;
  expect((await start().reserve(request(1))).state).toBe('reserved');
  const other = await lanes();
  await other.win('win');
  await other.document('win');
  await other.store.returns.saveAttempt(['win'], sentReturn, other.s.now + 60_000);
  other.s.balance = required + 4_999;
  expect(await other.start().reserve(other.request(1))).toMatchObject({ state: 'stopped', reason: 'funds' });
  other.s.balance = required + 5_000;
  other.s.now += 300_000;
  expect((await other.start().reserve(other.request(1))).state).toBe('reserved');
  expect(store.returnInFlight()).toBe(false);
});
