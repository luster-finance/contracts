import type { OutcomeState } from '../scripts/ecvrf-check';
import { CLOSE_GRACE_SLOTS, type Purchase } from '../scripts/ecvrf-settlement';
import {
  failureReason,
  RpcFailure,
  type Clock,
  type PurchaseView,
  type SettlementProgress,
} from '../scripts/ecvrf-settler';
import { createEcvrfWatch, type Alarm } from '../scripts/ecvrf-watch';
import type { SettlerApi, Stop } from './api';
import type { ProofFailure } from './checks';
import { LAG_MS, PURCHASE_LAG_MS, type FeedState, type PoolFeed } from './feed';
import {
  admissionAge,
  BALANCE_WARNING,
  fitsRequests,
  judgeOutcome,
  PASS_SECONDS,
  requiredBalance,
  RESERVATIONS_PER_MINUTE,
  RETURN_REQUESTS_PER_DAY,
  RETURN_REQUESTS_PER_PASS,
  returnRequestsFit,
  UNWATCHED_GAP_MS,
  validReservation,
  WATCHED_GAP_MS,
  winnerRequestsFit,
  WINNER_REQUESTS_PER_PASS,
  watchOnSchedule,
} from './guard';
import { PUBLISH_OVERDUE_MS, type PoolStore, type StopIncident } from './store';

const INTERVAL_MS = PASS_SECONDS * 1_000;
/**
 * The same while the feed watches the pool. It is below ten seconds, so the Durable Object keeps its memory.
 * The longer interval makes up for the messages of the feed, which Cloudflare counts as requests too.
 */
const WATCHED_INTERVAL_MS = 7_500;
/** After the last quote expires, a failed read of the pool is repeated with every pass for this long. */
const LAST_PURCHASE_MS = 90_000;
/** Late reads without the purchase that the feed names, before the feed counts as wrong. */
const FEED_DENIALS = 5;
/** While only stopped or unsupported tickets remain, a pass every three seconds would use up the RPC quota. */
const SLOW_INTERVAL_MS = 60_000;
/** Seconds between two scans for refunds that no saved state knows about. */
const SCAN_INTERVAL = 50 * 60;
/**
 * Everyone can ask for a status or a quote, so their reads must not depend on how often. Only this worker
 * spends from the wallet, and it counts its fees. An idle Durable Object loses its memory after about ten
 * seconds, so a status uses saved reads. A reservation uses only those of its process.
 */
const BALANCE_AGE_MS = 5 * 60_000;
/** The cluster and the pool stay the same, but an RPC can stop serving history. Also for reservations. */
const TARGET_AGE_MS = 10 * 60_000;
/** After a failed read, nothing is read again for new calls this long. For a status it doubles every time. */
const PAUSE_MS = 3_000;
const LONGEST_PAUSE_MS = 60_000;
const DAY_MS = 86_400_000;
/** Between two passes of one winner's claim. By then a sent payment is final, so one read ends the claim. */
const CLAIM_INTERVAL_MS = 15_000;
/** Until winners' claims are tried again after the RPC failed, or the day or a pass left no room. */
const CLAIM_RETRY_MS = 5 * 60_000;
/** The same when the balance was too low or the RPC refused the scan. Finding that out costs requests. */
const CLAIM_LONG_RETRY_MS = 60 * 60_000;
/** Waits of one ticket whose claim cannot be read. The longest one is that of a refund the buyer cannot take. */
const UNREAD_CLAIM_WAIT = { first: CLAIM_RETRY_MS, longest: 90 * 60_000 };
/** Only lost storage hides an unpaid win from the saved claims, and that also loses the time of the scan. */
const WINNER_SCAN_INTERVAL = 24 * 60 * 60;
/** Until returns are tried again after the RPC refused a request because of its rate. */
const RETURN_LIMITED_MS = 15_000;
/** A return usually ends two minutes after the purchase. */
const RETURNS_OVERDUE_MS = DAY_MS;
/** The program closes a fixed ticket this many slots after its purchase, so an earlier look proves nothing. */
const CLOSABLE_SLOTS = 96 + CLOSE_GRACE_SLOTS;
/** Waits between two tries to publish a proof. */
const PROOF_WAIT = { first: 15_000, longest: 5 * 60_000 };

/** Budgets start again at midnight UTC. */
export const utcDay = (now: number) => Math.floor(now / DAY_MS);

/** Structured log lines. Every field is a fixed word, an address, a signature or a number. */
export type ServiceEvent =
  | ({ code: 'stopped' } & StopIncident)
  | { code: 'resumed'; number: number }
  | { code: 'manual-stop' | 'manual-stop-ended' }
  | { code: 'request-limit'; requests: Record<string, number>; limit: number }
  | { code: 'request-limit-ended' }
  | { code: 'slow-settlement'; ticket: string; slots: number }
  | { code: 'low-balance'; balance: number; required: number }
  | { code: 'balance-warning'; balance: number }
  | { code: 'winner-claims-overdue'; count: number; oldestAt: number }
  /** docs/SETTLER.md says how anyone closes a ticket by hand. `ticket` is the oldest one. */
  | { code: 'returns-overdue' | 'proofs-overdue'; count: number; oldestAt: number; ticket: string }
  /** The day's requests for returns are used up. Purchases and refunds continue. */
  | { code: 'return-limit'; requests: number; limit: number }
  | { code: 'proof-unavailable'; ticket: string; reason: ProofFailure }
  | { code: 'history-unavailable'; ticket: string }
  | { code: 'reservation-limit'; limit: number }
  /** From now on, unused reservations cause fewer reads, and the feed watches the pool. Once a day. */
  | { code: 'watch-saving'; reads: number }
  | { code: 'wrong-cluster' | 'wrong-pool-config' | 'no-history' }
  | {
      code:
        | 'pass-failed'
        | 'queue-unavailable'
        | 'admission-unavailable'
        | 'state-file-unavailable'
        | 'outcome-unavailable';
      reason: string;
    };

export type StateFile = {
  format: 'settler-state-1';
  pool: string;
  state: 'open' | 'stopped';
  /** Unix seconds since the operator stopped the pool by configuration, or null. */
  manualStopSince: number | null;
  /** Unix seconds since the day's RPC requests ran out, or null. It ends at midnight UTC. */
  requestLimitSince: number | null;
  stops: StopIncident[];
  writtenAt: number;
};

/** The budget of one pass of the returns. */
export type ReturnRun = {
  request(confirmingProof?: boolean): void;
  maySpend(balance: number): boolean;
  invalidateBalance(): void;
};

export type WinnerRun = {
  request(confirmingProof?: boolean): void;
  maySend(balance: number, signature?: string): boolean;
  invalidateBalance(): void;
};

class BudgetExhausted extends Error {}

type Ports = {
  pool: string;
  store: PoolStore;
  clock: Clock;
  alarm: Alarm;
  settler: {
    advanceAll(head?: string | null): Promise<ReadonlyMap<string, SettlementProgress>>;
    recover(): Promise<boolean>;
    resume(ticket: string): Promise<boolean>;
  };
  claims?: {
    advance(ticket: string, run: WinnerRun): Promise<SettlementProgress | undefined>;
    advanceRefund(ticket: string): Promise<SettlementProgress>;
    recover(run: WinnerRun): Promise<boolean>;
    /** Make the proof of one old draw. Only while no return does it. */
    prove?(run: WinnerRun): Promise<void>;
    feeLamports: number;
  };
  /** Storage deposits. They have their own requests, and nothing else waits for them. */
  returns?: {
    /** Without it, only a transaction that was already sent is followed to its end. */
    enabled: boolean;
    advance(run: ReturnRun): Promise<void>;
    recover(run: ReturnRun): Promise<void>;
  };
  /** Absent without a public address for the proofs. */
  publishProof?(ticket: string, purchase: string, body: string): Promise<ProofFailure | null>;
  checkAll(): Promise<void>;
  chain: {
    /** Whether the RPC serves the configured cluster. */
    rightCluster(): Promise<boolean>;
    /** Whether the pool registered the configured deployment ID and the prover's public key. */
    rightPool(): Promise<boolean>;
    /** Whether the settling RPC serves transactions. Without them, every purchase would end as a refund. */
    servesHistory(): Promise<boolean>;
    readPurchase(ticket: string): Promise<PurchaseView>;
    queueHead(onFinalizedRead?: (slot: number) => void): Promise<string | null>;
    finalizedSlot(): Promise<number>;
    readOutcome(ticket: string): Promise<{ outcome: OutcomeState }>;
    feePayerBalance(): Promise<number>;
  };
  feed: PoolFeed;
  /** Names of the RPC sources. The first one settles. */
  sources: readonly string[];
  /** Whether the settling RPC answered with 429 a moment ago. A reservation then fails instead of waiting. */
  limited(): boolean;
  /** Overwrite the public state file of the pool. */
  writeState(state: StateFile): Promise<void>;
  config: {
    /** Changes with every setting that a saved read depends on, so a deployment does not use older ones. */
    fingerprint: number;
    /** Names of wrong settings. While there are any, reservations are refused and nothing is settled. */
    issues: readonly string[];
    /** The incident number that this deployment resumes, or an empty string. */
    resumeStop: string;
    manualStop: boolean | null;
    dailyRequests: number;
    drill: { number: number; buyer: string } | null;
  };
  report(event: ServiceEvent): void;
  background(work: Promise<void>): void;
};

const unavailable = { state: 'unavailable' } as const;

/** Callers that arrive during a read wait for its end instead of starting another one. */
function shared(read: () => Promise<void>) {
  let running: Promise<void> | null = null;
  return () => (running ??= read().finally(() => (running = null)));
}

/** The drill number of a new purchase, or null. The store lets each number match once. */
export function drillOf(store: PoolStore, drill: Ports['config']['drill'], purchase: Purchase) {
  if (!drill || drill.buyer !== purchase.buyer) return null;
  const since = store.drillSlot(drill.number);
  return since !== null && purchase.acceptedSlot > since ? drill.number : null;
}

/** Reservations, automatic stops and passes of one pool, without any Cloudflare API. */
const isUnread = (progress?: SettlementProgress) =>
  progress?.status === 'unavailable' || progress?.unread === true;

export function createPoolService(ports: Ports) {
  const { pool, store, clock, settler, chain, feed, config, report, claims, returns } = ports;
  const seconds = () => Math.floor(clock.now() / 1_000);
  let targetAt = 0;
  let writing = false;
  let announced = false;
  let pausedUntil = 0;
  let judgeAgainAt = 0;
  let fullMinute = 0;
  let warned: number | null = null;
  /** When the last successful pool read began. */
  let poolReadAt = 0;
  let denials = 0;
  let checkedOpening = 0;
  /** A notification needs a pool read even if the subscription ends before the next pass. */
  let readRequested = false;
  /** What the pass in progress read for reservations alone, or null when it did not read for them. */
  let found: { head: string | null } | 'unsure' | null = null;
  /** A finalized head that the feed still has time to report. */
  let missed: { ticket: string; at: number } | null = null;
  /** Finalized queue heads that still need a saved job or explicit tracking. */
  const pendingHeads = new Set<string>();
  /** `at` is the time before the read, so its age is never too low. */
  let slot: { value: number; at: number } | null = null;
  /** `finished` is the number of finished tickets before the read. */
  let balance: { value: number; at: number; finished: number } | null = null;
  let balanceVersion = 0;
  let settling = false;
  let claiming = false;
  let refunding = false;
  let returning = false;
  let publishing = false;
  let alarmWrites = Promise.resolve();

  function claimWakeAt() {
    if (!claims) return null;
    const now = clock.now();
    const winners = store.claimQueue(now, 'pending');
    const refunds = store.claimQueue(now, 'deferred_zero_balance');
    const retry = store.number('winnerRetryAt');
    const scan = (store.number('winnerScannedAt') + WINNER_SCAN_INTERVAL) * 1_000;
    const reportAt =
      winners.oldest === null
        ? Infinity
        : Math.max(winners.oldest + 2 * DAY_MS + 1, (store.number('winnerBacklogDay') + 1) * DAY_MS);
    const proof = provesOldDraws() ? (store.missingProofAt() ?? Infinity) : Infinity;
    return Math.min(
      claiming || returning || settling
        ? Infinity
        : Math.max(Math.min(winners.next ?? Infinity, proof, scan), retry),
      refunding || returning ? Infinity : (refunds.next ?? Infinity),
      reportAt,
      returnWakeAt(),
      publishing || !ports.publishProof ? Infinity : (store.nextProofAt() ?? Infinity),
      proofReportAt(),
    );
  }

  /** When to tell the operator about the oldest proof or record that is not public. Once for each outage. */
  function proofReportAt() {
    if (!ports.publishProof) return Infinity;
    const { oldest } = store.unpublished(clock.now());
    if (oldest === null || store.number('proofReportedSince') === oldest) return Infinity;
    return oldest + PUBLISH_OVERDUE_MS;
  }

  function reportProofs() {
    if (proofReportAt() > clock.now()) return;
    const { n: count, oldest, ticket } = store.unpublished(clock.now());
    store.setNumber('proofReportedSince', oldest!);
    report({ code: 'proofs-overdue', count, oldestAt: oldest!, ticket: ticket! });
  }

  /** While returns are off, old draws get their proofs from the winners' share of the requests. */
  const provesOldDraws = () => !!claims?.prove && !!ports.publishProof && !returns?.enabled;

  function returnWakeAt() {
    if (!returns || returning) return Infinity;
    const due = nextReturnAt(clock.now());
    // The end of each pass that holds the returns back sets the alarm again.
    const busy = settling || claiming || refunding;
    const retry = store.number('returnRetryAt');
    if (!returns.enabled) return busy ? Infinity : Math.max(due, retry);
    const oldest = store.oldestReturn();
    const reportAt =
      oldest === null
        ? Infinity
        : Math.max(oldest + RETURNS_OVERDUE_MS, (store.number('returnBacklogDay') + 1) * DAY_MS);
    const scan = (store.number('returnScannedAt') + WINNER_SCAN_INTERVAL) * 1_000;
    return Math.min(busy ? Infinity : Math.max(Math.min(due, scan), retry), reportAt);
  }

  /** When a pass of the returns has a transaction to follow or send, or a proof to make. */
  function nextReturnAt(now: number) {
    const at = store.returnWakeAt(now) ?? Infinity;
    if (!returns?.enabled || store.returnInFlight()) return at;
    return Math.min(at, store.missingProofAt() ?? Infinity);
  }

  function saveSettlementAlarm(at: number) {
    store.setNumber('settlementWakeAt', at);
    store.setNumber('settlementWakeFor', store.number('watchUntil'));
    store.setNumber('claimScheduleReady', 1);
  }

  /**
   * Whether the alarm is, or may be, for a purchase. The previous version knows only the physical alarm. When
   * it ran in between, its reservations and purchases are not covered by the time saved here.
   */
  function settlementDue() {
    const at = store.number('settlementWakeAt');
    return (
      !store.number('claimScheduleReady') ||
      (at > 0 && at <= clock.now()) ||
      store.number('settlementWakeFor') !== store.number('watchUntil') ||
      (at === 0 && accepted())
    );
  }

  async function restoreSettlementAlarm() {
    if (store.number('claimScheduleReady')) return;
    const at = await ports.alarm.next();
    if (!store.number('claimScheduleReady')) saveSettlementAlarm(at ?? 0);
  }

  // Only the physical alarm is shared. A claim-only wake does not run purchase polling.
  function syncAlarm() {
    const write = alarmWrites
      .catch(() => {})
      .then(async () => {
        await restoreSettlementAlarm();
        const next = Math.min(store.number('settlementWakeAt') || Infinity, claimWakeAt() ?? Infinity);
        if (Number.isFinite(next)) await ports.alarm.set(Math.max(clock.now(), next));
        else await ports.alarm.clear();
      });
    alarmWrites = write;
    return write;
  }

  const settlementAlarm: Alarm = claims
    ? {
        next: async () => {
          await restoreSettlementAlarm();
          return store.number('settlementWakeAt') || null;
        },
        set: async (at) => {
          saveSettlementAlarm(at);
          await syncAlarm();
        },
        clear: async () => {
          saveSettlementAlarm(0);
          await syncAlarm();
        },
      }
    : ports.alarm;

  if (store.number('readsFingerprint') !== config.fingerprint) {
    for (const name of ['targetAt', 'balanceAt', 'slotAt', 'statusFailures', 'statusRetryAt'] as const)
      store.setNumber(name, 0);
    store.setNumber('readsFingerprint', config.fingerprint);
  }

  const watch = createEcvrfWatch({
    clock,
    // An accepted purchase is sent again every three seconds.
    intervalMs: () => (!accepted() && watchGap() === WATCHED_GAP_MS ? WATCHED_INTERVAL_MS : INTERVAL_MS),
    slowIntervalMs: SLOW_INTERVAL_MS,
    alarm: settlementAlarm,
    store: {
      watchUntil: async () => store.number('watchUntil'),
      async extendWatch(until) {
        store.setNumber('watchUntil', Math.max(until, store.number('watchUntil')));
      },
    },
    settler: {
      async advanceAll() {
        await applyConfig();
        checkFeed();
        found = null;
        const following = accepted();
        const read = following ? ((await readQueue()) ?? 'unsure') : await findPurchase();
        const head = read === 'unsure' ? null : read.head;
        if (!following && !head) {
          found = read;
          if (read !== 'unsure') {
            await reconcilePendingHeads(null);
            if (hasNews(feed.state(), poolReadAt)) found = 'unsure';
          }
          flushState();
          // After the last reservation a purchase can still wait, and its deadline is seconds away.
          return (
            pendingHeads.size > 0 ||
            (found === 'unsure' && clock.now() < store.number('watchUntil') + LAST_PURCHASE_MS)
          );
        }
        const progress = await settler.advanceAll(head);
        await trackUnsaved(progress);
        if (head && pendingHeads.has(head) && tracksReceipt(head)) acknowledgeTrackedReceipt(head);
        // Nothing follows this purchase yet, so the next pass has to find it again.
        if (!following && head && !accepted()) poolReadAt = 0;
        await judge();
        if (read !== 'unsure') await reconcilePendingHeads(head);
        flushState();
        // A record that cannot be published yet waits for the slow interval. A stopped settlement still
        // turns into a refund at its deadline.
        const moving = [...progress.values()].some(
          (state) =>
            state.status !== 'unsupported' && !(state.status === 'stopped' && state.purpose !== 'settle'),
        );
        return pendingHeads.size > 0 || moving || store.unjudged().length > 0;
      },
      async recover() {
        if (seconds() >= store.number('scannedAt') + SCAN_INTERVAL) {
          if (!(await settler.recover())) return false;
          store.setNumber('scannedAt', seconds());
        }
        return (store.number('scannedAt') + SCAN_INTERVAL) * 1_000;
      },
    },
    checkAll: ports.checkAll,
    hasWork: async () =>
      pendingHeads.size > 0 ||
      (await store.settlement.unfinished()).length > 0 ||
      (await store.checks.unpublished(clock.now())).length > 0 ||
      store.unjudged().length > 0 ||
      store.number('stateVersion') !== store.number('stateWritten'),
    // The last reservation has just ended when this is called, so the read of the same pass answers it.
    async queueHead() {
      const read = found ?? (await readQueue());
      if (!read || read === 'unsure') throw new Error('The pool was not read');
      return read.head;
    },
    background: ports.background,
  });

  /** Whether an accepted purchase still needs a pass. */
  const accepted = () => store.countUnfinished() > 0 || store.unjudged().length > 0;

  /** Milliseconds between two reads of the pool while nothing but unused reservations is open. */
  function watchGap() {
    const now = clock.now();
    if (watchOnSchedule(store.watchReads(utcDay(now)), now)) return 0;
    const seen = feed.state();
    if (hasNews(seen, poolReadAt)) return 0;
    // Something may have happened just before the feed was lost.
    if (!seen) return feed.lostAt() >= poolReadAt ? 0 : UNWATCHED_GAP_MS;
    return WATCHED_GAP_MS;
  }

  const checkingOpening = (seen: FeedState, readAt: number) =>
    seen !== null && seen.since !== checkedOpening && readAt < seen.since + LAG_MS;

  const tracksReceipt = (ticket: string) => store.hasJob(ticket) || store.hasUnsaved(ticket);

  function acknowledgeTrackedReceipt(ticket: string) {
    if (missed?.ticket === ticket && feed.pending().tickets.has(ticket)) missed = null;
    pendingHeads.delete(ticket);
    feed.acknowledge(ticket);
  }

  /** Whether a read at this time could still miss something reported by the feed. */
  function hasNews(seen: FeedState, readAt: number) {
    const { tickets, accountUntil } = feed.pending();
    for (const ticket of tickets.keys()) if (tracksReceipt(ticket)) acknowledgeTrackedReceipt(ticket);
    return (
      readRequested ||
      pendingHeads.size > 0 ||
      seen?.purchase ||
      checkingOpening(seen, readAt) ||
      tickets.size > 0 ||
      accountUntil > clock.now()
    );
  }

  /**
   * Look for a purchase, as far as reservations alone justify a read. A wrong feed only delays it. The pool
   * is always read once after the last reservation, and that read counts like the others.
   */
  async function findPurchase(): Promise<{ head: string | null } | 'unsure'> {
    const now = clock.now();
    const day = utcDay(now);
    const reads = store.watchReads(day);
    const reserved = store.countReservations(seconds()) > 0;
    if (reserved && !watchOnSchedule(reads, now)) {
      feed.open();
      if (store.number('savingDay') !== day) {
        store.setNumber('savingDay', day);
        report({ code: 'watch-saving', reads });
      }
    }
    if (reserved && now - poolReadAt < watchGap()) return 'unsure';
    store.countWatchRead(day);
    return (await readQueue()) ?? 'unsure';
  }

  /** Use the same finalized observation to check the feed whether or not there are saved jobs. */
  async function readQueue() {
    const now = clock.now();
    const requested = readRequested;
    readRequested = false;
    let head: string | null;
    try {
      head = await chain.queueHead(feed.reconcileAccount());
    } catch (error) {
      readRequested ||= requested;
      report({ code: 'queue-unavailable', reason: failureReason(error) });
      return null;
    }
    poolReadAt = now;
    const seen = feed.state();
    denials = seen?.purchase && !head && now >= seen.until ? denials + 1 : 0;
    if (denials >= FEED_DENIALS) feed.distrust();
    if (head) {
      const hinted = feed.pending().tickets.has(head);
      const tracked = tracksReceipt(head);
      if (seen && now >= seen.since) {
        if (hinted || seen.purchase || checkingOpening(seen, now)) {
          checkedOpening = seen.since;
          if (missed?.ticket === head) missed = null;
        } else if (!pendingHeads.has(head) && missed?.ticket !== head && !tracked)
          missed = { ticket: head, at: now };
      }
      if (tracked) acknowledgeTrackedReceipt(head);
      else pendingHeads.add(head);
    }
    return { head };
  }

  /** The message about a purchase can arrive a moment after the read that found it. */
  function checkFeed() {
    for (const ticket of pendingHeads) if (tracksReceipt(ticket)) acknowledgeTrackedReceipt(ticket);
    if (!missed || clock.now() < missed.at + LAG_MS) return;
    const seen = feed.state();
    if (
      seen &&
      Math.max(seen.since, seen.until - PURCHASE_LAG_MS) < missed.at &&
      !feed.pending().tickets.has(missed.ticket)
    )
      feed.distrust();
    missed = null;
  }

  function stop(incident: Omit<StopIncident, 'number' | 'since'>) {
    const saved = store.addStop({ ...incident, now: seconds() });
    if (saved) report({ code: 'stopped', ...saved });
  }

  /** The current head has its own settlement pass. Other heads need their own finalized result. */
  async function reconcilePendingHeads(head: string | null) {
    for (const ticket of pendingHeads) {
      if (ticket === head) continue;
      if (tracksReceipt(ticket)) {
        acknowledgeTrackedReceipt(ticket);
        continue;
      }
      try {
        const view = await chain.readPurchase(ticket);
        const state = view.state === 'closed' ? (await closedOutcome(ticket))?.status : view.state;
        if (state !== 'settled' && state !== 'refunded') continue;
        if (state === 'refunded' && pendingHeads.has(ticket) && !tracksReceipt(ticket))
          stop({ reason: 'refunded', ticket, slots: null });
        acknowledgeTrackedReceipt(ticket);
      } catch (error) {
        report({ code: 'outcome-unavailable', reason: failureReason(error) });
      }
    }
  }

  /** Follow pending tickets that no job covers, so that they close the pool and their refund stops it. */
  async function trackUnsaved(progress: ReadonlyMap<string, SettlementProgress>) {
    try {
      for (const [ticket, state] of progress) {
        if (store.hasJob(ticket)) {
          store.dropUnsaved(ticket);
        } else if (!store.hasUnsaved(ticket))
          store.addUnsaved(
            ticket,
            (state.status === 'unsupported' ? state.acceptedSlot : null) ?? (await chain.finalizedSlot()),
          );
        acknowledgeTrackedReceipt(ticket);
      }
      for (const ticket of store.unsaved().filter((ticket) => !progress.has(ticket))) {
        const view = await chain.readPurchase(ticket);
        let { state } = view;
        if (state === 'pending') continue;
        if (view.state === 'closed') {
          if (view.slot <= store.unsavedSlot(ticket) + CLOSABLE_SLOTS) throw new RpcFailure('format');
          state = (await closedOutcome(ticket))?.status ?? state;
        }
        if (state === 'refunded') stop({ reason: 'refunded', ticket, slots: null });
        store.dropUnsaved(ticket);
      }
    } catch (error) {
      report({ code: 'outcome-unavailable', reason: failureReason(error) });
    }
  }

  /** The outcome of a ticket that somebody closed, or null after reporting that the RPC no longer has it. */
  async function closedOutcome(ticket: string) {
    try {
      return (await chain.readOutcome(ticket)).outcome;
    } catch (error) {
      if (!(error instanceof RpcFailure) || error.reason !== 'history') throw error;
      report({ code: 'history-unavailable', ticket });
      return null;
    }
  }

  /** Compare every new outcome and every stopped transaction with the stop conditions. */
  async function judge() {
    for (const ticket of store.unreportedHalts()) stop({ reason: 'limit', ticket, slots: null });
    for (const ticket of store.unjudged()) {
      const job = await store.settlement.load(ticket);
      if (!job) continue;
      if (job.outcome === 'refunded') {
        // Another call can judge the ticket while the job is loaded.
        if (store.unjudged().includes(ticket)) stop({ reason: 'refunded', ticket, slots: null });
        continue;
      }
      try {
        const { outcome } = await chain.readOutcome(ticket);
        if (!store.unjudged().includes(ticket)) continue;
        const { verdict, slots } = judgeOutcome(outcome, job.purchase.acceptedSlot);
        if (verdict === 'late' || verdict === 'refunded') stop({ reason: verdict, ticket, slots });
        else store.markJudged(ticket);
        if (verdict === 'slow') report({ code: 'slow-settlement', ticket, slots });
      } catch (error) {
        // A closed ticket was settled in time to be paid, and its slot is lost with the history.
        if (error instanceof RpcFailure && error.reason === 'history' && (await isClosed(job.purchase))) {
          report({ code: 'history-unavailable', ticket });
          store.markJudged(ticket);
          continue;
        }
        report({ code: 'outcome-unavailable', reason: failureReason(error) });
      }
    }
  }

  /** An RPC that has not seen the purchase yet has no accounts either. Only a later slot rules it out. */
  const isClosed = ({ ticket, deadlineSlot }: Purchase) =>
    chain.readPurchase(ticket).then(
      (view) => view.state === 'closed' && view.slot > deadlineSlot + CLOSE_GRACE_SLOTS,
      () => false,
    );

  /** The state file may lag behind. A failed write is repeated on the next pass. */
  function flushState() {
    const version = store.number('stateVersion');
    if (writing || version === store.number('stateWritten')) return;
    writing = true;
    const stops = store.activeStops();
    const manualStopSince = store.number('manualSince') || null;
    const requestLimitSince = store.number('requestLimitSince') || null;
    ports.background(
      ports
        .writeState({
          format: 'settler-state-1',
          pool,
          state: stops.length || manualStopSince || requestLimitSince ? 'stopped' : 'open',
          manualStopSince,
          requestLimitSince,
          stops,
          writtenAt: seconds(),
        })
        .then(() => store.setNumber('stateWritten', version))
        .catch((error) => report({ code: 'state-file-unavailable', reason: failureReason(error) }))
        .finally(() => (writing = false)),
    );
  }

  /** A deployment ends the open incidents only by naming the latest one. */
  async function resumeIfConfigured() {
    const stops = store.activeStops();
    const latest = stops.at(-1);
    if (!latest || config.resumeStop !== String(latest.number)) return;
    // First let the stopped tickets continue. Otherwise the next pass would stop again for them.
    for (const { reason, ticket } of stops) if (reason === 'limit') await settler.resume(ticket);
    if (store.resume(latest.number, seconds())) report({ code: 'resumed', number: latest.number });
  }

  async function applyConfig() {
    if (config.manualStop !== null && store.setManualStop(config.manualStop, seconds()))
      report({ code: config.manualStop ? 'manual-stop' : 'manual-stop-ended' });
    applyRequestLimit();
    await resumeIfConfigured();
    if (announced) return;
    announced = true;
    // A log line can be lost with the process that found the incident.
    for (const incident of store.activeStops()) report({ code: 'stopped', ...incident });
  }

  const openPurchases = (except?: string) => ({
    reservations: store.countReservations(seconds(), except),
    unfinished: store.countUnfinished() + (claims ? store.countDeferredRefunds() : 0),
  });

  /** Fees that a sent claim or return may still charge. */
  const pendingFees = (ticket?: string) =>
    (store.pendingWinnerFees(ticket) + Number(store.returnInFlight())) * (claims?.feeLamports ?? 0);

  function invalidateBalance() {
    balanceVersion++;
    balance = null;
    store.setNumber('balanceAt', 0);
  }

  function advanceClaims() {
    if (!claims) return;
    const now = clock.now();
    const day = utcDay(now);
    const winner = store.claimQueue(now, 'pending');
    if (
      winner.oldest !== null &&
      now - winner.oldest > 2 * DAY_MS &&
      store.number('winnerBacklogDay') < day
    ) {
      store.setNumber('winnerBacklogDay', day);
      report({ code: 'winner-claims-overdue', count: winner.n, oldestAt: winner.oldest });
    }

    const refund = !refunding && !returning && store.nextDueClaim(now, 'deferred_zero_balance');
    if (refund) {
      refunding = true;
      ports.background(
        (async () => {
          try {
            if (isUnread(await claims.advanceRefund(refund)))
              store.backOffClaim(refund, clock.now(), UNREAD_CLAIM_WAIT);
            else store.delayClaim(refund, clock.now() + INTERVAL_MS);
            await judge();
            flushState();
          } finally {
            refunding = false;
            await syncAlarm();
          }
        })(),
      );
    }

    // Both could claim the same ticket.
    advanceReturns();
    if (settling || claiming || returning || now < store.number('winnerRetryAt')) return;
    const ticket = store.nextDueClaim(now, 'pending');
    const scan = seconds() >= store.number('winnerScannedAt') + WINNER_SCAN_INTERVAL;
    const proof = !ticket && !scan && provesOldDraws() && (store.missingProofAt() ?? Infinity) <= now;
    if (!ticket && !scan && !proof) return;
    const source = ports.sources[0];
    let remaining = proof ? RETURN_REQUESTS_PER_PASS : WINNER_REQUESTS_PER_PASS;
    let blocked = false;
    let retryMs = CLAIM_RETRY_MS;
    const fits = (requests = remaining) =>
      utcDay(clock.now()) === day &&
      !ports.limited() &&
      winnerRequestsFit(
        store.requests(source, day),
        store.winnerRequests(day),
        requests,
        config.dailyRequests,
        openPurchases().unfinished,
        clock.now(),
      );
    const retry = () => store.setNumber('winnerRetryAt', Math.min(clock.now() + retryMs, (day + 1) * DAY_MS));
    if (!fits()) {
      retry();
      return;
    }
    const run: WinnerRun = {
      request(confirmingProof = false) {
        if (remaining < (confirmingProof ? 0 : 1) || !fits(confirmingProof ? 1 : remaining)) {
          blocked = true;
          throw new BudgetExhausted();
        }
        remaining--;
        store.countWinnerRequest(source, day);
      },
      maySend(value, signature) {
        const critical = { ...openPurchases(), reservations: Infinity };
        const funded = value >= requiredBalance(critical) + pendingFees(ticket) + claims.feeLamports;
        if (!funded) retryMs = CLAIM_LONG_RETRY_MS;
        // A purchase pass goes first, and it takes a moment.
        else if (settling) retryMs = CLAIM_INTERVAL_MS;
        const allowed =
          !settling &&
          !!remaining &&
          fits() &&
          funded &&
          (!signature || (!!ticket && store.reserveWinnerFee(ticket, signature)));
        blocked ||= !allowed;
        return allowed;
      },
      invalidateBalance,
    };
    claiming = true;
    ports.background(
      (async () => {
        try {
          if (ticket) {
            const unread = isUnread(await claims.advance(ticket, run));
            // A pass that ran out of requests says nothing about its ticket.
            if (unread && !blocked) store.backOffClaim(ticket, clock.now(), UNREAD_CLAIM_WAIT);
            else store.delayClaim(ticket, clock.now() + CLAIM_INTERVAL_MS, { read: !unread });
            // An RPC that does not answer would otherwise use up the day's requests within minutes.
            blocked ||= unread;
          } else if (proof) {
            await claims.prove!(run);
          } else if (await claims.recover(run)) {
            store.setNumber('winnerScannedAt', seconds());
          } else {
            // Without `blocked` the RPC refused the scan. Otherwise the found tickets exceed one pass.
            if (!blocked) retryMs = CLAIM_LONG_RETRY_MS;
            blocked = true;
          }
        } catch (error) {
          blocked = true;
          if (!(error instanceof BudgetExhausted))
            report({ code: 'pass-failed', reason: failureReason(error) });
        } finally {
          if (blocked) retry();
          claiming = false;
          await syncAlarm();
        }
      })(),
    );
  }

  /** One pass of the returns. It starts only while no other pass could claim one of its tickets. */
  function advanceReturns() {
    if (!returns) return;
    const now = clock.now();
    const day = utcDay(now);
    if (returns.enabled && store.number('returnBacklogDay') < day) {
      const { n: count, oldest, ticket } = store.lateReturns(now - RETURNS_OVERDUE_MS);
      if (count) {
        store.setNumber('returnBacklogDay', day);
        report({ code: 'returns-overdue', count, oldestAt: oldest!, ticket: ticket! });
      }
    }
    if (settling || claiming || refunding || returning || now < store.number('returnRetryAt')) return;
    const scan = returns.enabled && seconds() >= store.number('returnScannedAt') + WINNER_SCAN_INTERVAL;
    const inFlight = store.returnInFlight();
    const next = nextReturnAt(now);
    if (next > now && !scan) return;
    const retryAt = (at: number) => store.setNumber('returnRetryAt', at);
    if (ports.limited()) return retryAt(now + RETURN_LIMITED_MS);
    if (!returnRequestsFit(store.returnRequests(day), inFlight)) {
      if (store.number('returnLimitDay') < day) {
        store.setNumber('returnLimitDay', day);
        report({
          code: 'return-limit',
          requests: store.returnRequests(day),
          limit: RETURN_REQUESTS_PER_DAY,
        });
      }
      return retryAt((day + 1) * DAY_MS);
    }
    let remaining = RETURN_REQUESTS_PER_PASS;
    let retryMs = 0;
    let blocked = false;
    const run: ReturnRun = {
      request(confirmingProof = false) {
        const today = utcDay(clock.now());
        if (remaining < (confirmingProof ? 0 : 1) || store.returnRequests(today) >= RETURN_REQUESTS_PER_DAY) {
          blocked = true;
          throw new BudgetExhausted();
        }
        remaining--;
        store.countReturnRequest(today);
      },
      maySpend(value) {
        // The fee of this return, and those of sent claims. Its own saved transaction counts once.
        const fees = store.pendingWinnerFees() + 1;
        const funded = value >= requiredBalance(openPurchases()) + fees * claims!.feeLamports;
        if (!funded) retryMs = CLAIM_LONG_RETRY_MS;
        // Turned off, the lane only watches what was sent before.
        return returns.enabled && funded;
      },
      invalidateBalance,
    };
    returning = true;
    ports.background(
      (async () => {
        try {
          if (next <= now) await returns.advance(run);
          else {
            await returns.recover(run);
            store.setNumber('returnScannedAt', seconds());
          }
        } catch (error) {
          retryMs = CLAIM_RETRY_MS;
          // The next pass finds out whether the day's requests are used up.
          if (!blocked) report({ code: 'pass-failed', reason: failureReason(error) });
        } finally {
          if (retryMs || blocked) retryAt(clock.now() + (retryMs || CLAIM_RETRY_MS));
          returning = false;
          await syncAlarm();
        }
      })(),
    );
  }

  /** Publish saved proofs and read them back. Nothing is closed before that. It needs no RPC. */
  function advanceProofs() {
    const { publishProof } = ports;
    if (!publishProof || publishing) return;
    const due = store.dueProofs(clock.now());
    if (!due.length) return;
    publishing = true;
    ports.background(
      (async () => {
        try {
          for (const { ticket, purchase, body } of due) {
            const reason = await publishProof(ticket, purchase, body);
            if (!reason) {
              store.markProofPublished(ticket);
              continue;
            }
            store.failProof(ticket, clock.now(), PROOF_WAIT);
            report({ code: 'proof-unavailable', ticket, reason });
          }
        } finally {
          publishing = false;
          await syncAlarm();
        }
      })(),
    );
  }

  /** Whether the day's requests can carry one more purchase. Accepted ones continue either way. */
  function requestsFit(except?: string) {
    const day = utcDay(clock.now());
    const [settling, ...checking] = ports.sources.map((name) => store.requests(name, day));
    const limit = config.dailyRequests;
    return (
      fitsRequests(settling, limit, openPurchases(except)) && checking.every((requests) => requests < limit)
    );
  }

  function applyRequestLimit() {
    const reached = !requestsFit();
    if (!store.setRequestLimit(reached, seconds())) return;
    const day = utcDay(clock.now());
    const requests = Object.fromEntries(ports.sources.map((name) => [name, store.requests(name, day)]));
    report(
      reached
        ? { code: 'request-limit', requests, limit: config.dailyRequests }
        : { code: 'request-limit-ended' },
    );
  }

  /** A repeated reservation is already counted, so it can fit where a new one does not. */
  function requestStop(except?: string): Stop | null {
    if (requestsFit(except)) return null;
    return { state: 'stopped', since: store.number('requestLimitSince') || seconds(), reason: 'limit' };
  }

  function stopped(): Stop | null {
    const [first] = store.activeStops();
    if (first) return { state: 'stopped', since: first.since, reason: first.reason };
    const since = store.number('manualSince');
    return since ? { state: 'stopped', since, reason: 'limit' } : null;
  }

  /** A pool without enough balance opens again by itself, so it is not an incident. */
  function lowFunds(value: number, except?: string): Stop | null {
    const required = requiredBalance(openPurchases(except)) + pendingFees();
    if (value >= required) {
      store.setNumber('fundsSince', 0);
      return null;
    }
    if (!store.number('fundsSince')) {
      store.setNumber('fundsSince', seconds());
      report({ code: 'low-balance', balance: value, required });
    }
    return { state: 'stopped', since: store.number('fundsSince'), reason: 'funds' };
  }

  /** Failures of the same moment count once. */
  function pause() {
    if (clock.now() < pausedUntil) return;
    pausedUntil = clock.now() + PAUSE_MS;
    const failures = store.number('statusFailures');
    store.setNumber('statusFailures', failures + 1);
    store.setNumber('statusRetryAt', clock.now() + Math.min(PAUSE_MS * 2 ** failures, LONGEST_PAUSE_MS));
  }

  const readSlot = shared(async () => {
    const at = clock.now();
    slot = { value: await chain.finalizedSlot(), at };
    store.setNumber('slotValue', slot.value);
    store.setNumber('slotAt', at);
  });

  const readBalance = shared(async () => {
    const at = clock.now();
    const finished = store.countFinished();
    const version = balanceVersion;
    const value = await chain.feePayerBalance();
    if (version !== balanceVersion) return;
    balance = { value, at, finished };
    store.setNumber('balanceValue', value);
    store.setNumber('balanceFinished', finished);
    store.setNumber('balanceAt', at);
    if (value >= BALANCE_WARNING || value === warned) return;
    warned = value;
    report({ code: 'balance-warning', balance: value });
  });

  const savedSlot = () => {
    const at = store.number('slotAt');
    return at ? { value: store.number('slotValue'), at } : null;
  };
  const savedBalance = () => {
    const at = store.number('balanceAt');
    return at ? { value: store.number('balanceValue'), at, finished: store.number('balanceFinished') } : null;
  };

  /** A check for every reservation would double its requests. */
  const readTarget = shared(async () => {
    const cluster = await chain.rightCluster();
    const registered = cluster && (await chain.rightPool());
    const right = registered && (await chain.servesHistory());
    targetAt = right ? clock.now() : 0;
    store.setNumber('targetAt', targetAt);
    if (right) return;
    pause();
    report({ code: registered ? 'no-history' : cluster ? 'wrong-pool-config' : 'wrong-cluster' });
  });

  /** An outcome that stays unread leaves its ticket among the open admissions, which age below. */
  const judgeNow = shared(async () => {
    await judge();
    if (store.unjudged().length) judgeAgainAt = clock.now() + PAUSE_MS;
  });

  /** The oldest purchase without a known landing slot decides. */
  function oldestAdmission(known: typeof slot) {
    const open = store.openAdmissions();
    if (!open.length) return 'early';
    return admissionAge(Math.min(...open), known && { value: known.value, ageMs: clock.now() - known.at });
  }

  /**
   * Read what an answer depends on, or refuse at once. `decide` runs without an `await` after the last
   * check. Otherwise two calls could count the same balance, or a purchase found meanwhile could be missed.
   */
  async function admit<T>(
    /** Undefined for a status. */
    requestId: string | undefined,
    decide: (funds: number) => T,
  ): Promise<T | Stop | typeof unavailable> {
    // A stop is an answer even while the RPC is down.
    await applyConfig();
    const early = stopped() ?? requestStop(requestId);
    if (early) return early;
    if (config.issues.length) return unavailable;
    if (requestId !== undefined) {
      const minute = Math.floor(seconds() / 60);
      if (!store.admitArrival(requestId, minute, RESERVATIONS_PER_MINUTE)) {
        if (fullMinute !== minute) report({ code: 'reservation-limit', limit: RESERVATIONS_PER_MINUTE });
        fullMinute = minute;
        return unavailable;
      }
    }
    if (ports.limited() || clock.now() < pausedUntil) return unavailable;
    const forStatus = requestId === undefined;
    if (forStatus && clock.now() < store.number('statusRetryAt')) return unavailable;
    if (clock.now() >= (forStatus ? store.number('targetAt') : targetAt) + TARGET_AGE_MS) {
      await readTarget();
      if (!targetAt) return unavailable;
    }
    if (config.drill && !store.knowsDrill(config.drill.number))
      store.openDrill(config.drill.number, await chain.finalizedSlot());
    if (store.unjudged().length && clock.now() >= judgeAgainAt) await judgeNow();
    // Each read can outlast what the other one showed.
    for (let reads = 0; reads < 5; reads++) {
      const age = oldestAdmission(forStatus ? savedSlot() : slot);
      const funds = forStatus ? savedBalance() : balance;
      // Until then the purchase can still settle in time, and the screen must not say that nothing is known.
      if (age === 'late') return stopped() ?? unavailable;
      if (age === null) await readSlot();
      // While no ticket has finished since the read, the fees paid since then belong to tickets that still
      // count with their whole reserve.
      else if (!funds || clock.now() - funds.at >= BALANCE_AGE_MS || funds.finished !== store.countFinished())
        await readBalance();
      else {
        if (store.number('statusFailures')) store.setNumber('statusFailures', 0);
        return decide(funds.value);
      }
    }
    return unavailable;
  }

  function refuse(error: unknown) {
    pause();
    report({ code: 'admission-unavailable', reason: failureReason(error) });
    return unavailable;
  }

  const api: SettlerApi = {
    async status(requested) {
      if (requested !== pool) return unavailable;
      try {
        return await admit(
          undefined,
          (funds) => stopped() ?? requestStop() ?? lowFunds(funds) ?? ({ state: 'open' } as const),
        );
      } catch (error) {
        return refuse(error);
      }
    },

    async reserve(input) {
      if (!validReservation(input, pool, seconds())) return unavailable;
      try {
        const { requestId } = input;
        const answer = await admit(requestId, (funds) => {
          const refused = stopped() ?? requestStop(requestId) ?? lowFunds(funds, requestId);
          if (refused) return refused;
          // The reads can outlast a quote that was about to expire.
          if (input.expiresAt <= seconds()) return unavailable;
          return { state: 'reserved', expiresAt: store.reserve(requestId, input.expiresAt) } as const;
        });
        if (answer.state !== 'reserved') return answer;
        await watch.reserve(answer.expiresAt * 1_000);
        return stopped() ?? (oldestAdmission(slot) === 'early' ? answer : unavailable);
      } catch (error) {
        return refuse(error);
      }
    },
  };

  return {
    ...api,
    notifyPurchase() {
      const seen = feed.state();
      if (seen && !hasNews(seen, poolReadAt)) return Promise.resolve();
      readRequested = true;
      return settlementAlarm.set(clock.now());
    },
    /** One alarm. The watch sets the next one before anything can fail. */
    async wake() {
      if (!claims) await watch.wake();
      else if (!settling && settlementDue()) {
        settling = true;
        try {
          await watch.wake();
        } finally {
          settling = false;
        }
      }
      // News that arrived after the read of this pass has set the alarm, but the end of the pass can replace it.
      if (!accepted() && hasNews(feed.state(), poolReadAt)) await watch.soon();
      advanceClaims();
      reportProofs();
      advanceProofs();
      if (claims) await syncAlarm();
    },
    /** Restart a pool whose alarm or saved state was lost, and apply a new configuration. */
    async kick() {
      await watch.start();
      await applyConfig();
      flushState();
      if (claims) await syncAlarm();
    },
  };
}
