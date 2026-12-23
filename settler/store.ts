import type { CheckStore, SlotHashReading } from '../scripts/ecvrf-check';
import type { ClaimState, SettlementJob } from '../scripts/ecvrf-settlement';
import type { SettlementStore } from '../scripts/ecvrf-settler';
import type { StopReason } from './api';
import { RESERVATION_GRACE } from './guard';

/** The part of `DurableObjectStorage` that the store uses. */
export interface SqlStorageHost {
  sql: { exec(query: string, ...bindings: (string | number | null)[]): { toArray(): unknown[] } };
  transactionSync<T>(run: () => T): T;
  /** Resolves when every earlier write is on disk. */
  sync(): Promise<void>;
}

export type StopIncident = {
  /** Unix seconds of the incident, or one more than the last number. It stays unique if storage is lost. */
  number: number;
  /** Funds are not an incident, because they recover without an operator. */
  reason: Exclude<StopReason, 'funds'>;
  since: number;
  ticket: string;
  /** Slots from the purchase to the settlement, for `late`. */
  slots: number | null;
};

const schema = `
CREATE TABLE IF NOT EXISTS jobs (
  ticket TEXT PRIMARY KEY, revision INTEGER NOT NULL, finished INTEGER NOT NULL, outcome TEXT,
  halted INTEGER NOT NULL, judged INTEGER NOT NULL DEFAULT 0, published INTEGER NOT NULL DEFAULT 0,
  accepted_slot INTEGER NOT NULL, draft TEXT, job TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS unsaved (ticket TEXT PRIMARY KEY, slot INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS readings (
  ticket TEXT NOT NULL, source TEXT NOT NULL, reading TEXT NOT NULL, PRIMARY KEY (ticket, source)
);
CREATE TABLE IF NOT EXISTS reservations (request_id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS arrivals (request_id TEXT PRIMARY KEY, minute INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS stops (
  number INTEGER PRIMARY KEY, reason TEXT NOT NULL, since INTEGER NOT NULL, ticket TEXT NOT NULL,
  slots INTEGER, resumed_at INTEGER
);
CREATE TABLE IF NOT EXISTS drills (number INTEGER PRIMARY KEY, since_slot INTEGER NOT NULL, ticket TEXT);
CREATE TABLE IF NOT EXISTS numbers (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
`;

type Named =
  | 'watchUntil'
  | 'scannedAt'
  | 'fundsSince'
  | 'manualSince'
  | 'requestLimitSince'
  | 'stateVersion'
  | 'stateWritten'
  // What the last status calls read. Times are in milliseconds.
  | 'readsFingerprint'
  | 'targetAt'
  | 'balanceValue'
  | 'balanceAt'
  | 'balanceFinished'
  | 'slotValue'
  | 'slotAt'
  | 'statusFailures'
  | 'statusRetryAt'
  | 'savingDay'
  | 'winnerScannedAt'
  | 'winnerRetryAt'
  | 'winnerBacklogDay'
  | 'settlementWakeAt'
  | 'settlementWakeFor'
  | 'claimScheduleReady'
  | `proverCheck:${string}`;

export function createPoolStore(storage: SqlStorageHost) {
  const all = <T>(query: string, ...bindings: (string | number | null)[]) =>
    storage.sql.exec(query, ...bindings).toArray() as T[];
  for (const statement of schema.split(';')) if (statement.trim()) all(statement);
  storage.transactionSync(() => {
    const columns = new Set(all<{ name: string }>('PRAGMA table_info(jobs)').map(({ name }) => name));
    if (!columns.has('claim_state')) all('ALTER TABLE jobs ADD COLUMN claim_state TEXT');
    if (!columns.has('claim_at')) all('ALTER TABLE jobs ADD COLUMN claim_at INTEGER');
    if (!columns.has('claim_since')) all('ALTER TABLE jobs ADD COLUMN claim_since INTEGER');
    if (!columns.has('claim_fee')) all('ALTER TABLE jobs ADD COLUMN claim_fee TEXT');
    if (!columns.has('claim_failures'))
      all('ALTER TABLE jobs ADD COLUMN claim_failures INTEGER NOT NULL DEFAULT 0');
    all(`UPDATE jobs SET claim_state = 'pending', claim_at = 0
         WHERE finished = 1 AND outcome = 'settled' AND claim_state IS NULL`);
    all(`UPDATE jobs SET claim_state = 'done', claim_at = NULL
         WHERE finished = 1 AND outcome = 'refunded' AND claim_state IS NOT 'done'`);
  });

  const read = (name: string) =>
    all<{ value: number }>('SELECT value FROM numbers WHERE name = ?', name)[0]?.value ?? 0;
  const write = (name: string, value: number) =>
    void all(
      'INSERT INTO numbers VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value',
      name,
      value,
    );
  /** Add one to a count of the day, and drop those of other days. */
  function countToday(prefix: string, day: number) {
    const name = `${prefix}:${day}`;
    all('INSERT INTO numbers VALUES (?, 1) ON CONFLICT (name) DO UPDATE SET value = value + 1', name);
    all('DELETE FROM numbers WHERE name GLOB ? AND name <> ?', `${prefix}:*`, name);
  }
  const tickets = (where: string) =>
    all<{ ticket: string }>(`SELECT ticket FROM jobs WHERE ${where} ORDER BY rowid`).map(
      ({ ticket }) => ticket,
    );
  /**
   * The winner's claim whose fee may be unpaid goes before the others, unless it could not be read. A refund
   * never waits for it.
   */
  const nextInLine = `(claim_state <> 'pending' OR claim_fee IS NOT NULL OR NOT EXISTS
    (SELECT 1 FROM jobs AS sent WHERE sent.claim_state = 'pending' AND sent.claim_fee IS NOT NULL
     AND sent.claim_failures = 0))`;
  const unfinished = "finished = 0 AND claim_state IS NOT 'deferred_zero_balance'";

  const settlement: SettlementStore = {
    async load(ticket) {
      const [row] = all<{ job: string; claim_state: ClaimState | null }>(
        'SELECT job, claim_state FROM jobs WHERE ticket = ?',
        ticket,
      );
      if (!row) return null;
      const job = JSON.parse(row.job) as SettlementJob;
      return row.claim_state ? { ...job, claimState: row.claim_state } : job;
    },
    async save(next, { recoveredWin = false } = {}) {
      const saved = storage.transactionSync(() => {
        const [row] = all<{ revision: number; accepted_slot: number }>(
          'SELECT revision, accepted_slot FROM jobs WHERE ticket = ?',
          next.ticket,
        );
        if ((row?.revision ?? 0) !== next.revision - 1) return false;
        if (!row && next.drill !== null) {
          // One drill number withholds one settlement, even when two workers see two purchases.
          const [taken] = all(
            'UPDATE drills SET ticket = ? WHERE number = ? AND ticket IS NULL RETURNING number',
            next.ticket,
            next.drill,
          );
          if (!taken) return false;
        }
        const halted = Object.values(next.failures).some((failures) => failures.halted !== null);
        const claimAt = next.claimState && next.claimState !== 'done' ? next.retryAt : null;
        all(
          `INSERT INTO jobs (ticket, revision, finished, outcome, halted, accepted_slot, job, claim_state,
                             claim_at, judged, published)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (ticket) DO UPDATE SET revision = excluded.revision, finished = excluded.finished,
             outcome = excluded.outcome, halted = excluded.halted, job = excluded.job,
             claim_state = excluded.claim_state, claim_at = excluded.claim_at,
             claim_fee = CASE WHEN claim_fee = json_extract(excluded.job, '$.attempt.signature')
                              THEN claim_fee END`,
          next.ticket,
          next.revision,
          Number(next.finished),
          next.outcome,
          Number(halted),
          row?.accepted_slot ?? next.purchase.acceptedSlot,
          JSON.stringify(next),
          next.claimState ?? null,
          claimAt,
          // Its settlement was judged and recorded before the storage was lost.
          Number(recoveredWin),
          Number(recoveredWin),
        );
        return true;
      });
      // The caller sends the transaction next, so it must already be on disk.
      if (saved) await storage.sync();
      return saved;
    },
    unfinished: async () => tickets(unfinished),
  };

  const checks: Omit<CheckStore, 'publish'> = {
    unpublished: async () => tickets('published = 0'),
    loadJob: settlement.load,
    readings: async (ticket) =>
      all<{ reading: string }>('SELECT reading FROM readings WHERE ticket = ? ORDER BY rowid', ticket).map(
        ({ reading }) => JSON.parse(reading) as SlotHashReading,
      ),
    async addReading(ticket, reading) {
      all('INSERT OR IGNORE INTO readings VALUES (?, ?, ?)', ticket, reading.source, JSON.stringify(reading));
    },
    loadDraft: async (ticket) =>
      all<{ draft: string | null }>('SELECT draft FROM jobs WHERE ticket = ?', ticket)[0]?.draft ?? null,
    async saveDraft(ticket, body) {
      all('UPDATE jobs SET draft = ? WHERE ticket = ? AND draft IS NULL', body, ticket);
      await storage.sync();
    },
    async markPublished(ticket) {
      storage.transactionSync(() => {
        // The public file holds both, and each is about 55 KB.
        all('UPDATE jobs SET published = 1, draft = NULL WHERE ticket = ?', ticket);
        all('DELETE FROM readings WHERE ticket = ?', ticket);
      });
    },
  };

  const activeStops = () =>
    all<StopIncident>(
      'SELECT number, reason, since, ticket, slots FROM stops WHERE resumed_at IS NULL ORDER BY number',
    );
  const touchState = () => write('stateVersion', read('stateVersion') + 1);

  return {
    settlement,
    checks,
    number: (name: Named) => read(name),
    setNumber: (name: Named, value: number) => write(name, value),

    countUnfinished: () =>
      all<{ n: number }>(
        `SELECT (SELECT count(*) FROM jobs WHERE ${unfinished}) + (SELECT count(*) FROM unsaved) AS n`,
      )[0].n,
    /** Deliveries and completed refunds, for the balance cache. */
    countFinished: () => all<{ n: number }>('SELECT count(*) AS n FROM jobs WHERE finished = 1')[0].n,
    countDeferredRefunds: () =>
      all<{ n: number }>("SELECT count(*) AS n FROM jobs WHERE claim_state = 'deferred_zero_balance'")[0].n,
    /** Waiting claims. The first call after an upgrade starts the age of the older ones. */
    claimQueue(now: number, state: 'pending' | 'deferred_zero_balance') {
      all('UPDATE jobs SET claim_since = ? WHERE claim_state = ? AND claim_since IS NULL', now, state);
      return all<{ n: number; next: number | null; oldest: number | null }>(
        `SELECT count(*) AS n, min(CASE WHEN ${nextInLine} THEN claim_at END) AS next,
                min(claim_since) AS oldest FROM jobs WHERE claim_state = ?`,
        state,
      )[0];
    },
    /** The oldest first. A win whose last read failed goes after the others, so it cannot hold them back. */
    nextDueClaim(now: number, state: 'pending' | 'deferred_zero_balance') {
      return all<{ ticket: string }>(
        `SELECT ticket FROM jobs WHERE claim_state = ? AND claim_at <= ? AND ${nextInLine}
         ORDER BY claim_state = 'pending' AND claim_failures > 0, accepted_slot, rowid LIMIT 1`,
        state,
        now,
      )[0]?.ticket;
    },
    delayClaim(ticket: string, at: number, { read = true } = {}) {
      all(
        `UPDATE jobs SET claim_at = max(claim_at, ?), claim_failures = iif(?, 0, claim_failures)
         WHERE ticket = ? AND claim_state IS NOT 'done'`,
        at,
        Number(read),
        ticket,
      );
    },
    /** Wait twice as long after each read in a row that failed. The count outlives a restart. */
    backOffClaim(ticket: string, now: number, { first, longest }: { first: number; longest: number }) {
      all(
        `UPDATE jobs SET claim_at = max(claim_at, ? + min(?, ? * (1 << min(claim_failures, 20)))),
           claim_failures = claim_failures + 1
         WHERE ticket = ? AND claim_state IS NOT 'done'`,
        now,
        longest,
        first,
        ticket,
      );
    },
    /** Winners' claims that may still charge a fee, because their transaction was sent. */
    pendingWinnerFees: (except?: string) =>
      all<{ n: number }>(
        `SELECT count(*) AS n FROM jobs
         WHERE claim_state = 'pending' AND claim_fee IS NOT NULL AND ticket IS NOT ?`,
        except ?? null,
      )[0].n,
    /** Mark the saved transaction of a claim as sent. False when another save has replaced it. */
    reserveWinnerFee(ticket: string, signature: string) {
      return (
        all(
          `UPDATE jobs SET claim_fee = ? WHERE ticket = ? AND claim_state = 'pending'
         AND json_extract(job, '$.attempt.signature') = ? RETURNING ticket`,
          signature,
          ticket,
          signature,
        ).length > 0
      );
    },
    /** Tickets with a final outcome that has not been compared with the stop conditions. */
    unjudged: () => tickets('outcome IS NOT NULL AND judged = 0'),
    /** Unfinished tickets on which a purpose stopped, and no open `limit` incident. */
    unreportedHalts: () =>
      tickets(
        `${unfinished} AND halted = 1 AND NOT EXISTS (SELECT 1 FROM stops WHERE stops.ticket = jobs.ticket
           AND reason = 'limit' AND resumed_at IS NULL)`,
      ),
    /** Tickets with a final outcome and no public record. */
    awaitingRecord: () => tickets('outcome IS NOT NULL AND published = 0'),

    /** Accepted slots of the purchases whose landing slot is not known yet. */
    openAdmissions: () =>
      all<{ slot: number }>(
        'SELECT accepted_slot AS slot FROM jobs WHERE judged = 0 UNION ALL SELECT slot FROM unsaved',
      ).map(({ slot }) => slot),

    /** Pending tickets without a job, because they are unsupported or could not be read. */
    unsaved: () => all<{ ticket: string }>('SELECT ticket FROM unsaved').map(({ ticket }) => ticket),
    addUnsaved(ticket: string, slot: number) {
      all('INSERT OR IGNORE INTO unsaved VALUES (?, ?)', ticket, slot);
    },
    dropUnsaved(ticket: string) {
      all('DELETE FROM unsaved WHERE ticket = ?', ticket);
    },

    activeStops,

    /** Save when the manual stop was switched on or off. Returns whether it changed. */
    setManualStop(active: boolean, now: number) {
      return storage.transactionSync(() => {
        if (active === read('manualSince') > 0) return false;
        write('manualSince', active ? now : 0);
        touchState();
        return true;
      });
    },

    /** Purchases up to `slot` were accepted before the drill was configured and are settled as usual. */
    openDrill(number: number, slot: number) {
      all('INSERT OR IGNORE INTO drills VALUES (?, ?, NULL)', number, slot);
    },
    drillSlot: (number: number) =>
      all<{ slot: number }>(
        'SELECT since_slot AS slot FROM drills WHERE number = ? AND ticket IS NULL',
        number,
      )[0]?.slot ?? null,
    knowsDrill: (number: number) => all('SELECT 1 FROM drills WHERE number = ?', number).length > 0,

    /** Save an incident together with the judgement of its ticket. */
    addStop({ reason, ticket, slots, now }: Omit<StopIncident, 'number' | 'since'> & { now: number }) {
      return storage.transactionSync(() => {
        const last =
          all<{ number: number | null }>('SELECT max(number) AS number FROM stops')[0]?.number ?? 0;
        const number = Math.max(now, last + 1);
        all('INSERT INTO stops VALUES (?, ?, ?, ?, ?, NULL)', number, reason, now, ticket, slots);
        if (reason !== 'limit') all('UPDATE jobs SET judged = 1 WHERE ticket = ?', ticket);
        touchState();
        return { number, reason, since: now, ticket, slots } satisfies StopIncident;
      });
    },
    markJudged(ticket: string) {
      all('UPDATE jobs SET judged = 1 WHERE ticket = ?', ticket);
    },
    /** End every open incident if `number` is still the latest one. */
    resume(number: number, now: number) {
      return storage.transactionSync(() => {
        if (activeStops().at(-1)?.number !== number) return false;
        all('UPDATE stops SET resumed_at = ? WHERE resumed_at IS NULL', now);
        touchState();
        return true;
      });
    },

    /** Drop reservations past their grace, and count the open ones other than `except`. */
    countReservations(now: number, except?: string) {
      all('DELETE FROM reservations WHERE expires_at + ? <= ?', RESERVATION_GRACE, now);
      return all<{ n: number }>(
        'SELECT count(*) AS n FROM reservations WHERE request_id IS NOT ?',
        except ?? null,
      )[0].n;
    },
    /**
     * Count a new request ID in its minute, and refuse it once `limit` others came first. An ID that was
     * counted in this minute or has a reservation is a repeated call.
     */
    admitArrival(requestId: string, minute: number, limit: number) {
      return storage.transactionSync(() => {
        all('DELETE FROM arrivals WHERE minute <> ?', minute);
        const [known] = all(
          `SELECT 1 FROM arrivals WHERE request_id = ? UNION ALL
           SELECT 1 FROM reservations WHERE request_id = ?`,
          requestId,
          requestId,
        );
        if (known) return true;
        if (all<{ n: number }>('SELECT count(*) AS n FROM arrivals')[0].n >= limit) return false;
        all('INSERT INTO arrivals VALUES (?, ?)', requestId, minute);
        return true;
      });
    },
    /** Returns the expiry that is kept, which is the later one for a repeated ID. */
    reserve(requestId: string, expiresAt: number) {
      all(
        `INSERT INTO reservations VALUES (?, ?)
         ON CONFLICT (request_id) DO UPDATE SET expires_at = max(expires_at, excluded.expires_at)`,
        requestId,
        expiresAt,
      );
      return all<{ expires_at: number }>(
        'SELECT expires_at FROM reservations WHERE request_id = ?',
        requestId,
      )[0].expires_at;
    },

    /** Count one request before it is sent. The write is on disk before the request leaves the object. */
    countRequest: (source: string, day: number) => countToday(`requests:${source}`, day),
    requests: (source: string, day: number) => read(`requests:${source}:${day}`),
    winnerRequests: (day: number) => read(`winnerRequests:${day}`),
    countWinnerRequest(source: string, day: number) {
      storage.transactionSync(() => {
        countToday(`requests:${source}`, day);
        countToday('winnerRequests', day);
      });
    },
    /** Reads of the pool that only unused reservations caused. */
    countWatchRead: (day: number) => countToday('watchReads', day),
    watchReads: (day: number) => read(`watchReads:${day}`),
    /** Logs that the feed received, in requests. */
    countLogTraffic: (day: number) => countToday('logTraffic', day),
    logTraffic: (day: number) => read(`logTraffic:${day}`),

    /** Save when the request limit was reached or passed. Returns whether it changed. */
    setRequestLimit(active: boolean, now: number) {
      return storage.transactionSync(() => {
        if (active === read('requestLimitSince') > 0) return false;
        write('requestLimitSince', active ? now : 0);
        touchState();
        return true;
      });
    },

    /** Take a priority fee from the day's budget, or refuse it when it does not fit. */
    spendPriorityFee(day: number, lamports: number, dailyLimit: number) {
      return storage.transactionSync(() => {
        const name = `priorityFee:${day}`;
        const spent = read(name);
        if (spent + lamports > dailyLimit) return false;
        all("DELETE FROM numbers WHERE name LIKE 'priorityFee:%' AND name <> ?", name);
        write(name, spent + lamports);
        return true;
      });
    },
  };
}

export type PoolStore = ReturnType<typeof createPoolStore>;
