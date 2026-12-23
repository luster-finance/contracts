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
      if ((await reserve()) === 'reserved') buysAt = now + 7_000 + ((buyers * 7_919) % 30_000);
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

type Result = Awaited<ReturnType<typeof run>>;
const ONE = { unusedEvery: 100 };
/** Web gives one address five quotes a minute, so three addresses get one every four seconds. */
const TEN = { unusedEvery: 4 };
/** The worker forgets its memory between two of these. */
const PAUSES = { unusedEvery: 135 };
const buyEvery = 1_800;

const opens = { limitAfter: null, stoppedAfter: null, refused: 0, refunds: 0, open: 0 };
/** New purchases never stop, nobody is refused, and every purchase is on time. */
function unharmed(result: Result) {
  expect(result).toMatchObject(opens);
  expect(result.slots ?? 0).toBeLessThanOrEqual(48);
}
/** Purchases settle before the late limit, and new ones stop after `hours` at the earliest. */
const limited = (hours: number) => (result: Result) => {
  expect(result).toMatchObject({ stoppedAfter: null, refunds: 0, open: 0 });
  expect(result.slots ?? 0).toBeLessThan(LATE_SLOTS);
  expect(result.limitAfter ?? 24).toBeGreaterThan(hours);
};

const cases: Record<string, [plan: Plan, check: (result: Result) => void]> = {
  one: [ONE, unharmed],
  'one, 48 purchases': [{ ...ONE, buyEvery }, unharmed],
  ten: [TEN, unharmed],
  'ten, 48 purchases': [{ ...TEN, buyEvery }, unharmed],
  'ten, 72 purchases': [{ ...TEN, buyEvery: 1_200 }, limited(18)],
  'pauses, 48 purchases': [{ ...PAUSES, buyEvery }, unharmed],
  'one, 48 purchases, from 6:00': [{ ...ONE, buyEvery, from: 6 * 3_600_000 }, unharmed],
  'one, 48 purchases, from 18:00': [{ ...ONE, buyEvery, from: 18 * 3_600_000 }, unharmed],
  // A day without unused reservations stays within the share.
  '48 purchases': [
    { buyEvery },
    (result) => {
      unharmed(result);
      expect(result.connections).toBe(0);
      expect(result.slots).toBeLessThanOrEqual(19);
    },
  ],
  'one, 48 purchases, transfers': [{ ...ONE, buyEvery, feed: 'noisy' }, unharmed],
  'one, 48 purchases, feed late': [
    { ...ONE, buyEvery, feed: 'late' },
    (result) => {
      expect(result).toMatchObject(opens);
      expect(result.slots).toBeLessThan(LATE_SLOTS);
    },
  ],
  'one, feed refused': [{ ...ONE, feed: 'refused' }, unharmed],
  'one, 48 purchases, feed refused': [{ ...ONE, buyEvery, feed: 'refused' }, limited(20)],
  'one, 48 purchases, feed drops': [{ ...ONE, buyEvery, feed: 'drops' }, limited(20)],
  'one, 48 purchases, feed stalls': [{ ...ONE, buyEvery, feed: 'stalls' }, limited(20)],
  'ten, 48 purchases, feed refused': [{ ...TEN, buyEvery, feed: 'refused' }, limited(16)],
  'pauses, 48 purchases, feed refused': [{ ...PAUSES, buyEvery, feed: 'refused' }, limited(14)],
  // A missed purchase can be refunded, which stops the pool. No accepted purchase stays open.
  'one, 48 purchases, feed silent': [
    { ...ONE, buyEvery, feed: 'silent' },
    (result) => expect(result.open).toBe(0),
  ],
};

test.each(Object.keys(cases))(
  '24 hours: %s',
  async (name) => {
    const [plan, check] = cases[name];
    const result = await run(plan);
    // The table of docs/SETTLER.md.
    if (process.env.SHOW_BUDGET) {
      const { requests, limitAfter, stoppedAfter, refused, slots } = result;
      const end = stoppedAfter ?? limitAfter;
      const cells = [name, requests, end === null ? 'no' : `after ${end} hours`, refused, slots ?? '-'];
      console.log(`| ${cells.join(' | ')} |`);
    }
    check(result);
    if (plan.feed === undefined || plan.feed === 'noisy') return;
    // The pause between two attempts grows to ten minutes. A restart begins with a short one.
    if (plan.unusedEvery !== PAUSES.unusedEvery) expect(result.connections).toBeLessThan(160);
  },
  60_000,
);
