// 24 hours of buyers who reserve and never buy, with the real settler, watch, store and feed on a model chain.
import { expect, test } from 'bun:test';
import type { DrawOutcome } from '../scripts/ecvrf-check';
import type { EcvrfAdmission } from '../client/gacha.mjs';
import {
  createEcvrfSettler,
  RpcFailure,
  type PurchaseView,
  type SettlementChain,
} from '../scripts/ecvrf-settler';
import { createPoolFeed, type FeedSocket } from './feed';
import { LATE_SLOTS, REQUESTS_PER_SETTLEMENT } from './guard';
import { createPoolService, utcDay } from './service';
import { openSqliteHost } from './sqlite-host';
import { createPoolStore } from './store';

const DAY = 86_400_000;
const start = Math.floor(1_790_000_000_000 / DAY) * DAY;
const SLOT_MS = 250;
/** With a pass every three seconds, purchases then take 7 to 19 slots. On Devnet they took 12 to 19. */
const FINALITY = 6;
const LIMIT = 10_000;
const limits = {
  maxSameFailures: 3,
  maxRebuildsAfterLanding: 1,
  retryDelayMs: 10_000,
  haltedCheckMs: 600_000,
  unsupportedCheckMs: 3_600_000,
};

type Ticket = { id: string; accepted: number; settled: number; refunded: number; claimed: number };
type Feed =
  | 'works'
  /** The connection is refused, as with a 401 or a 429. */
  | 'refused'
  /** It closes a minute after every connection. */
  | 'drops'
  /** It stays connected and sends nothing more. */
  | 'stalls'
  /** Purchases arrive ten seconds late. */
  | 'late'
  /** It keeps sending slots and never names a purchase. */
  | 'silent'
  /** Somebody writes to the pool's account in every slot without a purchase. */
  | 'noisy';
type Plan = {
  /** Seconds between two reservations that nobody uses. */
  unusedEvery?: number;
  /** Seconds between two purchases of ordinary buyers. */
  buyEvery?: number;
  feed?: Feed;
  /** Milliseconds from midnight UTC. */
  from?: number;
  hours?: number;
};

async function run({ unusedEvery = 0, buyEvery = 0, feed: mode = 'works', from = 0, hours = 24 }: Plan) {
  const begin = start + from;
  const end = begin + hours * 3_600_000;
  let now = begin;
  let alarm: number | null = null;
  let lastEvent = begin;
  let sent = 0;
  const events: { at: number; code: string }[] = [];
  const tickets: Ticket[] = [];
  const statuses = new Map<string, { slot: number; error: null }>();
  const store = createPoolStore(openSqliteHost());
  const count = (requests = 1) => {
    for (let i = 0; i < requests; i++) store.countRequest('settle', utcDay(now));
  };
  const slotAt = (time: number) => 1_000 + Math.floor((time - start) / SLOT_MS);
  const slot = () => slotAt(now);
  const finalized = () => slot() - FINALITY;
  const find = (id: string) => tickets.find((ticket) => ticket.id === id)!;
  const stateAt = ({ settled, refunded }: Ticket, at: number): PurchaseView['state'] =>
    settled <= at ? 'settled' : refunded <= at ? 'refunded' : 'pending';
  const headAt = (at: number) =>
    tickets.slice(-3).find((ticket) => ticket.accepted <= at && stateAt(ticket, at) === 'pending')?.id ??
    null;
  const view = (ticket: Ticket) => ({
    state: stateAt(ticket, finalized()),
    purchase: {
      ticket: ticket.id,
      pool: 'pool',
      buyer: 'buyer',
      acceptedSlot: ticket.accepted,
      deadlineSlot: ticket.accepted + 96,
    },
  });

  // The whole settlement is counted when its ticket is first read, so its other calls are free here.
  const chain: SettlementChain = {
    async readPurchase(id) {
      count(REQUESTS_PER_SETTLEMENT);
      return view(find(id));
    },
    readAdmission: async (ticket) => ({ admission: { ticket } as EcvrfAdmission, withheld: null }),
    async readTicket({ ticket }) {
      const { claimed } = find(ticket);
      return { slot: finalized(), state: view(find(ticket)).state, claimed: claimed <= finalized() };
    },
    readStatuses: async (ids) =>
      new Map(ids.flatMap((id) => (statuses.has(id) ? [[id, statuses.get(id)!]] : []))),
    confirmedSlot: async () => slot(),
    finalizedBlockHeight: async () => finalized(),
    async queueHead() {
      if (!store.countUnfinished()) count();
      return headAt(finalized());
    },
    async unclaimedRefunds() {
      count();
      return [];
    },
    async build(purpose, { ticket }) {
      const signature = `${purpose} ${ticket} ${sent++}`;
      return { signature, transaction: signature, lastValidBlockHeight: slot() + 149, minContextSlot: 0 };
    },
    async send({ signature }) {
      const [purpose, id] = signature.split(' ');
      const ticket = find(id);
      const at = slot() + 1;
      const state = stateAt(ticket, at);
      const early = at < ticket.accepted + 96;
      if (purpose === 'settle' && state === 'pending' && early) ticket.settled = at;
      else if (purpose === 'refund' && state === 'pending' && !early) ticket.refunded = at;
      else if (purpose === 'claim' && state === 'refunded') ticket.claimed = at;
      else return { status: 'accepted' };
      statuses.set(signature, { slot: at, error: null });
      return { status: 'accepted' };
    },
  };

  // The provider's side of the feed. Slots are delivered in bulk whenever the clock moves.
  let socket: { on: Parameters<FeedSocket['listen']>[0]; since: number; head: string | null } | null = null;
  let connections = 0;
  function deliver() {
    if (!socket) return;
    const { on, since } = socket;
    if (mode === 'drops' && now - since > 60_000) {
      socket = null;
      return on.close();
    }
    if (mode === 'stalls' && now - since > 60_000) return;
    on.message(JSON.stringify({ method: 'slotNotification', params: { result: { slot: slot() } } }));
    const head = mode === 'silent' ? null : headAt(finalized() - (mode === 'late' ? 40 : 0));
    if (head === socket?.head && mode !== 'noisy') return;
    if (socket) socket.head = head;
    const data = Buffer.alloc(53);
    data[0] = tickets.length - Number(head !== null);
    data.writeUInt32LE(tickets.length, 49);
    const value = { data: [data.toString('base64'), 'base64'] };
    on.message(JSON.stringify({ method: 'accountNotification', params: { result: { value } } }));
  }
  async function connect(): Promise<FeedSocket> {
    connections++;
    count();
    if (mode === 'refused') throw new RpcFailure('transport');
    return {
      listen(on) {
        socket = { on, since: now, head: null };
      },
      send(message) {
        const { id } = JSON.parse(message) as { id: number };
        queueMicrotask(() => socket?.on.message(JSON.stringify({ id, result: id })));
      },
      close: () => void (socket = null),
    };
  }

  const clock = { now: () => now };
  const boot = () => {
    const settler = createEcvrfSettler({ store: store.settlement, chain, clock, limits, report() {} });
    const service: ReturnType<typeof createPoolService> = createPoolService({
      pool: 'pool',
      store,
      clock,
      alarm: {
        next: async () => alarm,
        set: async (at) => void (alarm = at),
        clear: async () => void (alarm = null),
      },
      settler,
      async checkAll() {
        for (const id of await store.checks.unpublished())
          if ((await store.settlement.load(id))?.finished) await store.checks.markPublished(id);
      },
      chain: {
        rightCluster: async () => (count(), true),
        rightPool: async () => (count(), true),
        servesHistory: async () => (count(2), true),
        readPurchase: chain.readPurchase,
        queueHead: chain.queueHead,
        finalizedSlot: async () => (count(), finalized()),
        async readOutcome(id) {
          const { settled, refunded } = find(id);
          const slot = Math.min(settled, refunded);
          const status = settled < refunded ? 'settled' : 'refunded';
          return { outcome: { status, signature: '', slot, slotHash: '' } as DrawOutcome };
        },
        feePayerBalance: async () => (count(), 100_000_000),
      },
      feed: createPoolFeed({
        pool: 'pool',
        connect,
        clock,
        report: ({ code }) => events.push({ at: now, code }),
        onChange: () => void (alarm = now),
        onTraffic: count,
      }),
      sources: ['settle'],
      limited: () => false,
      writeState: async () => {},
      config: {
        fingerprint: 1,
        issues: [],
        resumeStop: '',
        manualStop: false,
        drill: null,
        dailyRequests: LIMIT,
      },
      report: ({ code }) => events.push({ at: now, code }),
      background: () => {},
    });
    return service;
  };
  let service = boot();

  let requestId = 0;
  const reserve = async () =>
    (
      await service.reserve({
        pool: 'pool',
        requestId: (++requestId).toString(16).padStart(32, '0'),
        // The quotes of web last 90 seconds.
        expiresAt: Math.floor(now / 1_000) + 90,
      })
    ).state;

  let nextUnused = unusedEvery ? begin : Infinity;
  let nextBuyer = buyEvery ? begin + 600_000 : Infinity;
  let buysAt = Infinity;
  let nextStatus = begin;
  let nextCron = begin;
  let buyers = 0;
  let refused = 0;
  let alarms = 0;
  let requests = 0;
  while (true) {
    // While the feed is open, the slots of the provider arrive every second at least.
    const slots = socket ? now + 1_000 : Infinity;
    const next = Math.min(alarm ?? Infinity, nextUnused, nextBuyer, buysAt, nextStatus, nextCron, slots);
    if (next >= end) break;
    const day = utcDay(now);
    now = Math.max(now, next);
    if (utcDay(now) === day) requests = Math.max(requests, store.requests('settle', day));
    // An idle Durable Object loses its memory after ten seconds, unless it has an open connection.
    if (now - lastEvent > 10_000 && !socket) service = boot();
    lastEvent = now;
    deliver();
    await Promise.resolve();
    if (nextUnused <= now) {
      await reserve();
      nextUnused += unusedEvery * 1_000;
    } else if (nextBuyer <= now) {
      buyers++;
      nextBuyer += buyEvery * 1_000;
      if ((await reserve()) === 'reserved') buysAt = now + 7_000 + ((buyers * 977) % 3_000);
      else refused++;
    } else if (buysAt <= now) {
      buysAt = Infinity;
      expect(headAt(slot())).toBeNull();
      const never = Infinity;
      tickets.push({
        id: `t${tickets.length}`,
        accepted: slot(),
        settled: never,
        refunded: never,
        claimed: never,
      });
    } else if (nextStatus <= now) {
      await service.status('pool');
      nextStatus += 30_000;
    } else if (nextCron <= now) {
      await service.kick();
      nextCron += 600_000;
    } else if (alarm !== null && alarm <= now) {
      alarms++;
      await service.wake();
    }
  }
  const hoursAt = (code: string) => {
    const found = events.find((event) => event.code === code);
    return found ? Number(((found.at - begin) / 3_600_000).toFixed(1)) : null;
  };
  const settled = tickets.filter((ticket) => ticket.settled < Infinity);
  return {
    requests: Math.max(requests, store.requests('settle', utcDay(now))),
    /** Hours until new purchases stopped, or null. */
    limitAfter: hoursAt('request-limit'),
    stoppedAfter: hoursAt('stopped'),
    buyers,
    refused,
    slots: settled.length ? Math.max(...settled.map(({ settled, accepted }) => settled - accepted)) : null,
    refunds: tickets.filter(({ refunded }) => refunded < Infinity).length,
    open: tickets.filter(({ settled, claimed }) => settled === Infinity && claimed === Infinity).length,
    connections,
    alarms,
  };
}

const shown: Record<string, object> = {};
async function measure(name: string, plan: Plan) {
  const result = await run(plan);
  shown[name] = result;
  return result;
}
const HALF_HOUR = 1_800;

test('one buyer who reserves for 24 hours and never buys does not stop the others', async () => {
  expect(await measure('one', { unusedEvery: 100 })).toMatchObject({ limitAfter: null });
  const both = await measure('one, 48 purchases', { unusedEvery: 100, buyEvery: HALF_HOUR });
  expect(both).toMatchObject({ limitAfter: null, buyers: 48, refused: 0, refunds: 0, open: 0 });
  expect(both.slots).toBeLessThanOrEqual(48);
});

test('ten wallets behind three addresses do not stop the others', async () => {
  // Web gives one address five quotes a minute, so three addresses get one every four seconds.
  expect(await measure('ten', { unusedEvery: 4 })).toMatchObject({ limitAfter: null });
  const both = await measure('ten, 48 purchases', { unusedEvery: 4, buyEvery: HALF_HOUR });
  expect(both).toMatchObject({ limitAfter: null, buyers: 48, refused: 0, refunds: 0, open: 0 });
  expect(both.slots).toBeLessThanOrEqual(48);
});

test('reservations with pauses in which the worker forgets its memory do not stop the others', async () => {
  const plan = { unusedEvery: 135, buyEvery: HALF_HOUR };
  expect(await measure('pauses, 48 purchases', plan)).toMatchObject({ limitAfter: null, refused: 0 });
  const refused = await measure('pauses, 48 purchases, feed refused', { ...plan, feed: 'refused' });
  expect(refused.limitAfter ?? 24).toBeGreaterThan(14);
});

test('a day without unused reservations needs no feed', async () => {
  const plain = await measure('48 purchases', { buyEvery: HALF_HOUR });
  expect(plain).toMatchObject({ limitAfter: null, refused: 0, connections: 0 });
  expect(plain.slots).toBeLessThanOrEqual(19);
});

test('without a feed, purchases still settle before the late limit, and the pool closes much later', async () => {
  for (const feed of ['refused', 'drops', 'stalls'] as const) {
    const one = await measure(`one, 48 purchases, feed ${feed}`, { unusedEvery: 100, buyEvery: 1_800, feed });
    expect(one).toMatchObject({ stoppedAfter: null, refunds: 0, open: 0 });
    expect(one.slots).toBeLessThan(LATE_SLOTS);
    expect(one.limitAfter ?? 24).toBeGreaterThan(20);
    // The pause between two attempts grows to ten minutes.
    expect(one.connections).toBeLessThan(160);
  }
  const ten = await measure('ten, 48 purchases, feed refused', {
    unusedEvery: 4,
    buyEvery: HALF_HOUR,
    feed: 'refused',
  });
  expect(ten).toMatchObject({ stoppedAfter: null, refunds: 0, open: 0 });
  expect(ten.slots).toBeLessThan(LATE_SLOTS);
  expect(ten.limitAfter ?? 24).toBeGreaterThan(16);
});

test('a feed that is ten seconds late delays a settlement and stops nothing', async () => {
  const late = await measure('one, 48 purchases, feed late', {
    unusedEvery: 100,
    buyEvery: HALF_HOUR,
    feed: 'late',
  });
  expect(late).toMatchObject({ limitAfter: null, stoppedAfter: null, refused: 0, refunds: 0 });
  expect(late.slots).toBeLessThan(LATE_SLOTS);
});

test('a feed that never names a purchase still leaves every purchase settled or refunded', async () => {
  const silent = await measure('one, 48 purchases, feed silent', {
    unusedEvery: 100,
    buyEvery: HALF_HOUR,
    feed: 'silent',
  });
  expect(silent.open).toBe(0);
});

test('transfers to the account of the pool cause no reads', async () => {
  const noisy = await measure('one, 48 purchases, transfers', {
    unusedEvery: 100,
    buyEvery: HALF_HOUR,
    feed: 'noisy',
  });
  expect(noisy).toMatchObject({ limitAfter: null, refused: 0, refunds: 0 });
});

test('reservations that begin late in the day or pass midnight stop nothing', async () => {
  for (const from of [6, 18].map((hour) => hour * 3_600_000)) {
    const both = await measure(`one, 48 purchases, from ${from / 3_600_000}:00`, {
      unusedEvery: 100,
      buyEvery: HALF_HOUR,
      from,
    });
    expect(both).toMatchObject({ limitAfter: null, refused: 0, refunds: 0, open: 0 });
    expect(both.slots).toBeLessThanOrEqual(48);
  }
});

test('the day carries about 55 purchases next to unused reservations', async () => {
  const more = await measure('ten, 72 purchases', { unusedEvery: 4, buyEvery: 1_200 });
  expect(more.limitAfter).toBeGreaterThan(18);
  expect(more).toMatchObject({ refunds: 0, open: 0 });
  if (process.env.SHOW_BUDGET) console.table(shown);
});
