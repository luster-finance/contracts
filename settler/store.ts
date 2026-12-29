import type { CheckStore, SlotHashReading } from '../scripts/ecvrf-check';
import type { HistorySearch, SavedProof } from '../scripts/ecvrf-proofs';
import {
  RETURNS_PER_TRANSACTION,
  waitToClose,
  type Deposit,
  type ReturnAttempt,
  type ReturnStore,
} from '../scripts/ecvrf-returner';
import {
  CLOSE_GRACE_SLOTS,
  endClosed,
  newJob,
  type ClaimState,
  type SettlementJob,
} from '../scripts/ecvrf-settlement';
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
CREATE TABLE IF NOT EXISTS returns (
  ticket TEXT PRIMARY KEY, purchase TEXT, proof_state TEXT NOT NULL DEFAULT 'missing', proof TEXT,
  proof_at INTEGER NOT NULL DEFAULT 0, proof_failures INTEGER NOT NULL DEFAULT 0, proof_failing_since INTEGER,
  proof_reads INTEGER NOT NULL DEFAULT 0, proof_pauses INTEGER NOT NULL DEFAULT 0, proof_search TEXT,
  unpublished_since INTEGER, due_at INTEGER, close_at INTEGER NOT NULL DEFAULT 0, close_failures INTEGER NOT NULL DEFAULT 0,
  close_losses INTEGER NOT NULL DEFAULT 0, alone INTEGER NOT NULL DEFAULT 0, claim_alone INTEGER NOT NULL DEFAULT 0, attempt TEXT,
  closed INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS drills (number INTEGER PRIMARY KEY, since_slot INTEGER NOT NULL, ticket TEXT);
CREATE TABLE IF NOT EXISTS numbers (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
`;

/** Whose tickets the worker closes. `purchases` are signatures. */
export type Closing = { mode: 'off' } | { mode: 'allowlist'; purchases: readonly string[] } | { mode: 'all' };

/** Until then an unfinal transaction of a claim can still land. Its blockhash has expired after this. */
const CLAIM_EXPIRY_MS = 120_000;

/**
 * How long a proof or a record may stay unpublished. After it the operator hears about it, and the winner's
 * claim no longer waits for the return.
 */
export const PUBLISH_OVERDUE_MS = 10 * 60_000;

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
  | 'returnRetryAt'
  | 'returnScannedAt'
  | 'returnLimitDay'
  | 'returnBacklogDay'
  | 'proofReportedSince'
  // For a record whose history the RPC does not have, until the record is public.
  | `recordReadAt:${string}`
  | `recordMisses:${string}`
  | `proverCheck:${string}`;

export function createPoolStore(storage: SqlStorageHost, closing: Closing = { mode: 'off' }) {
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
    // A record is made from the same read as its proof. Older records had none.
    all(`INSERT OR IGNORE INTO returns (ticket)
         SELECT ticket FROM jobs WHERE outcome IS NOT NULL AND published = 1`);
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
  /** The ticket is closed, and its record waits for a history that the RPC does not have. */
  const awaitsHistory = `(published = 0 AND EXISTS
    (SELECT 1 FROM numbers WHERE name = 'recordMisses:' || jobs.ticket))`;
  /** Tickets that the setting covers. The signature is in the job until the proof names it. */
  const covered = {
    off: 'FALSE',
    all: 'TRUE',
    allowlist: `(claim_state = 'deferred_zero_balance' OR
      coalesce(returns.purchase, json_extract(job, '$.admission.signature')) IN (SELECT value FROM json_each(?)))`,
  }[closing.mode];
  const listed = closing.mode === 'allowlist' ? [JSON.stringify(closing.purchases)] : [];
  /** Everybody can read the proof and the record, and the outcome was compared with the stop conditions. */
  const documented = `(coalesce(proof_state, 'missing') = 'published' AND judged = 1 AND published = 1)`;
  /**
   * The return also claims these wins, so the winners' claims leave them alone. A sent claim is still
   * followed, and a claim does not wait long for a proof or a record that is not published.
   */
  const claimedByReturn = `(${covered} AND claim_state = 'pending' AND claim_fee IS NULL
    AND coalesce(claim_alone, 0) = 0 AND coalesce(proof_failures, 0) = 0
    AND coalesce(proof_state, 'missing') <> 'lost')`;
  /** Jobs with the time of a claim by itself, or null while the return has or will have the claim. */
  const claims = `(SELECT jobs.*, jobs.rowid AS position,
      CASE WHEN returns.attempt IS NOT NULL THEN NULL
        WHEN NOT coalesce(${claimedByReturn}, 0) THEN claim_at
        WHEN NOT ${documented} THEN max(claim_at, claim_since + ${PUBLISH_OVERDUE_MS}) END AS own_at
    FROM jobs LEFT JOIN returns USING (ticket))`;
  const returnable = `closed = 0 AND (finished = 1 OR claim_state = 'deferred_zero_balance')
    AND returns.attempt IS NULL AND ${documented} AND ${covered}
    AND (claim_state IN ('done', 'deferred_zero_balance') OR (claim_state = 'pending' AND claim_alone = 0))`;
  /** The record and its proof are made from one read, so a draw needs another one only after that read. */
  const unproven = `proof_state = 'missing' AND outcome IS NOT NULL AND (published = 1 OR ${awaitsHistory})`;
  /** A claim that may still land would only make one of the two transactions fail. */
  const unclaimedYet = `(claim_state = 'done' OR json_extract(job, '$.attempt') IS NULL
    OR claim_at + ${CLAIM_EXPIRY_MS} <= ?)`;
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
    async save(next, { recovered = false } = {}) {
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
             judged = max(judged, excluded.judged), published = max(published, excluded.published),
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
          // Recovered: it was judged and recorded before the storage was lost. Without an outcome, neither
          // is possible any more.
          Number(recovered || (next.finished && !next.outcome)),
          Number(recovered || (next.finished && !next.outcome)),
        );
        if (recovered) all('INSERT OR IGNORE INTO returns (ticket) VALUES (?)', next.ticket);
        return true;
      });
      // The caller sends the transaction next, so it must already be on disk.
      if (saved) await storage.sync();
      return saved;
    },
    unfinished: async () => tickets(unfinished),
  };

  const checks: Omit<CheckStore, 'publish' | 'saveProof'> = {
    unpublished: async (now) =>
      tickets('published = 0').filter((ticket) => read(`recordReadAt:${ticket}`) <= now),
    missedHistory: async (ticket) => read(`recordMisses:${ticket}`),
    async awaitHistory(ticket, at) {
      storage.transactionSync(() => {
        write(`recordReadAt:${ticket}`, at);
        write(`recordMisses:${ticket}`, read(`recordMisses:${ticket}`) + 1);
        // The proof has reads of its own.
        all('INSERT OR IGNORE INTO returns (ticket) VALUES (?)', ticket);
      });
    },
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
        all('DELETE FROM numbers WHERE name IN (?, ?)', `recordReadAt:${ticket}`, `recordMisses:${ticket}`);
        all('INSERT OR IGNORE INTO returns (ticket) VALUES (?)', ticket);
      });
    },
  };

  type DepositRow = { ticket: string; job: string; alone: number; close_failures: number; attempt: string };
  const depositOf = ({ job, alone, close_failures }: DepositRow): Deposit => ({
    purchase: (JSON.parse(job) as SettlementJob).purchase,
    alone: alone > 0,
    failures: close_failures,
  });
  const backOff = (failures: number, first: number, longest: number) =>
    Math.min(first * 2 ** Math.min(failures, 20), longest);

  const returns: ReturnStore = {
    inFlight() {
      const rows = all<DepositRow>(
        `SELECT ticket, job, alone, close_failures, returns.attempt AS attempt
         FROM returns JOIN jobs USING (ticket) WHERE returns.attempt IS NOT NULL ORDER BY accepted_slot, jobs.rowid`,
      );
      if (!rows.length) return null;
      return { attempt: JSON.parse(rows[0].attempt) as ReturnAttempt, deposits: rows.map(depositOf) };
    },
    due: (now) =>
      all<DepositRow>(
        `SELECT ticket, job, alone, close_failures FROM returns JOIN jobs USING (ticket)
         WHERE ${returnable} AND close_at <= ? AND ${unclaimedYet}
         ORDER BY alone, claim_state <> 'deferred_zero_balance', accepted_slot, jobs.rowid LIMIT ?`,
        ...listed,
        now,
        now,
        RETURNS_PER_TRANSACTION,
      ).map(depositOf),
    async saveAttempt(tickets, attempt, at) {
      const saved = storage.transactionSync(() => {
        if (returns.inFlight()) return false;
        const body = JSON.stringify(attempt);
        for (const ticket of tickets)
          all('UPDATE returns SET attempt = ?, close_at = ? WHERE ticket = ?', body, at, ticket);
        return true;
      });
      if (saved) await storage.sync();
      return saved;
    },
    dropAttempt(at, { alone = false } = {}) {
      all(
        'UPDATE returns SET attempt = NULL, close_at = ?, alone = max(alone, ?) WHERE attempt IS NOT NULL',
        at,
        Number(alone),
      );
    },
    postpone: (ticket, at) => void all('UPDATE returns SET close_at = ? WHERE ticket = ?', at, ticket),
    countFailure: (ticket) =>
      all<{ n: number }>(
        `UPDATE returns SET close_failures = close_failures + 1, close_losses = 0 WHERE ticket = ?
         RETURNING close_failures AS n`,
        ticket,
      )[0].n,
    countLoss: (ticket) =>
      all<{ n: number }>(
        'UPDATE returns SET close_losses = close_losses + 1 WHERE ticket = ? RETURNING close_losses AS n',
        ticket,
      )[0].n,
    claimAlone: (ticket) => void all('UPDATE returns SET claim_alone = 1 WHERE ticket = ?', ticket),
    finish(ticket) {
      storage.transactionSync(() => {
        all(
          'UPDATE returns SET closed = 1, attempt = NULL, close_failures = 0, close_losses = 0 WHERE ticket = ?',
          ticket,
        );
        const [row] = all<{ job: string }>('SELECT job FROM jobs WHERE ticket = ?', ticket);
        const job = JSON.parse(row.job) as SettlementJob;
        const ended = { ...endClosed(job, job.outcome), revision: job.revision + 1 };
        all(
          `UPDATE jobs SET revision = ?, job = ?, finished = 1, claim_state = 'done', claim_at = NULL,
             claim_fee = NULL WHERE ticket = ?`,
          ended.revision,
          JSON.stringify(ended),
          ticket,
        );
      });
    },

    missingProof(now) {
      const [row] = all<{
        ticket: string;
        job: string;
        proof_reads: number;
        proof_failures: number;
        proof_search: string | null;
      }>(
        `SELECT ticket, job, proof_reads, proof_failures, proof_search FROM returns JOIN jobs USING (ticket)
         WHERE ${unproven} AND proof_at <= ?
         ORDER BY proof_failures, accepted_slot LIMIT 1`,
        now,
      );
      if (!row) return undefined;
      const { admission, past } = JSON.parse(row.job) as SettlementJob;
      const landed = (purpose: string) =>
        past.find((attempt) => attempt.purpose === purpose && attempt.end === 'landed')?.signature;
      return {
        ticket: row.ticket,
        known: { purchase: admission?.signature, settlement: landed('settle'), refund: landed('refund') },
        reads: row.proof_reads,
        failures: row.proof_failures,
        search: JSON.parse(row.proof_search ?? '{}') as HistorySearch,
      };
    },
    async saveProof(ticket, { purchase, body, slot }: SavedProof, now) {
      const { purchase: bought } = (await settlement.load(ticket))!;
      // The ID's own time is read with the accounts, right before the close.
      const wait = waitToClose(
        { slot, time: 0 },
        { closableAfter: bought.deadlineSlot + CLOSE_GRACE_SLOTS, expiry: -1n },
      );
      all(
        `INSERT INTO returns (ticket, purchase, proof_state, proof, close_at, due_at)
         VALUES (?, ?, 'saved', ?, ?, ?)
         ON CONFLICT (ticket) DO UPDATE SET purchase = excluded.purchase, proof_state = 'saved',
           proof = excluded.proof, proof_search = NULL, proof_at = 0, proof_failures = 0, close_at = excluded.close_at,
           due_at = excluded.due_at
         WHERE proof_state IN ('missing', 'lost')`,
        ticket,
        purchase,
        body,
        now + wait,
        now + wait,
      );
      await storage.sync();
    },
    delayProof: (ticket, at) =>
      void all(
        'UPDATE returns SET proof_failures = proof_failures + 1, proof_at = ? WHERE ticket = ?',
        at,
        ticket,
      ),
    countMissingHistory: (ticket, at) =>
      all<{ reads: number }>(
        `UPDATE returns SET proof_failures = proof_failures + 1, proof_reads = proof_reads + 1, proof_at = ?,
           proof_search = NULL WHERE ticket = ? RETURNING proof_reads AS reads`,
        at,
        ticket,
      )[0].reads,
    pauseProof: (ticket, at, search) =>
      // Its win is claimed by itself from now on, as after a failure.
      all<{ n: number }>(
        `UPDATE returns SET proof_failures = max(proof_failures, 1), proof_pauses = proof_pauses + 1,
           proof_at = ?, proof_search = ? WHERE ticket = ? RETURNING proof_pauses AS n`,
        at,
        JSON.stringify(search),
        ticket,
      )[0].n,
    loseHistory: (ticket) => void all("UPDATE returns SET proof_state = 'lost' WHERE ticket = ?", ticket),
    knows: (ticket) => all('SELECT 1 FROM jobs WHERE ticket = ?', ticket).length > 0,
    async recover(purchase, outcome) {
      const job = { ...newJob(purchase), outcome, finished: true, claimState: 'done' as const };
      await settlement.save(job, { recovered: true });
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
    returns,

    /** When the lane of the returns has something to do, or null. */
    returnWakeAt(now: number) {
      const [flight] = all<{ at: number | null }>(
        'SELECT min(close_at) AS at FROM returns WHERE attempt IS NOT NULL',
      );
      if (flight.at !== null) return flight.at;
      return all<{ at: number | null }>(
        `SELECT min(max(close_at, CASE WHEN ${unclaimedYet} THEN 0 ELSE claim_at + ${CLAIM_EXPIRY_MS} END)) AS at
         FROM returns JOIN jobs USING (ticket) WHERE ${returnable}`,
        now,
        ...listed,
      )[0].at;
    },
    /** When to read the next draw without a proof again, or null. */
    missingProofAt: () =>
      all<{ at: number | null }>(
        `SELECT min(proof_at) AS at FROM returns JOIN jobs USING (ticket)
         WHERE ${unproven}`,
      )[0].at,
    /** Tickets that could be closed since `before`, for the alert about late returns. */
    lateReturns: (before: number) =>
      all<{ n: number; oldest: number | null; ticket: string | null }>(
        // SQLite takes the other column from the row of the minimum.
        `SELECT count(*) AS n, min(due_at) AS oldest, ticket FROM returns JOIN jobs USING (ticket)
         WHERE closed = 0 AND proof_state <> 'lost' AND NOT ${awaitsHistory} AND due_at <= ? AND ${covered}`,
        before,
        ...listed,
      )[0],
    /** When the oldest open ticket could be closed, or null. */
    oldestReturn: () =>
      all<{ at: number | null }>(
        `SELECT min(due_at) AS at FROM returns JOIN jobs USING (ticket)
         WHERE closed = 0 AND proof_state <> 'lost' AND NOT ${awaitsHistory} AND ${covered}`,
        ...listed,
      )[0].at,
    /** Whether the fee of a return may still be charged. */
    returnInFlight: () => all('SELECT 1 FROM returns WHERE attempt IS NOT NULL LIMIT 1').length > 0,

    /** Proofs whose public file has not been read back. */
    dueProofs: (now: number) =>
      all<{ ticket: string; purchase: string; body: string }>(
        `SELECT ticket, purchase, proof AS body FROM returns WHERE proof_state = 'saved' AND proof_at <= ?
         ORDER BY proof_at LIMIT 10`,
        now,
      ),
    nextProofAt: () =>
      all<{ at: number | null }>("SELECT min(proof_at) AS at FROM returns WHERE proof_state = 'saved'")[0].at,
    markProofPublished(ticket: string) {
      all(
        `UPDATE returns SET proof_state = 'published', proof = NULL, proof_failures = 0,
           proof_failing_since = NULL WHERE ticket = ?`,
        ticket,
      );
    },
    /** Wait twice as long after each failure. The time of the first one outlives a restart. */
    failProof(ticket: string, now: number, { first, longest }: { first: number; longest: number }) {
      const [{ proof_failures: n }] = all<{ proof_failures: number }>(
        'SELECT proof_failures FROM returns WHERE ticket = ?',
        ticket,
      );
      all(
        `UPDATE returns SET proof_failures = proof_failures + 1, proof_at = ?,
           proof_failing_since = coalesce(proof_failing_since, ?) WHERE ticket = ?`,
        now + backOff(n, first, longest),
        now,
        ticket,
      );
    },
    /**
     * Finished draws whose record is not public, and those whose proof failed to become public. A record that
     * waits for its history was reported by itself. The first call starts the age of a record, and it outlives
     * a restart.
     */
    unpublished(now: number) {
      all(
        `INSERT INTO returns (ticket, unpublished_since)
         SELECT ticket, ? FROM jobs WHERE outcome IS NOT NULL AND published = 0
         ON CONFLICT (ticket) DO UPDATE SET unpublished_since = excluded.unpublished_since
         WHERE unpublished_since IS NULL`,
        now,
      );
      return all<{ n: number; oldest: number | null; ticket: string | null }>(
        `SELECT count(*) AS n, min(CASE WHEN published = 1 OR ${awaitsHistory} THEN proof_failing_since
             ELSE min(unpublished_since, coalesce(proof_failing_since, unpublished_since)) END) AS oldest, ticket
         FROM returns JOIN jobs USING (ticket)
         WHERE outcome IS NOT NULL AND ((published = 0 AND NOT ${awaitsHistory}) OR (proof_state = 'saved' AND proof_failing_since IS NOT NULL))`,
      )[0];
    },

    number: (name: Named) => read(name),
    setNumber: (name: Named, value: number) => write(name, value),

    hasJob: (ticket: string) => all('SELECT 1 FROM jobs WHERE ticket = ?', ticket).length > 0,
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
        `SELECT count(*) AS n, min(CASE WHEN ${nextInLine} THEN own_at END) AS next,
                min(claim_since) AS oldest FROM ${claims} WHERE claim_state = ? AND own_at IS NOT NULL`,
        ...listed,
        state,
      )[0];
    },
    /** The oldest first. A win whose last read failed goes after the others, so it cannot hold them back. */
    nextDueClaim(now: number, state: 'pending' | 'deferred_zero_balance') {
      return all<{ ticket: string }>(
        `SELECT ticket FROM ${claims} WHERE claim_state = ? AND own_at <= ? AND ${nextInLine}
         ORDER BY claim_state = 'pending' AND claim_failures > 0, accepted_slot, position LIMIT 1`,
        ...listed,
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
    hasUnsaved: (ticket: string) => all('SELECT 1 FROM unsaved WHERE ticket = ?', ticket).length > 0,
    unsavedSlot: (ticket: string) =>
      all<{ slot: number }>('SELECT slot FROM unsaved WHERE ticket = ?', ticket)[0]?.slot ?? 0,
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
        // A past refund still counts as judged after its incident is resumed.
        if (
          reason === 'refunded' &&
          all("SELECT 1 FROM stops WHERE ticket = ? AND reason = 'refunded' LIMIT 1", ticket).length
        ) {
          all("UPDATE jobs SET judged = 1 WHERE ticket = ? AND outcome = 'refunded'", ticket);
          return null;
        }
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
    /** Requests of returns. They are not among those of `requests`, because they have their own limit. */
    returnRequests: (day: number) => read(`returnRequests:${day}`),
    countReturnRequest: (day: number) => countToday('returnRequests', day),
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
