import { expect, test } from 'bun:test';
import { BN, BorshCoder, type Idl } from '@anchor-lang/core';
import { PublicKey } from '@solana/web3.js';
import idl from '../client/idl/gacha.json';
import { RpcFailure } from '../scripts/ecvrf-settler';
import { createPoolFeed, poolSlice, type FeedEvent, type FeedSocket } from './feed';

const coder = new BorshCoder(idl as unknown as Idl).accounts;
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
    pool: 'pool',
    connect: () => {
      s.connections++;
      return s.connect();
    },
    clock: { now: () => s.now },
    onChange: () => void s.changes++,
    onTraffic: () => void s.traffic++,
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
      say({ method: 'accountNotification', params: { result: { value: { data: [data, 'base64'] } } } }),
    async connected() {
      feed.open();
      await settle();
      say({ id: 1, result: 7 });
      say({ id: 2, result: 8 });
    },
  };
}

test('it answers after both subscriptions, and names a purchase until it is settled', async () => {
  const { s, feed, say, settle, account } = fixture();
  expect(feed.state()).toBeNull();
  feed.open();
  feed.open();
  await settle();
  expect(s.connections).toBe(1);
  expect(s.sent.map(({ method }) => method)).toEqual(['accountSubscribe', 'slotSubscribe']);
  expect(s.sent[0].params).toEqual([
    'pool',
    { encoding: 'base64', commitment: 'finalized', dataSlice: poolSlice },
  ]);
  say({ id: 1, result: 7 });
  expect(feed.state()).toBeNull();
  say({ id: 2, result: 8 });
  expect(feed.state()).toEqual({ since: s.now, purchase: false });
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
    for (let i = 0; i < 10; i++, s.now += 4_000) slot();
    expect(feed.state()).not.toBeNull();
    s.now += 1_001;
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
  for (let i = 0; i < 150; i++, s.now += 4_000) slot();
  feed.distrust();
  const { connections } = s;
  s.now += 30_000;
  feed.open();
  expect(s.connections).toBe(connections + 1);
});

test('what an earlier connection still sends changes nothing', async () => {
  const { s, feed, settle, account, connected } = fixture();
  await connected();
  feed.close();
  account(await pool(1, 0));
  s.on!.close();
  expect(feed.state()).toBeNull();
  expect([s.changes, s.closed]).toEqual([0, 1]);
  // It was closed on purpose, so the next one may start at once.
  feed.open();
  feed.close();
  await settle();
  expect([s.connections, s.closed]).toEqual([2, 2]);
  expect(feed.state()).toBeNull();
  feed.distrust();
  expect(s.events).toEqual([{ code: 'feed-open' }]);
});

test('received data counts like the requests that it costs', async () => {
  const { s, slot, connected } = fixture();
  await connected();
  // 24 hours of slots.
  for (let i = 0; i < 345_600; i++) slot();
  expect(s.traffic).toBeGreaterThan(100);
  expect(s.traffic).toBeLessThan(300);
});
