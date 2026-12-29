import { expect, test } from 'bun:test';
import { BN, BorshCoder, type Idl } from '@anchor-lang/core';
import { PublicKey } from '@solana/web3.js';
import { gachaProgram, poolAddress } from '../client/gacha.mjs';
import idl from '../client/idl/gacha.json';
import { RpcFailure } from '../scripts/ecvrf-settler';
import { createPoolFeed, poolSlice, purchaseTickets, type FeedEvent, type FeedSocket } from './feed';

const { accounts: coder, types } = new BorshCoder(idl as unknown as Idl);
const program = gachaProgram.toBase58();
const other = PublicKey.default.toBase58();
/** The event that the program writes for a purchase. */
function purchaseEvent(pool = poolAddress, receipt = PublicKey.default) {
  const data = types.encode('DrawRequested', {
    pool,
    receipt,
    buyer: PublicKey.default,
    request_id: Array(16).fill(0),
    seed: Array(32).fill(0),
    randomness: PublicKey.default,
    version: new BN(1),
    payment_mint: PublicKey.default,
    amount: new BN(1),
    ticket_price: new BN(1),
    deadline_slot: new BN(96),
  });
  const { discriminator } = idl.events.find(({ name }) => name === 'DrawRequested')!;
  return `Program data: ${Buffer.concat([Buffer.from(discriminator), data]).toString('base64')}`;
}
const within = (id: string, ...lines: string[]) => [
  `Program ${id} invoke [1]`,
  ...lines,
  `Program ${id} success`,
];
const purchased = { err: null, logs: within(program, purchaseEvent()) };
/** The account of the pool, or the part that the feed asks for. */
async function pool(queue: number, settled: number, whole = false) {
  const data = await coder.encode('Pool', {
    admin: PublicKey.default,
    seeded: 100,
    settled,
    root: Array(32).fill(255),
    available: new BN(2).pow(new BN(100)).subn(1),
    queue: Array(queue).fill(PublicKey.default),
  });
  const { offset, length } = poolSlice;
  return (whole ? data : data.subarray(offset, offset + length)).toString('base64');
}

function fixture() {
  const s = {
    now: 1_000_000,
    slot: 100,
    changes: 0,
    traffic: 0,
    logTraffic: 0,
    timers: [] as { at: number; run: () => void }[],
    connections: 0,
    closed: 0,
    sent: [] as { id: number; method: string; params: unknown[] }[],
    events: [] as FeedEvent[],
    on: null as null | Parameters<FeedSocket['listen']>[0],
    connect: async (): Promise<FeedSocket> => ({
      listen: (on) => void (s.on = on),
      send: (message) => void s.sent.push(JSON.parse(message)),
      close: () => void s.closed++,
    }),
  };
  const feed = createPoolFeed({
    pool: poolAddress.toBase58(),
    connect: () => {
      s.connections++;
      return s.connect();
    },
    clock: { now: () => s.now },
    onChange: () => void s.changes++,
    onTraffic: () => void s.traffic++,
    logTraffic: { count: () => void s.logTraffic++, today: () => s.logTraffic },
    later: (run, ms) => void s.timers.push({ at: s.now + ms, run }),
    report: (event) => s.events.push(event),
  });
  const say = (message: object) => s.on!.message(JSON.stringify({ jsonrpc: '2.0', ...message }));
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  return {
    s,
    feed,
    say,
    settle,
    slot: (slot = ++s.slot) => say({ method: 'slotNotification', params: { result: { slot } } }),
    account: (data: string) =>
      say({
        method: 'accountNotification',
        params: { result: { context: { slot: s.slot }, value: { data: [data, 'base64'] } } },
      }),
    async connected() {
      feed.open();
      await settle();
      for (const { id } of s.sent.splice(0)) say({ id, result: id + 6 });
    },
    logs: (value: object, rest = {}) =>
      say({ method: 'logsNotification', params: { result: { value }, ...rest } }),
    /** Let the time pass, with the timers that end in it. */
    pass(ms: number) {
      const end = s.now + ms;
      for (;;) {
        const next = s.timers.filter(({ at }) => at <= end).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        s.timers.splice(s.timers.indexOf(next), 1);
        s.now = next.at;
        next.run();
      }
      s.now = end;
    },
  };
}

test('it answers after all subscriptions, and names a purchase until it is settled', async () => {
  const { s, feed, say, settle, account } = fixture();
  expect(feed.state()).toBeNull();
  feed.open();
  feed.open();
  await settle();
  expect(s.connections).toBe(1);
  expect(s.sent.map(({ method }) => method)).toEqual(['accountSubscribe', 'slotSubscribe', 'logsSubscribe']);
  expect(s.sent[0].params).toEqual([
    poolAddress.toBase58(),
    { encoding: 'base64', commitment: 'finalized', dataSlice: poolSlice },
  ]);
  expect(s.sent[2].params).toEqual([{ mentions: [poolAddress.toBase58()] }, { commitment: 'finalized' }]);
  say({ id: 1, result: 7 });
  say({ id: 2, result: 8 });
  expect(feed.state()).toBeNull();
  say({ id: 3, result: 9 });
  expect(feed.state()).toMatchObject({ since: s.now, purchase: false });
  account(await pool(1, 0));
  account(await pool(1, 0));
  expect(feed.state()?.purchase).toBe(true);
  expect(s.changes).toBe(1);
  account(await pool(1, 1));
  expect(feed.state()?.purchase).toBe(false);
  expect(s.changes).toBe(1);
});

test('it reads the queue from the slice and from a whole account', async () => {
  for (const whole of [false, true])
    for (const [queue, settled, purchase] of [
      [0, 0, false],
      [1, 0, true],
      [24, 24, false],
      [25, 24, true],
    ] as const) {
      const { feed, account, connected } = fixture();
      await connected();
      account(await pool(queue, settled, whole));
      expect(feed.state()?.purchase).toBe(purchase);
    }
});

test('it is lost when the slots stop, repeat or never begin', async () => {
  for (const repeat of [false, true]) {
    const { s, feed, slot, connected } = fixture();
    await connected();
    for (let i = 0; i < 10; i++, s.now += 2_000) slot();
    expect(feed.state()).not.toBeNull();
    s.now += 3_001;
    // A node that has stopped can still send its last slot.
    if (repeat) slot(s.slot);
    expect(feed.state()).toBeNull();
    expect(s.events.at(-1)).toEqual({ code: 'feed-lost', reason: 'silent' });
    expect(s.closed).toBe(1);
  }
  const { s, feed } = fixture();
  s.connect = () => new Promise(() => {});
  feed.open();
  s.now += 5_001;
  expect(feed.state()).toBeNull();
  expect(s.events).toEqual([{ code: 'feed-lost', reason: 'silent' }]);
});

test('a closed, refused or unreadable feed is lost at once, with a fixed word', async () => {
  for (const [reason, end] of [
    ['closed', ({ s }: Fixture) => s.on!.close()],
    ['format', ({ s }: Fixture) => s.on!.message('https://rpc.example/?api-key=hidden')],
    ['format', ({ say }: Fixture) => say({ id: 1, error: { code: -32601, message: 'hidden' } })],
    ['format', ({ account }: Fixture) => account('AA==')],
  ] as const) {
    const f = fixture();
    await f.connected();
    end(f);
    expect(f.feed.state()).toBeNull();
    expect(f.s.changes).toBe(1);
    expect(f.s.events).toEqual([{ code: 'feed-open' }, { code: 'feed-lost', reason }]);
  }
  const { s, feed, settle } = fixture();
  s.connect = async () => {
    throw new RpcFailure('rateLimit');
  };
  feed.open();
  await settle();
  expect(s.events).toEqual([{ code: 'feed-lost', reason: 'rateLimit' }]);
});
type Fixture = ReturnType<typeof fixture>;

test('the pause between two attempts grows to ten minutes, and a long connection resets it', async () => {
  const { s, feed, slot, settle, connected } = fixture();
  const works = s.connect;
  s.connect = async () => {
    throw new RpcFailure('transport');
  };
  for (const pause of [30, 60, 120, 240, 480, 600, 600]) {
    const { connections } = s;
    feed.open();
    await settle();
    expect(s.connections).toBe(connections + 1);
    s.now += pause * 1_000 - 1;
    feed.open();
    expect(s.connections).toBe(connections + 1);
    s.now++;
  }
  s.connect = works;
  await connected();
  for (let i = 0; i < 300; i++, s.now += 2_000) slot();
  feed.distrust();
  const { connections } = s;
  s.now += 30_000;
  feed.open();
  expect(s.connections).toBe(connections + 1);
});

test('it closes five minutes after its last use, and what it still sends changes nothing', async () => {
  const { s, feed, settle, account, slot, pass, connected } = fixture();
  await connected();
  // Nobody asks for it any more.
  for (let i = 0; i < 151; i++) {
    slot();
    pass(2_000);
  }
  expect(s.closed).toBe(1);
  account(await pool(1, 0));
  s.on!.close();
  expect(feed.state()).toBeNull();
  expect([s.changes, s.closed]).toEqual([0, 1]);
  // It was closed on purpose, so the next one may start at once.
  feed.open();
  expect(s.connections).toBe(2);
  feed.distrust();
  await settle();
  // The connection that arrived too late is closed.
  expect([s.connections, s.closed]).toEqual([2, 2]);
  expect(feed.state()).toBeNull();
  expect(s.events).toEqual([{ code: 'feed-open' }, { code: 'feed-lost', reason: 'contradicted' }]);
});

test('received data counts like the requests that it costs', async () => {
  const { s, slot, connected } = fixture();
  await connected();
  // 24 hours of slots.
  for (let i = 0; i < 345_600; i++) slot();
  expect(s.traffic).toBeGreaterThan(100);
  expect(s.traffic).toBeLessThan(300);
});

test('received text counts in UTF-8 bytes', async () => {
  const { s, logs, connected } = fixture();
  await connected();
  const message = within(other, 'Program log: こんにちは、購入が確定しました');
  for (let i = 0; i < 800; i++) logs({ err: null, logs: message });
  expect([s.traffic, s.logTraffic]).toEqual([1, 1]);
});

test('a silent feed is lost without a pass of the worker', async () => {
  const { s, slot, pass, connected } = fixture();
  await connected();
  for (let i = 0; i < 8; i++) {
    pass(1_000);
    slot();
  }
  pass(5_000);
  expect([s.changes, s.closed]).toEqual([0, 0]);
  pass(1);
  expect([s.changes, s.closed]).toEqual([1, 1]);
  expect(s.events.at(-1)).toEqual({ code: 'feed-lost', reason: 'silent' });
  // The timer of an earlier connection does not touch the next one.
  pass(60_000);
  expect(s.changes).toBe(1);
});

test('only the loss of a working connection is remembered', async () => {
  const { s, feed, settle, connected } = fixture();
  const works = s.connect;
  s.connect = async () => {
    throw new RpcFailure('transport');
  };
  feed.open();
  await settle();
  expect(feed.lostAt()).toBe(0);
  s.connect = works;
  s.now += 30_000;
  await connected();
  s.now += 1_000;
  s.on!.close();
  expect(feed.lostAt()).toBe(s.now);
});

test('the logs name a purchase without the account', async () => {
  const { s, feed, logs, slot, connected } = fixture();
  await connected();
  s.now += 60_000;
  slot();
  expect(feed.state()?.until).toBe(s.now - 48_000);
  logs(purchased);
  // The deadline is about 24 seconds after the purchase.
  const ticket = PublicKey.default.toBase58();
  expect(feed.pending().tickets.get(ticket)).toBe(s.now + 30_000);
  expect(feed.state()?.purchase).toBe(false);
  expect(s.changes).toBe(1);
  // A settlement and a failed purchase cause no read.
  s.now += 60_000;
  slot();
  logs({ err: null, logs: within(program, 'Program log: Instruction: SettleEcvrf') });
  logs({ ...purchased, err: { InstructionError: [0, { Custom: 1 }] } });
  expect(feed.pending().tickets.size).toBe(0);
  expect(feed.state()?.purchase).toBe(false);
  expect(s.changes).toBe(1);
});

test('the account and logs report the same purchase independently', async () => {
  for (const [first, delay] of [
    ['account', 250],
    ['account', 1_000],
    ['logs', 250],
    ['logs', 1_000],
  ] as const) {
    const { s, feed, account, logs, slot, connected } = fixture();
    await connected();
    const opened = s.now;
    s.now += 60_000;
    slot();
    const bought = await pool(1, 0);
    const messages = [() => account(bought), () => logs(purchased)];
    if (first === 'logs') messages.reverse();
    messages[0]();
    expect(feed.state()?.since).toBe(opened);
    s.now += delay;
    messages[1]();
    expect(feed.state()).toMatchObject({ since: opened, purchase: true });
    const ticket = PublicKey.default.toBase58();
    expect([...feed.pending().tickets.keys()]).toEqual([ticket]);
    account(await pool(1, 1));
    expect(feed.state()).toMatchObject({ since: opened, purchase: false });
    // The logs alone can name the next purchase.
    const next = new PublicKey(1);
    logs({ err: null, logs: within(program, purchaseEvent(poolAddress, next)) });
    feed.acknowledge(ticket);
    expect([...feed.pending().tickets.keys()]).toEqual([next.toBase58()]);
  }
});

test('the pool keeps recent purchase observations after the subscription closes', async () => {
  const { s, feed, account, logs, connected } = fixture();
  await connected();
  account(await pool(1, 0));
  logs(purchased);
  s.on!.close();

  expect(feed.state()).toBeNull();
  expect([...feed.pending().tickets.keys()]).toEqual([PublicKey.default.toBase58()]);
  expect(feed.pending().accountUntil).toBe(s.now + 30_000);
});

test('a finalized pool read answers the carried account observation', async () => {
  const { s, feed, account, logs, connected } = fixture();
  await connected();
  account(await pool(1, 0));
  logs(purchased);
  s.on!.close();

  expect(feed.pending().accountUntil).toBe(s.now + 30_000);
  feed.reconcileAccount()?.(s.slot);
  expect(feed.pending().accountUntil).toBe(0);
  expect([...feed.pending().tickets.keys()]).toEqual([PublicKey.default.toBase58()]);
});

test('only the program can report a purchase from the pool', () => {
  const pool = poolAddress.toBase58();
  const event = purchaseEvent();
  const reports = (logs: string[]) => purchaseTickets(pool, { err: null, logs });
  const receipts = [PublicKey.default.toBase58()];
  expect(reports(purchased.logs)).toEqual(receipts);
  // After another instruction, or called by another program.
  expect(reports([...within(other), ...purchased.logs])).toEqual(receipts);
  expect(
    reports(within(other, `Program ${program} invoke [2]`, event, `Program ${program} success`)),
  ).toEqual(receipts);
  for (const logs of [
    [],
    [event],
    within(other, event),
    within(other, `Program log: Program ${program} invoke [2]`, event),
    within(other, `Program ${program} invoke [2]`, `Program ${program} success`, event),
    [...within(program), ...within(other, event)],
    within(program, purchaseEvent(PublicKey.default)),
    within(program, 'Program data: AAAA', 'Program data: ?', 'Program log: Instruction: RequestEcvrf'),
    [`Program ${other} success`, `Program ${other} success`],
  ])
    expect(reports(logs)).toEqual([]);
});

test('logs that others cause end at 20 MB a day, and the account stays', async () => {
  const { s, feed, logs, connected } = fixture();
  await connected();
  const noise = { err: null, logs: within(other, `Program log: ${'x'.repeat(9_000)}`) };
  let sent = 0;
  while (feed.state() && sent < 10_000) {
    logs(noise);
    sent++;
  }
  expect(sent * 9_000).toBeGreaterThan(19_000_000);
  expect(sent * 9_000).toBeLessThan(21_000_000);
  expect(s.events.at(-1)).toEqual({ code: 'feed-lost', reason: 'logs' });
  // They caused no read before that, and cost as much as 100 requests.
  expect([s.changes, s.traffic, s.logTraffic]).toEqual([1, 100, 100]);
  s.now += 30_000;
  feed.open();
  await new Promise((resolve) => setTimeout(resolve));
  expect(s.sent.map(({ method }) => method)).toEqual(['accountSubscribe', 'slotSubscribe']);
});

test('a connection that nobody waits for any more can fail to close', async () => {
  const { s, feed, settle } = fixture();
  let arrive: (socket: FeedSocket) => void = () => {};
  s.connect = () => new Promise((resolve) => (arrive = resolve));
  feed.open();
  s.now += 5_001;
  expect(feed.state()).toBeNull();
  // A socket that was never accepted refuses to be closed.
  arrive({
    listen: () => {},
    send: () => {},
    close() {
      s.closed++;
      throw new TypeError('Not accepted');
    },
  });
  await settle();
  expect(s.closed).toBe(1);
  expect(s.events).toEqual([{ code: 'feed-lost', reason: 'silent' }]);
});
