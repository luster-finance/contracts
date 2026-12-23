import { expect, test } from 'bun:test';
import { createEcvrfWatch } from './ecvrf-watch';

const quoteLife = 90_000;

function fixture() {
  const s = {
    now: 1_000_000,
    until: 0,
    alarm: null as number | null,
    alarmsSet: 0,
    passes: 0,
    recoveries: 0,
    recoverable: true as boolean | number,
    head: null as string | null,
    headFails: false,
    work: [] as string[],
    failing: false,
    busy: true,
    checks: 0,
    duringIdle: undefined as (() => Promise<void>) | undefined,
    slowCheck: undefined as Promise<void> | undefined,
    background: [] as Promise<void>[],
  };
  const watch = createEcvrfWatch({
    clock: { now: () => s.now },
    intervalMs: () => 3_000,
    slowIntervalMs: 60_000,
    alarm: {
      next: async () => s.alarm,
      async set(at) {
        s.alarm = at;
        s.alarmsSet++;
      },
      async clear() {
        s.alarm = null;
      },
    },
    store: {
      watchUntil: async () => s.until,
      async extendWatch(until) {
        s.until = Math.max(s.until, until);
      },
    },
    settler: {
      async advanceAll() {
        // The next wake-up exists before any work that can fail.
        expect(s.alarm).toBe(s.now + 3_000);
        s.passes++;
        if (s.failing) throw new Error('storage');
        return s.busy;
      },
      async recover() {
        s.recoveries++;
        return s.recoverable;
      },
    },
    async checkAll() {
      s.checks++;
      await s.slowCheck;
    },
    background: (work) => void s.background.push(work),
    async hasWork() {
      return s.work.length > 0;
    },
    async queueHead() {
      await s.duringIdle?.();
      if (s.headFails) throw new Error('rpc');
      return s.head;
    },
  });
  /** Fire the alarm at its time. */
  async function fire() {
    if (s.alarm === null) return false;
    s.now = s.alarm;
    await watch.wake();
    return true;
  }
  return { s, watch, fire };
}

test('a reservation watches every three seconds until 30 seconds after the quote expires', async () => {
  const { s, watch, fire } = fixture();
  await watch.reserve(s.now + quoteLife);
  expect(s.alarm).toBe(s.now + 3_000);
  let last = 0;
  while (await fire()) last = s.now;
  expect(last).toBe(1_000_000 + quoteLife + 30_000);
  expect(s.passes).toBe(40);
});

test('the watch continues while a ticket or a record is unfinished, or the pool has a pending purchase', async () => {
  for (const [begin, end] of [
    [(s: Fixture) => void s.work.push('ticket'), (s: Fixture) => void (s.work = [])],
    [(s: Fixture) => void (s.head = 'ticket'), (s: Fixture) => void (s.head = null)],
    // An unreadable pool does not show that nothing is pending.
    [(s: Fixture) => void (s.headFails = true), (s: Fixture) => void (s.headFails = false)],
  ]) {
    const { s, watch, fire } = fixture();
    await watch.reserve(s.now);
    begin(s);
    s.now += 600_000;
    s.alarm = s.now;
    for (let i = 0; i < 3; i++) expect(await fire()).toBe(true);
    expect(s.alarm).not.toBeNull();
    end(s);
    await fire();
    expect(s.alarm).toBeNull();
  }
});
type Fixture = ReturnType<typeof fixture>['s'];

test('a failed pass keeps the next wake-up', async () => {
  const { s, watch, fire } = fixture();
  await watch.reserve(s.now);
  s.failing = true;
  s.now += 600_000;
  s.alarm = s.now;
  await fire();
  expect(s.alarm).toBe(s.now + 3_000);
});

test('a start scans for lost refunds and repeats a refused scan with its own backoff', async () => {
  const { s, watch, fire } = fixture();
  s.recoverable = false;
  await watch.start();
  expect(s.recoveries).toBe(1);
  expect(s.alarm).toBe(s.now + 3_000);
  s.head = 'ticket';
  for (let i = 0; i < 25; i++) await fire();
  expect(s.passes).toBe(25);
  // One scan a minute, while the queue head advances on every pass.
  expect(s.recoveries).toBe(2);
  s.recoverable = true;
  for (let i = 0; i < 40; i++) await fire();
  expect(s.recoveries).toBe(3);
});

test('a scan that succeeded is repeated at the time it names, also after the watch went idle', async () => {
  const { s, watch, fire } = fixture();
  const next = s.now + 50 * 60_000;
  s.recoverable = next;
  await watch.start();
  await fire();
  expect(s.recoveries).toBe(1);
  // The idle pool sleeps until the next scan and does not forget it.
  expect(s.alarm).toBe(next);
  s.recoverable = next + 50 * 60_000;
  await fire();
  expect(s.recoveries).toBe(2);
  expect(s.alarm).toBe(next + 50 * 60_000);
});

test('an idle watch keeps its alarm for the retry of a refused scan', async () => {
  const { s, watch, fire } = fixture();
  s.recoverable = false;
  await watch.start();
  const retry = s.now + 60_000;
  await fire();
  expect(s.alarm).toBe(retry);
  s.recoverable = true;
  await fire();
  expect(s.recoveries).toBe(2);
  expect(s.alarm).toBeNull();
});

test('a check that hangs on its RPC does not hold up settlement', async () => {
  const { s, watch, fire } = fixture();
  let finish = () => {};
  s.slowCheck = new Promise((resolve) => (finish = resolve));
  await watch.reserve(s.now + quoteLife);
  for (let i = 0; i < 5; i++) await fire();
  expect(s.passes).toBe(5);
  expect(s.checks).toBe(1);
  finish();
  await Promise.all(s.background);
  await fire();
  expect(s.checks).toBe(2);
});

test('frequent reservations do not postpone the next pass', async () => {
  const { s, watch } = fixture();
  await watch.reserve(s.now + quoteLife);
  const first = s.alarm;
  s.now += 1_000;
  await watch.reserve(s.now + quoteLife);
  expect(s.alarm).toBe(first);
  expect(s.until).toBe(s.now + quoteLife);
});

test('a reservation that arrives while the watch is stopping keeps it running', async () => {
  const { s, watch, fire } = fixture();
  await watch.reserve(s.now);
  s.now += 600_000;
  s.alarm = s.now;
  s.duringIdle = () => watch.reserve(s.now + quoteLife);
  await fire();
  expect(s.alarm).toBe(s.now + 3_000);
});

test('a pass that can move nothing waits a minute, and a reservation shortens the wait', async () => {
  const { s, watch, fire } = fixture();
  await watch.reserve(s.now);
  s.busy = false;
  s.work = ['stopped'];
  s.now += 600_000;
  s.alarm = s.now;
  await fire();
  expect(s.alarm).toBe(s.now + 60_000);
  s.now += 1_000;
  await watch.reserve(s.now + quoteLife);
  expect(s.alarm).toBe(s.now + 3_000);
  await fire();
  // A quote is open, so a purchase can arrive at any time.
  expect(s.alarm).toBe(s.now + 3_000);
});
