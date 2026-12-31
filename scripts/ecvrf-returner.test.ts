// Batches, failures and waits of the returns, with the real store and a chain of many tickets.
import { expect, test } from 'bun:test';
import { openSqliteHost } from '../settler/sqlite-host';
import { REQUESTS_PER_RETURN, RETURN_REQUESTS_PER_DAY } from '../settler/guard';
import { createPoolStore, type Closing } from '../settler/store';
import { HistorySearchPaused, ProofReadPending, type ReadProofOptions } from './ecvrf-proofs';
import {
  createEcvrfReturner,
  RETURNS_PER_TRANSACTION,
  waitToClose,
  type DepositView,
  type ReturnChain,
  type ReturnEvent,
} from './ecvrf-returner';
import { newJob, type ClaimState, type SignatureView } from './ecvrf-settlement';
import { BuildFailure, RpcFailure, type SendResult } from './ecvrf-settler';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const purchaseOf = (ticket: string, acceptedSlot = 100) => ({
  ticket,
  pool: 'pool',
  buyer: `buyer of ${ticket}`,
  acceptedSlot,
  deadlineSlot: acceptedSlot + 96,
});
type OnChain = {
  claimed: boolean;
  closed: boolean;
  /** Error names of the program, while they apply. */
  claimError?: string;
  closeError?: string;
  expiry: bigint;
};

function world(closing: Closing = { mode: 'all' }) {
  const w = {
    now: 1_790_000_000_000,
    slot: 10_000,
    balance: 10_000_000,
    chain: new Map<string, OnChain>(),
    events: [] as ReturnEvent[],
    built: [] as string[][],
    /** Replaces the result of a send. Null loses the transaction. */
    onSend: null as null | ((items: string[]) => SendResult | null | undefined),
    statuses: new Map<string, SignatureView>(),
    proofs: [] as ReadProofOptions[],
    readProof: null as null | (() => never),
    spends: 0,
    slotMs: 250,
    /** The time of the chain's clock, in milliseconds. */
    chainTime: (now: number) => now,
    /** Tickets for which a transaction has room. */
    fits: Infinity,
    /** RPC requests of each UTC day, and their limit, as the worker counts them. */
    requests: new Map<number, number>(),
    requestsPerDay: Infinity,
  };
  const today = () => Math.floor(w.now / DAY);
  const request = (n = 1) => void w.requests.set(today(), (w.requests.get(today()) ?? 0) + n);
  const store = createPoolStore(openSqliteHost(), closing);
  const items = new Map<string, { ticket: string; claim: boolean }[]>();
  function execute(signature: string) {
    const changed = new Map<string, OnChain>();
    let error: string | null = null;
    for (const { ticket, claim } of items.get(signature)!) {
      const state = { ...w.chain.get(ticket)! };
      if (claim) {
        error ??= state.closed
          ? 'AccountNotInitialized'
          : state.claimed
            ? 'InvalidState'
            : (state.claimError ?? null);
        state.claimed = true;
      }
      error ??= state.closed
        ? 'AccountNotInitialized'
        : !state.claimed
          ? 'InvalidState'
          : (state.closeError ?? null);
      changed.set(ticket, { ...state, closed: true });
    }
    if (!error) for (const [ticket, state] of changed) w.chain.set(ticket, state);
    return error;
  }
  const chain: ReturnChain = {
    async readDeposits(tickets) {
      request();
      return {
        slot: Math.floor(w.slot),
        clock: { slot: Math.floor(w.slot), time: Math.floor(w.chainTime(w.now) / SECOND) },
        deposits: tickets.map(({ ticket, deadlineSlot }): DepositView => {
          const { claimed, closed, expiry } = w.chain.get(ticket)!;
          if (closed) return { state: 'closed' };
          return { state: 'open', claimed, recipient: 'treasury', closableAfter: deadlineSlot + 256, expiry };
        }),
      };
    },
    feePayerBalance: async () => (request(), w.balance),
    async buildReturn(asked) {
      request(2);
      if (asked.length > w.fits) throw new BuildFailure('TransactionTooLarge');
      const signature = `tx${w.built.length}`;
      items.set(
        signature,
        asked.map(({ purchase, claimTo }) => ({ ticket: purchase.ticket, claim: !!claimTo })),
      );
      w.built.push(
        asked.map(({ purchase, claimTo }) => `${claimTo ? 'claim+close' : 'close'} ${purchase.ticket}`),
      );
      return {
        signature,
        transaction: signature,
        lastValidBlockHeight: w.slot + 150,
        minContextSlot: w.slot,
      };
    },
    async send({ signature }) {
      request();
      const replaced = w.onSend?.(w.built.at(-1)!);
      if (replaced === null) return { status: 'unknown', reason: 'transport' };
      if (replaced) return replaced;
      const error = execute(signature);
      return error ? { status: 'rejected', reason: error } : { status: 'accepted' };
    },
    finalizedBlockHeight: async () => (request(), w.slot),
    readStatuses: async (ids) => (
      request(),
      new Map(ids.flatMap((id) => (w.statuses.has(id) ? [[id, w.statuses.get(id)!]] : [])))
    ),
    async readProof(ticket, _, options) {
      w.proofs.push(options);
      w.readProof?.();
      return { purchase: `bought ${ticket}`, body: '{}', slot: w.slot };
    },
    readPurchase: async (ticket) => ({ state: 'settled', purchase: purchaseOf(ticket) }),
    unreturned: async () =>
      [...w.chain].flatMap(([id, { claimed, closed }]) => (claimed && !closed ? [id] : [])),
  };
  const returner = createEcvrfReturner({
    chain,
    store: store.returns,
    clock: { now: () => w.now },
    maySpend: (balance) => balance >= 1_000_000,
    onSpend: () => void w.spends++,
    report: (event) => w.events.push(event),
  });
  return {
    w,
    store,
    returner,
    /** A finished ticket with a public proof. */
    async add(
      ticket: string,
      state: Partial<OnChain> = {},
      { claimState = 'done' as ClaimState, acceptedSlot = 100, proof = true } = {},
    ) {
      const purchase = purchaseOf(ticket, acceptedSlot);
      const outcome = claimState === 'deferred_zero_balance' ? 'refunded' : 'settled';
      const finished = claimState !== 'deferred_zero_balance';
      await store.settlement.save(
        { ...newJob(purchase), outcome, finished, claimState },
        { recovered: true },
      );
      w.chain.set(ticket, { claimed: claimState === 'done', closed: false, expiry: -1n, ...state });
      if (!proof) return;
      await store.returns.saveProof(
        ticket,
        { purchase: `bought ${ticket}`, body: '{}', slot: w.slot },
        w.now,
      );
      store.markProofPublished(ticket);
    },
    /** Run every due step for `ms`, one a second. */
    async run(ms: number) {
      for (const end = w.now + ms; w.now < end; w.now += SECOND) {
        w.slot += SECOND / w.slotMs;
        const left = w.requestsPerDay - (w.requests.get(today()) ?? 0);
        if (left >= REQUESTS_PER_RETURN && (store.returnWakeAt(w.now) ?? Infinity) <= w.now)
          await returner.advance();
      }
    },
    closed: () => [...w.chain].flatMap(([ticket, { closed }]) => (closed ? [ticket] : [])),
    codes: () => w.events.map(({ code }) => code),
  };
}
const names = (count: number) => Array.from({ length: count }, (_, i) => `t${i}`);

test('one transaction returns seven deposits, and the next one the rest, the oldest first', async () => {
  const { w, add, run, closed } = world();
  for (const [i, ticket] of names(9).entries()) await add(ticket, {}, { acceptedSlot: 200 - i });
  await run(60 * SECOND);
  expect(w.built.map(({ length }) => length)).toEqual([RETURNS_PER_TRANSACTION, 2]);
  expect(w.built[0][0]).toBe('close t8');
  expect(closed()).toHaveLength(9);
});

test('when one of seven cannot be closed, the other six return one by one', async () => {
  const { w, store, add, run, closed, codes } = world();
  for (const ticket of names(7)) await add(ticket);
  w.chain.get('t3')!.closeError = 'WrongProof';
  await run(300 * SECOND);
  expect(w.built.slice(0, 8).map(({ length }) => length)).toEqual([7, 1, 1, 1, 1, 1, 1, 1]);
  expect(closed()).toEqual(['t0', 't1', 't2', 't4', 't5', 't6']);
  expect(codes().filter((code) => code === 'return-split')).toHaveLength(1);
  // The failing one waits twice as long after each try, and never blocks a new one.
  await add('new');
  await run(60 * SECOND);
  expect(closed()).toContain('new');
  w.chain.get('t3')!.closeError = undefined;
  await run(6 * HOUR);
  expect(closed()).toContain('t3');
  expect(store.returnWakeAt(w.now)).toBeNull();
});

test('a close that is too early is tried again and is no failure', async () => {
  const { w, add, run, closed, codes } = world();
  await add('t0', { closeError: 'CloseNotReady' });
  await run(20 * SECOND);
  expect(codes()).toEqual([]);
  w.chain.get('t0')!.closeError = undefined;
  await run(20 * SECOND);
  expect(closed()).toEqual(['t0']);
});

test('a close that stays too early waits longer from the third time on, and starts again at midnight', async () => {
  const { w, store, add, run, closed, codes } = world();
  w.now = Math.ceil(w.now / DAY) * DAY;
  await add('t0', { closeError: 'CloseNotReady' });
  const waits: number[] = [];
  while (waits.length < 14) {
    const built = w.built.length;
    while (w.built.length === built) await run(SECOND);
    waits.push(Math.ceil((store.returnWakeAt(w.now)! - w.now) / SECOND) + 1);
  }
  expect(waits.slice(0, 11)).toEqual([15, 15, 60, 120, 240, 480, 960, 1_920, 3_840, 7_680, 15_360]);
  // Six hours are the longest, and the last wait of the day ends at midnight.
  expect(waits.slice(11, 13)).toEqual([21_600, 21_600]);
  expect(waits[13]).toBeLessThan(21_600);
  expect(store.returnWakeAt(w.now)! % DAY).toBe(0);
  expect(codes()).toEqual([]);
  w.chain.get('t0')!.closeError = undefined;
  await run((waits[13] + 1) * SECOND);
  expect(closed()).toEqual(['t0']);
});

test('a shared close that is too early stays shared, and costs one more try and not one for each ticket', async () => {
  const { w, add, run, closed, codes } = world();
  const seven = names(7);
  for (const ticket of seven) await add(ticket, { closeError: 'CloseNotReady' });
  await run(10 * SECOND);
  for (const ticket of seven) w.chain.get(ticket)!.closeError = undefined;
  await run(30 * SECOND);
  expect(w.built.map(({ length }) => length)).toEqual([7, 7]);
  expect(closed()).toEqual(seven);
  expect(codes().filter((code) => code !== 'returned')).toEqual([]);
  const [requests] = w.requests.values();
  expect(requests).toBeLessThanOrEqual(2 * REQUESTS_PER_RETURN);
});

test('one ticket that stays too early holds the others of its transaction back for two short waits only', async () => {
  const { w, add, run, closed, codes } = world();
  const seven = names(7);
  for (const ticket of seven)
    await add(ticket, { closeError: ticket === 't3' ? 'CloseNotReady' : undefined });
  await run(2 * MINUTE);
  expect(w.built.slice(0, 10).map(({ length }) => length)).toEqual([7, 7, 7, 1, 1, 1, 1, 1, 1, 1]);
  expect(closed()).toEqual(seven.filter((ticket) => ticket !== 't3'));
  expect(codes().filter((code) => code === 'return-split')).toHaveLength(1);
  // It goes on by itself, so new tickets do not wait for it.
  await add('new');
  await run(30 * SECOND);
  expect(closed()).toContain('new');
  w.chain.get('t3')!.closeError = undefined;
  await run(6 * HOUR);
  expect(closed()).toContain('t3');
});

test('a ticket that stays too early for a day leaves the requests of the day to the others', async () => {
  const { w, add, run, closed } = world();
  w.now = Math.ceil(w.now / DAY) * DAY;
  w.requestsPerDay = RETURN_REQUESTS_PER_DAY;
  await add('early', { closeError: 'CloseNotReady' }, { acceptedSlot: 1 });
  const others = names(25);
  for (const ticket of others) {
    await add(ticket);
    await run(HOUR);
    // Each one returns within the hour, also on the next day.
    expect(closed()).toContain(ticket);
  }
  expect(closed()).toEqual(others);
  const alone = w.built.filter((items) => items.includes('close early')).length;
  expect(alone * REQUESTS_PER_RETURN).toBeLessThan(RETURN_REQUESTS_PER_DAY / 4);
});

test('after two failures the claim is sent by itself, and the return then only closes', async () => {
  const { w, store, add, run, closed, codes } = world();
  await add('t0', { claimError: 'InvalidPayment' }, { claimState: 'pending' });
  // The return claims it, so the winners' claims leave it alone.
  expect(store.claimQueue(w.now, 'pending').n).toBe(0);
  await run(600 * SECOND);
  expect(codes()).toEqual(['return-failed', 'return-failed', 'return-claims-alone']);
  expect(store.claimQueue(w.now, 'pending').n).toBe(1);
  expect(store.nextDueClaim(w.now, 'pending')).toBe('t0');
  const sent = w.built.length;
  await run(HOUR);
  expect(w.built).toHaveLength(sent);
  // The single claim lands.
  w.chain.get('t0')!.claimed = true;
  const job = (await store.settlement.load('t0'))!;
  await store.settlement.save({ ...job, revision: job.revision + 1, claimState: 'done' });
  await run(HOUR);
  expect(w.built.at(-1)).toEqual(['close t0']);
  expect(closed()).toEqual(['t0']);
});

test('lost sends do not count as failed claims, and each count starts again after the other', async () => {
  const { w, store, add, run, codes } = world();
  await add('t0', { claimError: 'InsufficientEscrow' }, { claimState: 'pending' });
  /** The transaction never lands, and its blockhash expires. */
  async function lose() {
    const built = w.built.length;
    w.onSend = () => null;
    while (w.built.length === built) await run(SECOND);
    w.slot += 200;
    await run(20 * SECOND);
    expect(store.returnInFlight()).toBe(false);
  }
  const waits = () => store.returnWakeAt(w.now)! - w.now;
  await lose();
  expect(waits()).toBeLessThanOrEqual(60 * SECOND);
  await lose();
  expect(waits()).toBeGreaterThan(60 * SECOND);
  await lose();
  expect(waits()).toBeGreaterThan(180 * SECOND);
  expect(codes()).toEqual([]);
  // The first claim that fails is the first failure.
  w.onSend = null;
  while (!codes().length) await run(SECOND);
  expect(codes()).toEqual(['return-failed']);
  expect(store.nextDueClaim(w.now, 'pending')).toBeUndefined();
  // Another lost send is again the first one in a row.
  await lose();
  expect(waits()).toBeLessThanOrEqual(60 * SECOND);
  w.onSend = null;
  while (codes().length < 3) await run(SECOND);
  expect(codes()).toEqual(['return-failed', 'return-failed', 'return-claims-alone']);
});

test('a claim of somebody else is seen before the next try, which only closes', async () => {
  const { w, add, run, closed } = world();
  await add('t0', {}, { claimState: 'pending' });
  w.onSend = () => {
    w.chain.get('t0')!.claimed = true;
    w.onSend = null;
    return undefined;
  };
  await run(180 * SECOND);
  expect(w.built).toEqual([['claim+close t0'], ['close t0']]);
  expect(closed()).toEqual(['t0']);
});

test('no two lanes claim the same ticket, and an unfinal single claim is waited for', async () => {
  const { w, store, add, run } = world();
  await add('t0', {}, { claimState: 'pending' });
  await add('t1', {}, { claimState: 'pending' });
  const job = (await store.settlement.load('t1'))!;
  const attempt = {
    purpose: 'claim' as const,
    signature: 'single',
    transaction: 'single',
    lastValidBlockHeight: w.slot + 150,
    minContextSlot: w.slot,
    preflightPassed: true,
  };
  await store.settlement.save({ ...job, revision: job.revision + 1, attempt: attempt as never });
  store.reserveWinnerFee('t1', 'single');
  store.delayClaim('t1', w.now + 15 * SECOND);
  w.onSend = () => null;
  await run(2 * SECOND);
  expect(w.built).toEqual([['claim+close t0']]);
  // A sent single claim is followed by its own lane, and the ticket in the return's transaction by the return.
  expect(store.claimQueue(w.now, 'pending').n).toBe(1);
  expect(store.nextDueClaim(w.now + 60 * SECOND, 'pending')).toBe('t1');
});

test('tickets that others closed end without a transaction', async () => {
  const { w, store, add, run, codes } = world();
  await add('t0', { closed: true, claimed: true }, { claimState: 'pending' });
  await add('t1');
  await run(30 * SECOND);
  expect(w.built).toEqual([['close t1']]);
  expect(codes()).toEqual(['returned', 'returned']);
  expect(await store.settlement.load('t0')).toMatchObject({ claimState: 'done', finished: true });
});

test('a refund that its buyer could not receive goes before older wins', async () => {
  const { w, store, add, run } = world();
  for (const ticket of names(7)) await add(ticket, {}, { claimState: 'pending' });
  await add('refund', {}, { claimState: 'deferred_zero_balance', acceptedSlot: 900 });
  await run(5 * SECOND);
  expect(w.built[0]).toHaveLength(7);
  expect(w.built[0][0]).toBe('claim+close refund');
  await run(60 * SECOND);
  expect(await store.settlement.load('refund')).toMatchObject({ claimState: 'done', finished: true });
  expect(store.countDeferredRefunds()).toBe(0);
});

test('a transaction that never lands expires, and another one replaces it', async () => {
  const { w, add, run, closed } = world();
  await add('t0');
  w.onSend = () => null;
  await run(20 * SECOND);
  expect(w.built).toHaveLength(1);
  w.onSend = null;
  w.slot += 200;
  await run(180 * SECOND);
  expect(w.built).toHaveLength(2);
  expect(closed()).toEqual(['t0']);
});

test('a landed failure ends the attempt', async () => {
  const { w, add, run, codes } = world();
  await add('t0');
  w.onSend = () => null;
  w.statuses.set('tx0', { slot: w.slot, error: 'InvalidPayment' });
  await run(20 * SECOND);
  expect(codes()).toEqual(['return-failed']);
});

test('without the balance nothing is built, and a refused last check sends nothing', async () => {
  const { w, store, add, run } = world();
  await add('t0');
  w.balance = 999_999;
  await run(5 * SECOND);
  expect(w.built).toEqual([]);
  expect(store.returnInFlight()).toBe(false);
  // Every send marks the saved balance as old, before and after it.
  w.balance = 1_000_000;
  await run(5 * SECOND);
  expect(w.spends).toBe(2);
});

test('tickets that do not fit into one transaction are sent in smaller ones, without a failure', async () => {
  const { w, add, run, closed, codes } = world();
  w.fits = 3;
  for (const ticket of names(7)) await add(ticket);
  await run(120 * SECOND);
  expect(w.built.map(({ length }) => length)).toEqual([2, 3, 2]);
  expect(closed()).toHaveLength(7);
  expect(codes().every((code) => code === 'returned')).toBe(true);
});

test('a transaction that cannot be built counts as a failure of its tickets', async () => {
  const { w, store, add, returner, codes } = world();
  await add('t0');
  const failing = createEcvrfReturner({
    chain: {
      ...({} as ReturnChain),
      readDeposits: async () => ({
        slot: w.slot,
        clock: { slot: w.slot, time: 0 },
        deposits: [{ state: 'open', claimed: true, recipient: '', closableAfter: 0, expiry: -1n }],
      }),
      feePayerBalance: async () => 1_000_000,
      buildReturn: async () => {
        throw new BuildFailure('WrongCluster');
      },
    },
    store: store.returns,
    clock: { now: () => w.now },
    maySpend: () => true,
    onSpend() {},
    report: (event) => w.events.push(event),
  });
  await failing.advance();
  expect(codes()).toEqual(['return-failed']);
  expect(store.returnWakeAt(w.now)).toBe(w.now + 60 * SECOND);
  void returner;
});

test('an allowlist covers its purchases and the refunds that wait, and the older tickets do not move', async () => {
  const { w, add, run, closed } = world({ mode: 'allowlist', purchases: ['bought win', 'bought back'] });
  for (const ticket of names(11)) await add(ticket, {}, { claimState: ticket < 't5' ? 'pending' : 'done' });
  await add('win', {}, { claimState: 'pending', acceptedSlot: 900 });
  await add('back', {}, { acceptedSlot: 901 });
  await run(HOUR);
  expect(closed()).toEqual(['win', 'back']);
  expect(w.built).toEqual([['claim+close win', 'close back']]);
});

test('turned off, a transaction that was sent is still followed, and nothing else happens', async () => {
  const host = openSqliteHost();
  const on = createPoolStore(host, { mode: 'all' });
  const off = createPoolStore(host);
  await on.settlement.save(
    { ...newJob(purchaseOf('t0')), outcome: 'settled', finished: true, claimState: 'done' },
    { recovered: true },
  );
  await on.returns.saveProof('t0', { purchase: 'p', body: '{}', slot: 10_000 }, 0);
  on.markProofPublished('t0');
  expect(on.returnWakeAt(5)).not.toBeNull();
  expect(off.returnWakeAt(5)).toBeNull();
  const signed = { signature: 's', transaction: 's', lastValidBlockHeight: 1, minContextSlot: 1 };
  expect(await on.returns.saveAttempt(['t0'], { ...signed, claims: [], sentAt: 0 }, 100)).toBe(true);
  expect(await on.returns.saveAttempt(['t0'], { ...signed, claims: [], sentAt: 0 }, 100)).toBe(false);
  expect(off.returnWakeAt(5)).toBe(100);
});

const steady = (now: number) => now;
/** Lets the clock of the chain fall behind by a quarter, so by 30 seconds after two minutes. */
const slowing = (now: number, start: number) => start + (now - start) * 0.75;
test.each([
  ['slots of 250 ms', 250, steady, 6],
  ['slots of 270 ms', 270, steady, 7],
  ['slots of 400 ms', 400, steady, 8],
  ['a clock that is 30 seconds late', 250, (now: number) => now - 30 * SECOND, 7],
  ['a clock that falls behind by 30 seconds', 250, slowing, 8],
  ['slots of 400 ms and a clock that falls behind', 400, slowing, 8],
] as const)('with %s, one return takes at most eight requests', async (_, slotMs, clock, most) => {
  const { w, add, run, closed } = world();
  const start = w.now;
  w.slotMs = slotMs;
  w.chainTime = (now) => clock(now, start);
  // The fastest settlement of the harness takes 15 slots, and 32 more until it is final. A quote lasts 90 seconds.
  const purchasedAt = start - 47 * slotMs;
  const expiry = BigInt(Math.floor(purchasedAt / SECOND) + 90);
  await add('t0', { expiry }, { acceptedSlot: w.slot - 47 });
  await run(200 * SECOND);
  expect(closed()).toEqual(['t0']);
  const [requests] = w.requests.values();
  expect(requests).toBeLessThanOrEqual(most);
});

test('the wait counts slots and the time in the ID, by the clock of the chain', () => {
  const now = 1_800_000_000;
  const wait = (slot: number, expiry: bigint) =>
    waitToClose({ slot, time: now }, { closableAfter: 452, expiry });
  const past = BigInt(now) - 1n;
  expect(wait(453, past)).toBe(0);
  expect(wait(452, past)).toBe(260);
  expect(wait(100, past)).toBe(353 * 260);
  // The program needs a later second than the one in the ID.
  expect(wait(453, BigInt(now))).toBe(SECOND);
  expect(wait(453, BigInt(now) + 90n)).toBe(91 * SECOND);
  // Random IDs of the first purchases: over a century ahead the program closes at once, and before that it
  // does not. An alarm never gets such a time.
  expect(wait(453, BigInt(now) + 3_153_600_001n)).toBe(0);
  expect(wait(453, BigInt(now) + 3_153_600_000n)).toBe(24 * HOUR);
  expect(wait(453, 2n ** 63n - 1n)).toBe(0);
  expect(wait(453, -(2n ** 63n))).toBe(0);
});

test.each([
  ['at noon UTC', 12, [0, MINUTE, 12 * HOUR, 36 * HOUR]],
  // Midnight is too close to be another day.
  ['shortly before midnight UTC', 23, [0, MINUTE, 6 * HOUR + MINUTE, 25 * HOUR]],
])(
  'a missing history ends after four reads on three days, half of them through the close, %s',
  async (_, hour, times) => {
    const { w, store, add, run, returner, codes } = world();
    w.now = Math.ceil(w.now / DAY) * DAY + hour * HOUR;
    const start = w.now;
    await add('t0', {}, { proof: false });
    const reads: number[] = [];
    w.readProof = () => {
      reads.push(w.now - start);
      throw new RpcFailure('history');
    };
    for (; w.now < start + 4 * DAY; w.now += MINUTE) await returner.prove();
    expect(reads).toEqual(times);
    expect(w.proofs.map(({ closed }) => closed)).toEqual([false, true, false, true]);
    expect(codes()).toEqual(['history-unavailable']);
    await run(HOUR);
    expect(w.built).toEqual([]);
    expect(store.missingProofAt()).toBeNull();
  },
);

test('an RPC that does not answer is no missing history', async () => {
  const { w, store, add, returner, codes } = world();
  await add('t0', {}, { proof: false });
  w.readProof = () => {
    throw new RpcFailure('transport');
  };
  for (let i = 0; i < 9; i++) {
    await expect(returner.prove()).rejects.toBeInstanceOf(RpcFailure);
    w.now += 6 * HOUR;
  }
  expect(codes()).toEqual([]);
  w.readProof = null;
  await returner.prove();
  expect(store.dueProofs(w.now)).toMatchObject([{ ticket: 't0', purchase: 'bought t0' }]);
});

test('a waiting ticket resumes while another ticket completes', async () => {
  const { w, store, add, returner, run, closed } = world();
  await add('t0', {}, { proof: false });
  await add('t1');
  w.readProof = () => {
    throw new ProofReadPending();
  };
  await run(MINUTE);
  expect(closed()).toEqual(['t1']);
  expect(store.returns.missingProof(w.now)).toMatchObject({ ticket: 't0', reads: 0 });
  w.readProof = null;
  await returner.prove();
  store.markProofPublished('t0');
  await run(MINUTE);
  expect(closed()).toEqual(['t0', 't1']);
});

test('a search that reached its limit goes on the next UTC day from where it paused', async () => {
  const { w, store, add, returner, codes } = world();
  await add('t0', {}, { proof: false });
  w.readProof = () => {
    throw new HistorySearchPaused({ before: 'noise', settlement: 'settled' });
  };
  await returner.prove();
  expect(codes()).toEqual([]);
  const tomorrow = Math.ceil(w.now / (24 * HOUR)) * 24 * HOUR;
  expect(store.missingProofAt()).toBe(tomorrow);
  await returner.prove();
  expect(w.proofs).toHaveLength(1);
  w.now = tomorrow;
  await returner.prove();
  expect(w.proofs[1].search).toEqual({ before: 'noise', settlement: 'settled' });
  expect(w.events).toEqual([{ code: 'history-search-paused', ticket: 't0', days: 2 }]);
});

test('after a search without a result, the next one reads the whole history again', async () => {
  const { w, add, returner } = world();
  await add('t0', {}, { proof: false });
  const paused = { before: 'older', settlement: 'settled' };
  const answers = [new HistorySearchPaused(paused), new RpcFailure('transport'), new RpcFailure('history')];
  w.readProof = () => {
    throw answers.shift()!;
  };
  await returner.prove();
  w.now += DAY;
  // A failed request says nothing about the history, so the search goes on where it was.
  await expect(returner.prove()).rejects.toBeInstanceOf(RpcFailure);
  w.now += DAY;
  await returner.prove();
  w.now += DAY;
  w.readProof = null;
  await returner.prove();
  expect(w.proofs).toEqual([
    { closed: false, search: {} },
    { closed: false, search: paused },
    { closed: false, search: paused },
    { closed: true, search: {} },
  ]);
});

test('lost storage: claimed tickets that are still open are saved once', async () => {
  const { w, store, returner } = world();
  w.chain.set('found', { claimed: true, closed: false, expiry: -1n });
  await returner.recover();
  await returner.recover();
  expect(await store.settlement.load('found')).toMatchObject({ outcome: 'settled', claimState: 'done' });
  expect(store.unjudged()).toEqual([]);
  expect(store.returns.missingProof(w.now)?.ticket).toBe('found');
});
