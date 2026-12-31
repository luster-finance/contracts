// 24 hours of buyers who reserve and never buy, with the real settler, watch, store and feed on a model chain.
import { expect, test } from 'bun:test';
import { BN, BorshCoder, type Idl } from '@anchor-lang/core';
import { PublicKey } from '@solana/web3.js';
import { gachaProgram, poolAddress, type EcvrfAdmission } from '../client/gacha.mjs';
import idl from '../client/idl/gacha.json';
import type { DrawOutcome } from '../scripts/ecvrf-check';
import { createEcvrfReturner, type ReturnChain } from '../scripts/ecvrf-returner';
import { newJob, type TicketView } from '../scripts/ecvrf-settlement';
import { createEcvrfSettler, RpcFailure, type SettlementChain } from '../scripts/ecvrf-settler';
import { createPoolFeed, type FeedSocket } from './feed';
import {
  LATE_SLOTS,
  REQUESTS_PER_SETTLEMENT,
  RETURN_REQUESTS_PER_DAY,
  WINNER_REQUESTS_PER_DAY,
} from './guard';
import { createPoolService, utcDay, type ReturnRun, type WinnerRun } from './service';
import { openSqliteHost } from './sqlite-host';
import { createPoolStore } from './store';

// One day of the model takes seconds of computing, and minutes on a machine that is busy with other work. So the tests of
// whole days have ten minutes. `run` ends a model whose alarm makes no progress, but a call that never answers waits for
// the limit of its test.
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
  deferredClaimMs: 5_400_000,
  unsupportedCheckMs: 3_600_000,
};

/**
 * Milliseconds from a quote to its purchase, 7 to 37 seconds. Each purchase moves the times of the reads
 * after it, so an even step would meet them at the same moment every time.
 */
const buyingTime = (buyer: number) => 7_000 + ((buyer * buyer * 7_919) % 30_000);

type Ticket = {
  id: string;
  accepted: number;
  settled: number;
  refunded: number;
  claimed: number;
  closed: number;
};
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
  /** Somebody writes to the pool's account in every slot, and names it in 20 KB of logs a second. */
  | 'noisy';
type PoolRead = {
  at: number;
  worker: number;
  subscribed: boolean;
  reservations: { request_id: string; expires_at: number }[];
  watchReads: number;
  previousWatchReads: number;
};
type Plan = {
  /** Seconds between two reservations that nobody uses. */
  unusedEvery?: number;
  /** How many of them come at once. */
  burst?: number;
  /** Seconds between two purchases of ordinary buyers. */
  buyEvery?: number;
  feed?: Feed;
  /** Milliseconds from midnight UTC. */
  from?: number;
  hours?: number;
  /** One purchase this many seconds after the start, with the share of the day spent. */
  buyAt?: number;
  /** Messages about that purchase that never arrive. */
  lost?: readonly ('account' | 'logs')[];
  /** How the connection ends before that purchase, and how many seconds before it. */
  ends?: 'closed' | 'stalled';
  endsBefore?: number;
  /** Slots by which the node that answers over HTTP is behind the feed. */
  behind?: number;
  /** Slots by which one of the two messages about each purchase arrives after the other. */
  accountLate?: number;
  logsLate?: number;
  /** Send the proceeds of wins, and begin with this many unpaid ones. */
  wins?: boolean;
  backlog?: number;
  buyFrom?: number;
  /** Return the deposits too. */
  returns?: boolean;
  /** Hours between which the RPC answers nothing. */
  outage?: readonly [from: number, to: number];
  /** Hours until which every transaction of a return is lost. */
  returnsLostUntil?: number;
  /** Hours after which nobody reserves or buys. */
  quietAfter?: number;
  observePoolRead?: (read: PoolRead) => void;
};

/** The size of real messages, because the provider bills it. */
const slotMessage = (slot: number) =>
  JSON.stringify({
    jsonrpc: '2.0',
    method: 'slotNotification',
    params: { result: { slot, parent: slot - 1, root: slot - 32 }, subscription: 1_000_000 },
  });
const accountMessage = (slot: number, data: Buffer) =>
  JSON.stringify({
    jsonrpc: '2.0',
    method: 'accountNotification',
    params: {
      result: {
        context: { slot },
        value: {
          lamports: 100_000_000,
          data: [data.toString('base64'), 'base64'],
          owner: gachaProgram.toBase58(),
          executable: false,
          rentEpoch: 2 ** 53,
          space: 5_000,
        },
      },
      subscription: 1_000_001,
    },
  });
const logsMessage = (slot: number, logs: string[]) =>
  JSON.stringify({
    jsonrpc: '2.0',
    method: 'logsNotification',
    params: {
      result: { context: { slot }, value: { signature: 'x'.repeat(88), err: null, logs } },
      subscription: 1_000_002,
    },
  });
const { discriminator } = idl.events.find(({ name }) => name === 'DrawRequested')!;
const { types } = new BorshCoder(idl as unknown as Idl);
const program = gachaProgram.toBase58();
const zero = PublicKey.default;
const purchaseLogs = (ticket: string) => [
  `Program ${program} invoke [1]`,
  `Program data: ${Buffer.concat([
    Buffer.from(discriminator),
    types.encode('DrawRequested', {
      pool: poolAddress,
      receipt: new PublicKey(ticket),
      buyer: zero,
      request_id: Array(16).fill(0),
      seed: Array(32).fill(0),
      randomness: zero,
      version: new BN(1),
      payment_mint: zero,
      amount: new BN(1),
      ticket_price: new BN(1),
      deadline_slot: new BN(96),
    }),
  ]).toString('base64')}`,
  `Program ${program} success`,
];
const noise = [`Program ${zero} invoke [1]`, `Program log: ${'x'.repeat(9_800)}`, `Program ${zero} success`];

async function run({
  unusedEvery = 0,
  burst = 1,
  buyEvery = 0,
  feed: mode = 'works',
  from = 0,
  hours = 24,
  wins = false,
  backlog = 0,
  buyFrom = from,
  quietAfter = Infinity,
  returns = false,
  outage,
  returnsLostUntil = 0,
  buyAt,
  lost = [],
  ends,
  endsBefore = 1,
  behind = 0,
  accountLate = 0,
  logsLate = 0,
  observePoolRead,
}: Plan) {
  const begin = start + from;
  const end = begin + hours * 3_600_000;
  let now = begin;
  let alarm: number | null = null;
  let lastEvent = begin;
  let sent = 0;
  let worker = 0;
  const events: { at: number; code: string }[] = [];
  const admitted: number[] = [];
  const competingPurchases = new Set<string>();
  const pending: Promise<void>[] = [];
  const tickets: Ticket[] = [];
  const statuses = new Map<string, { slot: number; error: null }>();
  const storage = openSqliteHost();
  const store = createPoolStore(storage, { mode: returns ? 'all' : 'off' });
  const countTraffic = (requests = 1) => {
    for (let i = 0; i < requests; i++) store.countRequest('settle', utcDay(now));
  };
  const hour = () => (now - begin) / 3_600_000;
  function up() {
    if (outage && hour() >= outage[0] && hour() < outage[1]) throw new RpcFailure('transport');
  }
  const count = (requests = 1) => {
    countTraffic(requests);
    up();
  };
  const slotAt = (time: number) => 1_000 + Math.floor((time - start) / SLOT_MS);
  const slot = () => slotAt(now);
  const finalized = () => slot() - FINALITY;
  const find = (id: string) => tickets.find((ticket) => ticket.id === id)!;
  const stateAt = ({ settled, refunded }: Ticket, at: number): TicketView['state'] =>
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
  for (let i = 0; i < backlog; i++) {
    const ticket = {
      id: `old${i}`,
      accepted: i + 1,
      settled: i + 20,
      refunded: Infinity,
      claimed: Infinity,
      closed: Infinity,
    };
    tickets.push(ticket);
    await store.settlement.save(
      { ...newJob(view(ticket).purchase), finished: true, outcome: 'settled', claimState: 'pending' },
      { recovered: true },
    );
  }

  // The whole settlement is counted when its ticket is first read, so its other calls are free here.
  const chain: SettlementChain = {
    async readPurchase(id) {
      count(REQUESTS_PER_SETTLEMENT);
      return view(find(id));
    },
    readAdmission: async (ticket) => ({ admission: { ticket } as EcvrfAdmission, withheld: null }),
    readOutcome: async () => ({ outcome: { status: 'settled' } }),
    async readTicket({ ticket }) {
      up();
      const { claimed } = find(ticket);
      const { state } = view(find(ticket));
      return { slot: finalized(), state, claimed: claimed <= finalized(), treasury: 'treasury' };
    },
    readStatuses: async (ids) =>
      new Map(ids.flatMap((id) => (statuses.has(id) ? [[id, statuses.get(id)!]] : []))),
    confirmedSlot: async () => slot(),
    finalizedBlockHeight: async () => finalized(),
    async queueHead() {
      if (!store.countUnfinished()) count();
      observePoolRead?.({
        at: now,
        worker,
        subscribed: socket !== null,
        reservations: storage.sql
          .exec('SELECT request_id, expires_at FROM reservations')
          .toArray() as PoolRead['reservations'],
        watchReads: store.watchReads(utcDay(now)),
        previousWatchReads: store.watchReads(utcDay(now) - 1),
      });
      return headAt(finalized() - behind);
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
      else if (purpose === 'claim' && state !== 'pending') ticket.claimed = at;
      else return { status: 'accepted' };
      statuses.set(signature, { slot: at, error: null });
      return { status: 'accepted' };
    },
  };

  /** The same calls for winners' claims, each with the requests that pool.ts and the relayer send for it. */
  function returnCalls() {
    let run: ReturnRun;
    let cluster = false;
    const request = () => (run.request(), up());
    const claims = new Map<string, { ticket: Ticket; claim: boolean }[]>();
    const calls: ReturnChain = {
      async readDeposits(asked) {
        request();
        return {
          slot: finalized(),
          clock: { slot: finalized(), time: Math.floor(now / 1_000) },
          deposits: asked.map(({ ticket, deadlineSlot }) => {
            const { closed, claimed } = find(ticket);
            if (closed <= finalized()) return { state: 'closed' };
            const open = { recipient: 'treasury', closableAfter: deadlineSlot + 256, expiry: -1n };
            return { state: 'open', claimed: claimed <= finalized(), ...open };
          }),
        };
      },
      async feePayerBalance() {
        request();
        return 100_000_000;
      },
      async buildReturn(items) {
        if (!cluster) request();
        cluster = true;
        request();
        const signature = `return ${sent++}`;
        claims.set(
          signature,
          items.map(({ purchase, claimTo }) => ({ ticket: find(purchase.ticket), claim: !!claimTo })),
        );
        return { signature, transaction: signature, lastValidBlockHeight: slot() + 149, minContextSlot: 0 };
      },
      async send({ signature }) {
        request();
        if (hour() < returnsLostUntil) return { status: 'unknown', reason: 'transport' };
        const at = slot() + 1;
        for (const { ticket, claim } of claims.get(signature)!) {
          // The contract refuses a second claim, a close of an unclaimed ticket and one that is too early.
          expect(at).toBeGreaterThan(ticket.accepted + 96 + 256);
          expect(ticket.claimed < Infinity).toBe(!claim);
          if (claim) ticket.claimed = at;
          ticket.closed = at;
        }
        statuses.set(signature, { slot: at, error: null });
        return { status: 'accepted' };
      },
      async finalizedBlockHeight() {
        request();
        return finalized();
      },
      async readStatuses(ids) {
        request();
        return chain.readStatuses(ids);
      },
      async readProof(id) {
        // Read the slot, purchase and settlement, then check the two signatures together.
        for (let i = 0; i < 4; i++) request();
        return { purchase: id, body: '{}', slot: finalized() };
      },
      readPurchase: chain.readPurchase,
      async unreturned() {
        request();
        return [];
      },
    };
    return { calls, use: (next: ReturnRun) => void (run = next), run: () => run };
  }
  function winnerCalls() {
    let run: WinnerRun;
    let cluster = false;
    const counted =
      <A extends unknown[], T>(call: (...values: A) => Promise<T>) =>
      (...values: A) => (run.request(), call(...values));
    const calls: SettlementChain = {
      ...chain,
      readTicket: counted(chain.readTicket),
      finalizedBlockHeight: counted(chain.finalizedBlockHeight),
      readStatuses: counted(chain.readStatuses),
      confirmedSlot: counted(chain.confirmedSlot),
      async build(...values) {
        // The genesis hash once for each process, and a blockhash. `winner` replaces the read of the ticket.
        if (!cluster) run.request();
        cluster = true;
        run.request();
        expect(values[2].winner).toBeDefined();
        return chain.build(...values);
      },
      async send(attempt, options) {
        run.request();
        if (!run.maySend(100_000_000, attempt.signature)) return { status: 'unknown', reason: 'budget' };
        run.request();
        run.invalidateBalance();
        return chain.send(attempt, options);
      },
    };
    return { calls, use: (next: WinnerRun) => void (run = next) };
  }

  // The provider's side of the feed. Everything since the last event is delivered whenever the clock moves.
  let socket: {
    on: Parameters<FeedSocket['listen']>[0];
    since: number;
    slot: number;
    head: string | null;
    logs: boolean;
    stalled: boolean;
  } | null = null;
  let ended = !ends;
  let connections = 0;
  let contradictions = 0;
  const timers: { at: number; run: () => void }[] = [];
  function deliver() {
    if (!socket) return;
    const feed = socket;
    if (mode === 'drops' && now - feed.since > 60_000) {
      socket = null;
      return feed.on.close();
    }
    if (!ended && now >= begin + (buyAt! - endsBefore) * 1_000) {
      ended = true;
      feed.stalled = ends === 'stalled';
      if (feed.stalled) return;
      socket = null;
      return feed.on.close();
    }
    if (feed.stalled || (mode === 'stalls' && now - feed.since > 60_000)) return;
    const delay = mode === 'late' ? 40 : 0;
    while (socket === feed && feed.slot < slot()) {
      const at = ++feed.slot;
      feed.on.message(slotMessage(at));
      const bought = tickets.find(({ accepted }) => accepted === at - FINALITY - delay - logsLate);
      const announced = mode !== 'silent' && !lost.includes('logs');
      if (bought && announced && feed.logs) feed.on.message(logsMessage(at, purchaseLogs(bought.id)));
      if (mode === 'noisy' && feed.logs && at % 2 === 0) feed.on.message(logsMessage(at, noise));
      const head = mode === 'silent' ? null : headAt(at - FINALITY - delay - accountLate);
      if (head === feed.head && mode !== 'noisy') continue;
      feed.head = head;
      if (head !== null && lost.includes('account')) continue;
      const data = Buffer.alloc(53);
      data[0] = tickets.length - Number(head !== null);
      data.writeUInt32LE(tickets.length, 49);
      feed.on.message(accountMessage(at, data));
    }
  }
  async function connect(): Promise<FeedSocket> {
    connections++;
    count();
    if (mode === 'refused') throw new RpcFailure('transport');
    return {
      listen(on) {
        // A subscription tells only what changes after it, so a purchase before it is not announced.
        const head = headAt(finalized());
        socket = { on, since: now, slot: slot(), head, logs: false, stalled: false };
      },
      send(message) {
        const { id, method } = JSON.parse(message) as { id: number; method: string };
        if (method === 'logsSubscribe') socket!.logs = true;
        queueMicrotask(() => socket?.on.message(JSON.stringify({ id, result: id })));
      },
      close: () => void (socket = null),
    };
  }

  const clock = { now: () => now };
  const boot = () => {
    worker++;
    const winner = winnerCalls();
    const settler = createEcvrfSettler({
      store: store.settlement,
      chain,
      clock,
      limits,
      report() {},
      winnerChain: winner.calls,
    });
    const deposits = returnCalls();
    const returner = createEcvrfReturner({
      chain: deposits.calls,
      store: store.returns,
      clock,
      maySpend: (balance) => deposits.run().maySpend(balance),
      onSpend: () => deposits.run().invalidateBalance(),
      report({ code }) {
        if (code !== 'returned') events.push({ at: now, code });
      },
    });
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
      ...(wins && {
        claims: {
          advance(ticket, run) {
            winner.use(run);
            return settler.advanceClaim(ticket);
          },
          async recover(run) {
            run.request();
            return true;
          },
          advanceRefund: settler.advanceClaim,
          feeLamports: 5_000,
        } satisfies NonNullable<Parameters<typeof createPoolService>[0]['claims']>,
      }),
      ...(returns && {
        returns: {
          enabled: true,
          advance: (run) => (deposits.use(run), returner.advance()),
          recover: (run) => (deposits.use(run), returner.recover()),
        } satisfies NonNullable<Parameters<typeof createPoolService>[0]['returns']>,
        publishProof: async () => null,
      }),
      async checkAll() {
        for (const id of await store.checks.unpublished(Date.now())) {
          if (!(await store.settlement.load(id))?.finished) continue;
          if (returns)
            await store.returns.saveProof(id, { purchase: id, body: '{}', slot: finalized() }, now);
          await store.checks.markPublished(id);
        }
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
        pool: poolAddress.toBase58(),
        connect,
        clock,
        report(event) {
          events.push({ at: now, code: event.code });
          if (event.code === 'feed-lost' && event.reason === 'contradicted') contradictions++;
        },
        onChange: () => void service.notifyPurchase(),
        onTraffic: countTraffic,
        logTraffic: {
          count: () => store.countLogTraffic(utcDay(now)),
          today: () => store.logTraffic(utcDay(now)),
        },
        later: (run, ms) => void timers.push({ at: now + ms, run }),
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
      background: (work) => {
        if (wins) pending.push(work);
      },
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
  let nextBuyer = buyEvery ? start + buyFrom + 600_000 : Infinity;
  let buysAt = buyAt === undefined ? Infinity : begin + buyAt * 1_000;
  if (buyAt !== undefined) for (let i = 0; i < 4_000; i++) store.countWatchRead(utcDay(begin));
  let nextStatus = begin;
  let nextCron = begin;
  let buyers = 0;
  let refused = 0;
  let alarms = 0;
  let requests = 0;
  const returnRequests: number[] = [];
  const hourOf = (slot: number) => ((slot - 1_000) * SLOT_MS - from) / 3_600_000;
  while (true) {
    // While the feed is open, every slot of the provider arrives on its own.
    const slots = socket ? now + SLOT_MS : Infinity;
    const next = Math.min(
      alarm ?? Infinity,
      nextUnused,
      nextBuyer,
      buysAt,
      nextStatus,
      nextCron,
      slots,
      ...timers.map(({ at }) => at),
    );
    if (next >= end) break;
    if (next >= begin + quietAfter * 3_600_000) nextUnused = nextBuyer = Infinity;
    const day = utcDay(now);
    now = Math.max(now, next);
    if (utcDay(now) === day) requests = Math.max(requests, store.requests('settle', day));
    returnRequests[utcDay(now) - utcDay(begin)] = store.returnRequests(utcDay(now));
    // An idle Durable Object loses its memory after ten seconds, unless it has an open connection.
    if (now - lastEvent > 10_000 && !socket) service = boot();
    lastEvent = now;
    deliver();
    await Promise.resolve();
    const timer = timers.findIndex(({ at }) => at <= now);
    if (timer >= 0) {
      timers.splice(timer, 1)[0].run();
    } else if (nextUnused <= now) {
      for (let i = 0; i < burst; i++) await reserve();
      nextUnused += unusedEvery * 1_000;
    } else if (nextBuyer <= now) {
      buyers++;
      nextBuyer += buyEvery * 1_000;
      if ((await reserve()) === 'reserved') {
        admitted.push(buyers);
        buysAt = now + buyingTime(buyers);
      } else refused++;
    } else if (buysAt <= now) {
      buysAt = Infinity;
      expect(headAt(slot())).toBeNull();
      const never = Infinity;
      const id = new PublicKey(tickets.length + 1).toBase58();
      if (store.claimQueue(now, 'pending').n > 1) competingPurchases.add(id);
      tickets.push({
        id,
        accepted: slot(),
        settled: never,
        refunded: never,
        claimed: never,
        closed: never,
      });
    } else if (nextStatus <= now) {
      await service.status('pool');
      nextStatus += 30_000;
    } else if (nextCron <= now) {
      await service.kick();
      nextCron += 600_000;
    } else if (alarm !== null && alarm <= now) {
      alarms++;
      if (alarms > 60_000) throw new Error('The alarm repeats without progress');
      await service.wake();
    }
    while (pending.length) await Promise.all(pending.splice(0));
  }
  const hoursAt = (code: string) => {
    const found = events.find((event) => event.code === code);
    return found ? Number(((found.at - begin) / 3_600_000).toFixed(1)) : null;
  };
  const settled = tickets.slice(backlog).filter((ticket) => ticket.settled < Infinity);
  const unpaid = tickets.filter(({ settled, claimed }) => settled < Infinity && claimed === Infinity).length;
  return {
    requests: Math.max(requests, store.requests('settle', utcDay(now))),
    /** Hours until new purchases stopped, or null. */
    limitAfter: hoursAt('request-limit'),
    stoppedAfter: hoursAt('stopped'),
    buyers,
    admitted,
    claimed: tickets.filter(({ claimed }) => claimed < Infinity).length,
    claimRequests: store.winnerRequests(utcDay(now)),
    returnRequests,
    /** In the order of their returns. */
    returned: tickets
      .filter(({ closed }) => closed < Infinity)
      .toSorted((a, b) => a.closed - b.closed || a.accepted - b.accepted)
      .map(({ id }) => id),
    /** Seconds from the purchase to its return, without the older tickets. */
    returnedAfter: tickets
      .slice(backlog)
      .filter(({ closed }) => closed < Infinity)
      .map(({ closed, accepted }) => ((closed - accepted) * SLOT_MS) / 1_000)
      .toSorted((a, b) => a - b),
    accepted: tickets.length - backlog,
    lastAccepted: tickets.at(-1) ? hourOf(tickets.at(-1)!.accepted) : null,
    codes: events.map(({ code }) => code),
    /** Hours until the first claim landed. Infinity when none did. */
    firstClaimAfter: Math.min(...tickets.map(({ claimed }) => claimed)) / (4 * 3_600),
    refused,
    slots: settled.length ? Math.max(...settled.map(({ settled, accepted }) => settled - accepted)) : null,
    competingSlots: settled
      .filter(({ id }) => competingPurchases.has(id))
      .map(({ settled, accepted }) => settled - accepted),
    paid: tickets
      .filter(({ settled, claimed }) => settled < Infinity && claimed < Infinity)
      .toSorted((a, b) => a.claimed - b.claimed)
      .map(({ id }) => id),
    /** Paid, but not read back yet. */
    unread: store.claimQueue(now, 'pending').n - unpaid,
    unpaid,
    refunds: tickets.filter(({ refunded }) => refunded < Infinity).length,
    open: tickets.filter(({ settled, claimed }) => settled === Infinity && claimed === Infinity).length,
    connections,
    contradictions,
    alarms,
  };
}

type Result = Awaited<ReturnType<typeof run>>;
const ONE = { unusedEvery: 100 };
/** Web gives one address five quotes a minute, so three addresses get one every four seconds. */
const TEN = { unusedEvery: 4 };
/** The worker forgets its memory between two of these. */
const PAUSES = { unusedEvery: 135 };
/** Three wallets behind three addresses. Between two of these, every reservation has ended. */
const BURSTS = { unusedEvery: 135, burst: 13 };
const buyEvery = 1_800;

/** As many unpaid wins as Devnet had on 2026-12-23. */
const BACKLOG = 9;
const old = Array.from({ length: BACKLOG }, (_, i) => `old${i}`);

test.each([
  ['even', { ...TEN, buyEvery }],
  ['late', { ...BURSTS, buyFrom: 23 * 3_600_000 + 2 * 60_000, buyEvery: 60 }],
  ['highest requests', { ...PAUSES, buyEvery, feed: 'refused' }],
] satisfies [string, Plan][])(
  'winner claims preserve admissions on a %s day',
  async (name, plan) => {
    const baseline = await run(plan);
    const withClaims = await run({ ...plan, wins: true, backlog: BACKLOG });
    expect(withClaims.admitted).toEqual(baseline.admitted);
    expect(withClaims.claimRequests).toBeLessThanOrEqual(WINNER_REQUESTS_PER_DAY);
    expect(withClaims.unread).toBeLessThanOrEqual(1);
    if (name === 'even') {
      expect(withClaims.claimed).toBeGreaterThan(0);
      expect(withClaims.slots!).toBeLessThanOrEqual(48);
      expect(withClaims.competingSlots.length).toBeGreaterThan(0);
      expect(Math.max(...withClaims.competingSlots)).toBeLessThanOrEqual(48);
      expect(withClaims.paid.slice(0, BACKLOG)).toEqual(old);
    }
    if (process.env.SHOW_BUDGET)
      console.log({
        name,
        baseline: baseline.requests,
        withClaims: withClaims.requests,
        admitted: withClaims.admitted.length,
        claimed: withClaims.claimed,
        claimRequests: withClaims.claimRequests,
        firstClaimAfter: withClaims.firstClaimAfter,
        unpaid: withClaims.unpaid,
        slots: withClaims.slots,
      });
  },
  600_000,
);

test('wins that a full day left unpaid are paid on the next quiet one, the oldest first', async () => {
  const full: Plan = { ...PAUSES, buyEvery, feed: 'refused', wins: true, backlog: BACKLOG };
  const first = await run(full);
  expect(first.paid).toEqual([]);
  expect(first.unpaid).toBe(BACKLOG + first.admitted.length);
  const both = await run({ ...full, hours: 48, quietAfter: 24 });
  expect(both.paid.slice(0, BACKLOG)).toEqual(old);
  expect(both.claimRequests).toBeLessThanOrEqual(WINNER_REQUESTS_PER_DAY);
  expect(both.paid.length + both.unpaid).toBe(first.unpaid);
  if (process.env.SHOW_BUDGET)
    console.log({
      name: 'quiet day',
      paid: both.paid.length,
      unpaid: both.unpaid,
      claimRequests: both.claimRequests,
    });
  // An old claim takes six requests: its ticket, the genesis hash, a blockhash, a balance, a send and the ticket.
  expect(both.paid.length).toBeGreaterThan(25);
}, 600_000);

/** The older tickets of Devnet, of which two were claimed. */
const OPEN = 11;
test.each([
  ['even', { buyEvery }],
  ['last hour', { buyEvery: 75, buyFrom: 22.8 * 3_600_000 }],
  ['first hour', { buyEvery: 75, quietAfter: 1.16 }],
  ['highest requests', { ...PAUSES, buyEvery, feed: 'refused' }],
  ['even, ten who never buy', { ...TEN, buyEvery }],
  ['RPC fails for two hours', { ...PAUSES, buyEvery, outage: [6.01, 8.01] }],
] satisfies [string, Plan][])(
  'returns change no purchase: %s',
  async (name, plan) => {
    const without = await run({ ...plan, wins: true, backlog: OPEN });
    const result = await run({ ...plan, wins: true, backlog: OPEN, returns: true });
    if (process.env.SHOW_BUDGET) {
      const { requests, returnRequests, admitted, returned, returnedAfter, slots } = result;
      const middle = returnedAfter[Math.floor(returnedAfter.length / 2)];
      const cells = [name, admitted.length, without.admitted.length, returned.length, middle];
      console.log(
        `| ${[...cells, returnedAfter.at(-1), requests, without.requests, returnRequests, slots, without.slots].join(' | ')} |`,
      );
    }
    expect(result.admitted).toEqual(without.admitted);
    expect(result.refused).toBe(without.refused);
    expect(result.refunds).toBe(without.refunds);
    expect(result.slots!).toBeLessThanOrEqual(without.slots!);
    expect(result.requests).toBeLessThanOrEqual(10_000);
    for (const used of result.returnRequests) expect(used).toBeLessThanOrEqual(RETURN_REQUESTS_PER_DAY);
    // Only the purchases of the last two minutes can still wait.
    expect(result.returned.length).toBeGreaterThanOrEqual(OPEN + result.accepted - 2);
    if (!('outage' in plan)) expect(result.returnedAfter.at(-1)!).toBeLessThan(180);
  },
  600_000,
);

test('a day on which every return is lost changes no purchase, and the next one begins with the oldest', async () => {
  const plan: Plan = { ...PAUSES, buyEvery, feed: 'refused', wins: true, backlog: OPEN, hours: 48 };
  const without = await run(plan);
  const result = await run({ ...plan, returns: true, returnsLostUntil: 24 });
  expect(result.admitted).toEqual(without.admitted);
  expect(result.slots!).toBeLessThanOrEqual(without.slots!);
  expect(result.refunds).toBe(0);
  expect(result.returnRequests[0]).toBeGreaterThan(RETURN_REQUESTS_PER_DAY - 6);
  expect(result.returnRequests[0]).toBeLessThanOrEqual(RETURN_REQUESTS_PER_DAY);
  expect(result.codes.filter((code) => code === 'return-limit')).toHaveLength(1);
  // The first transaction of the second day returns the seven oldest tickets.
  expect(result.returned.slice(0, 7)).toEqual(Array.from({ length: 7 }, (_, i) => `old${i}`));
  expect(result.returned.length).toBeGreaterThanOrEqual(OPEN + result.accepted - 2);
}, 600_000);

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

/** The feed names purchases after the pool was read. That contradicts nothing, so one connection is enough. */
const onTime = (result: Result) => {
  expect(result).toMatchObject({ ...opens, connections: 1, contradictions: 0 });
  expect(result.slots).toBeLessThan(LATE_SLOTS);
};

const cases: Record<string, [plan: Plan, check: (result: Result) => void]> = {
  one: [ONE, unharmed],
  'one, 48 purchases': [{ ...ONE, buyEvery }, unharmed],
  ten: [TEN, unharmed],
  'ten, 48 purchases': [{ ...TEN, buyEvery }, unharmed],
  'ten, 72 purchases': [{ ...TEN, buyEvery: 1_200 }, limited(18)],
  'pauses, 48 purchases': [{ ...PAUSES, buyEvery }, unharmed],
  'bursts, 48 purchases': [{ ...BURSTS, buyEvery }, unharmed],
  'bursts every 124 seconds, 48 purchases': [{ ...BURSTS, unusedEvery: 124, buyEvery }, unharmed],
  // The worker forgets its memory between two of these too.
  'bursts every 600 seconds, 48 purchases': [{ unusedEvery: 600, burst: 15, buyEvery }, unharmed],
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
  'ten, 48 purchases, transfers': [{ ...TEN, buyEvery, feed: 'noisy' }, limited(20)],
  'bursts, 48 purchases, transfers': [{ ...BURSTS, buyEvery, feed: 'noisy' }, limited(20)],
  // The first settlement is late, and stops the pool.
  '48 purchases, HTTP is 15 seconds behind': [
    { buyEvery, behind: 60 },
    (result) => expect(result).toMatchObject({ limitAfter: null, refunds: 0, open: 0 }),
  ],
  'one, 48 purchases, feed late': [{ ...ONE, buyEvery, feed: 'late' }, onTime],
  'one, feed refused': [{ ...ONE, feed: 'refused' }, unharmed],
  // The account and the logs report the same purchase, but not at the same moment.
  'ten, 48 purchases, logs 1 slot later': [{ ...TEN, buyEvery, logsLate: 1 }, unharmed],
  'ten, 48 purchases, logs 1 second later': [{ ...TEN, buyEvery, logsLate: 4 }, unharmed],
  'ten, 48 purchases, account 1 slot later': [{ ...TEN, buyEvery, accountLate: 1 }, unharmed],
  'ten, 48 purchases, account 1 second later': [{ ...TEN, buyEvery, accountLate: 4 }, unharmed],
  'bursts, 48 purchases, logs 1 slot later': [{ ...BURSTS, buyEvery, logsLate: 1 }, unharmed],
  'bursts, 48 purchases, logs 1 second later': [{ ...BURSTS, buyEvery, logsLate: 4 }, unharmed],
  'bursts, 48 purchases, account 1 slot later': [{ ...BURSTS, buyEvery, accountLate: 1 }, unharmed],
  'bursts, 48 purchases, account 1 second later': [{ ...BURSTS, buyEvery, accountLate: 4 }, unharmed],
  'ten, 48 purchases, feed late, logs 1 second later': [
    { ...TEN, buyEvery, feed: 'late', logsLate: 4 },
    onTime,
  ],
  'ten, 48 purchases, feed late, account 1 second later': [
    { ...TEN, buyEvery, feed: 'late', accountLate: 4 },
    onTime,
  ],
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
  600_000,
);

/** One purchase during a spent share, at 15 different times after the last read of the pool. */
async function buyOnce(plan: Plan) {
  const slots: number[] = [];
  let refunds = 0;
  for (let second = 0; second < 30; second += 2) {
    const result = await run({ ...ONE, buyAt: 900 + second, hours: 0.5, ...plan });
    expect(result.open).toBe(0);
    if (result.slots === null) refunds++;
    else slots.push(result.slots);
  }
  return { settled: slots.length, refunds, slots: slots.length ? Math.max(...slots) : null };
}
const losses: Record<string, [plan: Plan, slots: number]> = {
  nothing: [{}, 19],
  'the message of the account': [{ lost: ['account'] }, 48],
  'the message of the logs': [{ lost: ['logs'] }, 48],
  'the connection closes': [{ ends: 'closed' }, 72],
  'the connection stalls': [{ ends: 'stalled' }, 72],
  // The next connection begins 30 seconds later, before, during or after the purchase.
  'the connection begins': [{ ends: 'closed', endsBefore: 45 }, 72],
  'HTTP is 10 seconds behind': [{ behind: 40 }, 72],
  'the message of the account, and HTTP is 10 seconds behind': [{ lost: ['account'], behind: 40 }, 72],
  'HTTP is 15 seconds behind': [{ behind: 60 }, 72],
  'the message of the account, and HTTP is 15 seconds behind': [{ lost: ['account'], behind: 60 }, 72],
};
const show = (name: string, { settled, refunds, slots }: Awaited<ReturnType<typeof buyOnce>>) => {
  if (process.env.SHOW_BUDGET) console.log(`| ${[name, settled, refunds, slots ?? '-'].join(' | ')} |`);
};

test.each([DAY - 60_000, DAY])('the feed settles a purchase near midnight UTC at offset %d', async (from) => {
  const result = await run({ ...ONE, from, hours: 1 / 60, buyAt: 28 });
  expect(result.connections).toBe(1);
  expect(result.codes).toContain('feed-open');
  expect(result).toMatchObject({ accepted: 1, open: 0, refunds: 0 });
  expect(result.slots).not.toBeNull();
  expect(result.slots!).toBeLessThanOrEqual(19);
});

test('an open reservation resumes regular pool reads at midnight UTC', async () => {
  const midnight = start + DAY;
  const from = DAY - 60_000;
  const purchaseAt = 80;
  const reads: PoolRead[] = [];
  const result = await run({
    ...ONE,
    from,
    hours: 100 / 3_600,
    buyAt: purchaseAt,
    observePoolRead: (read) => reads.push(read),
  });

  const before = reads.filter(({ at, subscribed }) => at < midnight && subscribed);
  const purchaseTime = start + from + purchaseAt * 1_000;
  const after = reads.filter(({ at }) => at >= midnight && at < purchaseTime);
  const [lastBefore, earlier] = before.toReversed();
  expect(lastBefore.at - earlier.at).toBe(30_000);
  expect(lastBefore.watchReads).toBeGreaterThan(4_000);
  expect(after.length).toBeGreaterThan(3);
  const [firstAfter] = after;
  expect(firstAfter.watchReads).toBe(1);
  expect(firstAfter.previousWatchReads).toBe(0);
  expect(after.slice(1).map(({ at }, i) => at - after[i].at)).toEqual(Array(after.length - 1).fill(3_000));

  const reservation = {
    request_id: '1'.padStart(32, '0'),
    expires_at: (start + from) / 1_000 + 90,
  };
  for (const read of [lastBefore, ...after]) {
    expect(read).toMatchObject({ worker: lastBefore.worker, subscribed: true, reservations: [reservation] });
  }
  expect(result).toMatchObject({
    connections: 1,
    accepted: 1,
    slots: expect.any(Number),
    open: 0,
    refunds: 0,
  });
});

test.each(Object.keys(losses))(
  'a purchase is settled although it meets a loss: %s',
  async (name) => {
    const [plan, slots] = losses[name];
    const result = await buyOnce(plan);
    show(name, result);
    expect(result).toMatchObject({ settled: 15, refunds: 0 });
    expect(result.slots).toBeLessThanOrEqual(slots);
  },
  60_000,
);

// The pool is then read every 30 seconds, and the deadline is 24 seconds after the purchase. Reading every
// 15 seconds would find it, but takes the requests of the ordinary purchases: see docs/SETTLER.md.
test.each([
  ['both messages', { lost: ['account', 'logs'] }],
  // The deadline leaves only a few seconds.
  ['HTTP is 20 seconds behind', { behind: 80 }],
  ['the message of the account, and HTTP is 20 seconds behind', { lost: ['account'], behind: 80 }],
] as [string, Plan][])(
  'a purchase is settled or refunded: %s',
  async (name, plan) => {
    const result = await buyOnce(plan);
    show(name, result);
    expect(result.settled + result.refunds).toBe(15);
  },
  60_000,
);
