// A new version starts on the storage that an earlier one wrote, and could be replaced by it again.
import { expect, test } from 'bun:test';
import type { DrawOutcome } from '../scripts/ecvrf-check';
import type { SettlementJob } from '../scripts/ecvrf-settlement';
import { createEcvrfSettler, type SettlementChain, type SettlementEvent } from '../scripts/ecvrf-settler';
import { createPoolService, utcDay } from './service';
import { openSqliteHost } from './sqlite-host';
import { createPoolStore } from './store';

const now = 1_790_000_000;
const [reserved, ticket] = ['a'.repeat(32), 'Ticket1111111111111111111111111111111111111'];

/** The tables of caef77b, as its first start creates them. Do not update them with the present schema. */
const tables = `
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
CREATE TABLE IF NOT EXISTS stops (
  number INTEGER PRIMARY KEY, reason TEXT NOT NULL, since INTEGER NOT NULL, ticket TEXT NOT NULL,
  slots INTEGER, resumed_at INTEGER
);
CREATE TABLE IF NOT EXISTS drills (number INTEGER PRIMARY KEY, since_slot INTEGER NOT NULL, ticket TEXT);
CREATE TABLE IF NOT EXISTS numbers (name TEXT PRIMARY KEY, value INTEGER NOT NULL)`;

/** A purchase whose settlement was sent, one resumed and one open stop, a used drill and the counters. */
const job = {
  ticket,
  revision: 3,
  purchase: { ticket, pool: 'pool', buyer: 'buyer', acceptedSlot: 1_000, deadlineSlot: 1_096 },
  admission: null,
  withheld: null,
  drill: null,
  attempt: {
    signature: 'settle-1',
    transaction: 'c2lnbmVk',
    lastValidBlockHeight: 1_150,
    minContextSlot: 1_001,
    purpose: 'settle',
    preflightPassed: true,
    rejected: null,
  },
  past: [{ purpose: 'settle', signature: 'settle-0', end: 'expired', reason: null }],
  failures: {},
  finalizedSlot: 1_002,
  retryAt: 0,
  outcome: null,
  finished: false,
} satisfies SettlementJob;
const rows = [
  `INSERT INTO jobs VALUES ('${ticket}', 3, 0, NULL, 0, 0, 0, 1000, NULL, '${JSON.stringify(job)}')`,
  `INSERT INTO readings VALUES ('${ticket}', 'settle', '{"source":"settle","status":"found"}')`,
  `INSERT INTO reservations VALUES ('${reserved}', ${now + 90})`,
  `INSERT INTO stops VALUES (77, 'late', 70, 'old', 80, 75)`,
  `INSERT INTO drills VALUES (1, 900, 'drilled')`,
  `INSERT INTO numbers VALUES ('watchUntil', ${(now + 90) * 1_000}), ('scannedAt', ${now - 600}),
     ('stateVersion', 2), ('stateWritten', 2), ('requests:settle:${utcDay(now * 1_000)}', 1234)`,
];

/** What dfed09c adds. */
const later = [
  'CREATE TABLE IF NOT EXISTS arrivals (request_id TEXT PRIMARY KEY, minute INTEGER NOT NULL)',
  `INSERT INTO arrivals VALUES ('${reserved}', ${Math.floor(now / 60)})`,
  `INSERT INTO numbers VALUES ('balanceValue', 10000000), ('balanceAt', ${now * 1_000 - 9_000}),
     ('balanceFinished', 0), ('readsFingerprint', 1), ('targetAt', ${now * 1_000 - 9_000})`,
];
/** What e60998a adds. Its schema is that of dfed09c. */
const shares = [
  ...later,
  `INSERT INTO numbers VALUES ('savingDay', ${utcDay(now * 1_000)}), ('watchReads:${utcDay(now * 1_000)}', 77),
     ('logTraffic:${utcDay(now * 1_000)}', 5)`,
];
/** What 02e960e adds. */
const claims = [
  ...shares,
  'ALTER TABLE jobs ADD COLUMN claim_state TEXT',
  'ALTER TABLE jobs ADD COLUMN claim_at INTEGER',
  'ALTER TABLE jobs ADD COLUMN claim_since INTEGER',
  'ALTER TABLE jobs ADD COLUMN claim_fee TEXT',
  'ALTER TABLE jobs ADD COLUMN claim_failures INTEGER NOT NULL DEFAULT 0',
  `INSERT INTO numbers VALUES ('winnerScannedAt', ${now - 600}), ('claimScheduleReady', 1),
     ('settlementWakeAt', ${(now + 3) * 1_000}), ('settlementWakeFor', ${(now + 90) * 1_000}),
     ('winnerRequests:${utcDay(now * 1_000)}', 12)`,
];
const versions = { caef77b: [], dfed09c: later, e60998a: shares, '02e960e': claims };

function previous(version: keyof typeof versions = 'dfed09c') {
  const host = openSqliteHost();
  for (const statement of [...tables.split(';'), ...rows, ...versions[version]]) host.sql.exec(statement);
  return host;
}

function start(host: ReturnType<typeof previous>, balance: number) {
  const store = createPoolStore(host);
  const alarm = { at: null as number | null };
  const service = createPoolService({
    pool: 'pool',
    store,
    clock: { now: () => now * 1_000 },
    alarm: {
      next: async () => alarm.at,
      set: async (at) => void (alarm.at = at),
      clear: async () => void (alarm.at = null),
    },
    settler: { advanceAll: async () => new Map(), recover: async () => true, resume: async () => true },
    checkAll: async () => {},
    chain: {
      rightCluster: async () => true,
      rightPool: async () => true,
      servesHistory: async () => true,
      readPurchase: async () => ({ state: 'pending', unsupported: '', acceptedSlot: null }),
      queueHead: async () => ticket,
      finalizedSlot: async () => 1_010,
      readOutcome: async () => ({ outcome: {} as DrawOutcome }),
      feePayerBalance: async () => balance,
    },
    feed: {
      open() {},
      state: () => null,
      pending: () => ({ tickets: new Map(), accountUntil: 0 }),
      acknowledge() {},
      reconcileAccount: () => undefined,
      lostAt: () => 0,
      distrust() {},
    },
    sources: ['settle'],
    limited: () => false,
    writeState: async () => {},
    config: {
      fingerprint: 1,
      issues: [],
      resumeStop: '',
      manualStop: false,
      drill: null,
      dailyRequests: 10_000,
    },
    report() {},
    background: () => {},
  });
  return { store, alarm, service };
}
const request = (requestId: string) => ({ pool: 'pool', requestId, expiresAt: now + 60 });

test.each(['caef77b', 'dfed09c', 'e60998a', '02e960e'] as const)(
  'what %s saved continues',
  async (version) => {
    const { store, alarm, service } = start(previous(version), 329_600 + 3 * 30_000);
    expect(await store.settlement.unfinished()).toEqual([ticket]);
    expect((await store.settlement.load(ticket)) as unknown).toEqual(job);
    expect(await store.checks.unpublished(Date.now())).toEqual([ticket]);
    expect(await store.checks.readings(ticket)).toHaveLength(1);
    expect(store.knowsDrill(1)).toBe(true);
    expect(store.drillSlot(1)).toBeNull();
    expect(store.requests('settle', utcDay(now * 1_000))).toBe(1_234);
    await service.kick();
    expect(alarm.at).toBe((now + 3) * 1_000);
    // The old reservation keeps its later expiry, and it still counts next to the purchase and a new one.
    expect(await service.reserve(request(reserved))).toEqual({ state: 'reserved', expiresAt: now + 90 });
    expect((await service.reserve(request('b'.repeat(32)))).state).toBe('reserved');
    expect((await service.reserve(request('c'.repeat(32)))).state).toBe('stopped');
    // Incident numbers continue after the last one.
    const next = store.addStop({ reason: 'late', ticket: 'new', slots: 73, now: 76 });
    expect(next?.number).toBe(78);
  },
);

test('an active stop of the previous version stays until its own number resumes it', async () => {
  const host = previous();
  host.sql.exec('UPDATE stops SET resumed_at = NULL');
  const { service } = start(host, 10_000_000);
  expect(await service.status('pool')).toEqual({ state: 'stopped', since: 70, reason: 'late' });
});

test('the previous version could start again on the new storage', async () => {
  const host = previous();
  const names = () =>
    (host.sql.exec('SELECT name FROM numbers').toArray() as { name: string }[]).map(({ name }) => name);
  const before = new Set(names());
  const tablesOf = (of: typeof host) =>
    of.sql
      .exec("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .toArray()
      .map((row) => {
        const { name } = row as { name: string };
        return [name, of.sql.exec(`SELECT * FROM pragma_table_info('${name}')`).toArray()] as const;
      });
  const { store, service } = start(host, 10_000_000);
  // The purchase of the previous version is finished, and its reads for unused reservations are spent.
  const finished = { ...job, outcome: 'settled', finished: true, attempt: null };
  host.sql.exec(
    "UPDATE jobs SET finished = 1, outcome = 'settled', judged = 1, published = 1, job = ?",
    JSON.stringify(finished),
  );
  const day = utcDay(now * 1_000);
  for (let i = 0; i < 4_000; i++) store.countWatchRead(day);
  await service.reserve(request('b'.repeat(32)));
  await service.wake();
  const oldTables = tablesOf(previous());
  const newTables = new Map(tablesOf(host));
  expect(
    oldTables.map(([name, columns]) => [name, newTables.get(name)?.slice(0, columns.length)] as const),
  ).toEqual(oldTables);
  // The previous Worker saves with an explicit column list. It can still insert and update jobs.
  host.sql.exec(
    `INSERT INTO jobs (ticket, revision, finished, outcome, halted, accepted_slot, job)
    VALUES (?, ?, ?, ?, ?, ?, ?)`,
    'older-write',
    1,
    1,
    'settled',
    0,
    1000,
    JSON.stringify({ ...finished, ticket: 'older-write', revision: 1 }),
  );
  host.sql.exec('UPDATE jobs SET judged = 1, published = 1 WHERE ticket = ?', 'older-write');
  expect(createPoolStore(host).claimQueue(now * 1_000, 'pending').n).toBe(2);
  // The previous version reads every number by its full name, or by `requests:` and `priorityFee:`.
  expect(
    names()
      .filter((name) => !before.has(name))
      .toSorted(),
  ).toEqual(['fundsSince', 'savingDay', `watchReads:${day}`]);
  expect(store.requests('settle', day)).toBe(1_234);
});

test('a failed migration can be started again without disturbing older writes', async () => {
  const host = previous();
  const upgrade = () =>
    createPoolStore({
      ...host,
      sql: {
        exec(query, ...bindings) {
          if (query.startsWith('ALTER TABLE jobs ADD COLUMN claim_at')) throw new Error('interrupted');
          return host.sql.exec(query, ...bindings);
        },
      },
    });
  expect(upgrade).toThrow('interrupted');
  const finished = { ...job, outcome: 'settled', finished: true, attempt: null };
  host.sql.exec('UPDATE jobs SET finished = 1, outcome = ?, job = ?', 'settled', JSON.stringify(finished));
  const upgraded = createPoolStore(host);
  expect(upgraded.countUnfinished()).toBe(0);
  expect(upgraded.nextDueClaim(now * 1_000, 'pending')).toBe(ticket);
  expect(await upgraded.settlement.load(ticket)).toMatchObject({ ...finished, claimState: 'pending' });
});

test('a restart resumes only unpaid claims from old saves and a finalized scan', async () => {
  const host = previous();
  const winner = 'old-win',
    paid = 'old-paid-win',
    refund = 'old-refund',
    discovered = 'chain-only';
  const { acceptedSlot: _, ...withoutAcceptedSlot } = job.purchase;
  for (const id of [winner, paid, refund]) {
    const outcome = id === refund ? 'refunded' : 'settled';
    const saved = {
      ...job,
      ticket: id,
      purchase: { ...withoutAcceptedSlot, ticket: id },
      outcome,
      finished: true,
      attempt: null,
    };
    host.sql.exec(
      'INSERT INTO jobs VALUES (?, ?, 1, ?, 0, 1, ?, 1000, ?, ?)',
      id,
      saved.revision,
      outcome,
      Number(id !== winner),
      id === winner ? 'saved draft' : null,
      JSON.stringify(saved),
    );
  }
  const first = createPoolStore(host);
  expect(first.countUnfinished()).toBe(1);
  expect(first.claimQueue(now * 1_000, 'pending')).toMatchObject({ n: 2, next: 0 });
  expect(await first.settlement.load(ticket)).toEqual(job);
  expect(await first.checks.loadDraft(winner)).toBe('saved draft');

  const paidTickets = new Set([paid, refund]);
  const built: string[] = [],
    sent: string[] = [],
    reports: SettlementEvent[] = [];
  let slot = 1010;
  const chain: SettlementChain = {
    async readPurchase(id) {
      return { state: 'settled', purchase: { ...job.purchase, ticket: id, acceptedSlot: 1001 } };
    },
    async readAdmission() {
      throw new Error('no settlement expected');
    },
    readOutcome: async () => ({ outcome: { status: 'settled' } }),
    async readTicket({ ticket: id }) {
      return { slot, state: 'settled', claimed: paidTickets.has(id) };
    },
    async readStatuses() {
      return new Map();
    },
    async confirmedSlot() {
      return slot + 1;
    },
    async finalizedBlockHeight() {
      return slot;
    },
    async queueHead() {
      return null;
    },
    async unclaimedRefunds() {
      return [];
    },
    async build(purpose, { ticket: id }) {
      expect(purpose).toBe('claim');
      built.push(id);
      return {
        signature: id,
        transaction: `signed ${id}`,
        minContextSlot: slot,
        lastValidBlockHeight: slot + 100,
      };
    },
    async send(attempt) {
      sent.push(attempt.signature);
      paidTickets.add(attempt.signature);
      return { status: 'unknown', reason: 'transport' };
    },
  };
  for (let run = 0; run < 2; run++) {
    const store = createPoolStore(host);
    const settler = createEcvrfSettler({
      store: store.settlement,
      chain,
      clock: { now: () => now * 1_000 },
      limits: {
        maxSameFailures: 3,
        maxRebuildsAfterLanding: 4,
        retryDelayMs: 10_000,
        haltedCheckMs: 600_000,
        deferredClaimMs: 5_400_000,
        unsupportedCheckMs: 3_600_000,
      },
      report: (event) => reports.push(event),
    });
    expect(await settler.recoverWins(async () => [winner, discovered])).toBe(true);
    for (let id; (id = store.nextDueClaim(now * 1_000, 'pending'));) {
      await settler.advanceClaim(id);
      store.delayClaim(id, now * 1_000 + 1);
    }
    // The next process finds the same claims due.
    host.sql.exec("UPDATE jobs SET claim_at = 0 WHERE claim_state = 'pending'");
    slot++;
  }
  const final = createPoolStore(host);
  expect(built).toEqual([winner, discovered]);
  expect(sent).toEqual(built);
  expect(reports).toEqual([]);
  expect(final.unjudged()).toEqual([]);
  // The record of a win that only the chain knows may exist already, so no other one is written.
  expect(final.awaitingRecord()).not.toContain(discovered);
  expect(final.awaitingRecord()).toContain(winner);
  expect(final.countUnfinished()).toBe(1);
  expect(final.claimQueue(now * 1_000, 'pending')).toMatchObject({ n: 0, next: null });
  expect(await final.checks.loadDraft(winner)).toBe('saved draft');
  expect((await final.settlement.load(winner))?.purchase as unknown).toEqual({
    ...withoutAcceptedSlot,
    ticket: winner,
  });
  expect(await final.settlement.load(ticket)).toEqual(job);
});

/** Finished tickets of the previous version: `settled` ones with a landed settlement, and a refund. */
function finishedHost() {
  const host = previous();
  for (const [id, outcome] of [
    ['old-win', 'settled'],
    ['old-refund', 'refunded'],
  ]) {
    const saved = {
      ...job,
      ticket: id,
      purchase: { ...job.purchase, ticket: id },
      outcome,
      finished: true,
      attempt: null,
    };
    host.sql.exec(
      'INSERT INTO jobs VALUES (?, 4, 1, ?, 0, 1, 1, 1000, NULL, ?)',
      id,
      outcome,
      JSON.stringify(saved),
    );
  }
  return host;
}
const everything = { mode: 'all' } as const;
const proof = { purchase: 'bought', body: '{}', slot: 2_000 };
const proofs = (host: ReturnType<typeof previous>) =>
  host.sql.exec('SELECT ticket, proof_state, closed FROM returns ORDER BY ticket').toArray();

test('finished tickets of the previous version get a proof first, and are returned only after it', async () => {
  const host = finishedHost();
  const store = createPoolStore(host, everything);
  // The purchase that is still open is no part of it.
  expect(proofs(host)).toEqual([
    { ticket: 'old-refund', proof_state: 'missing', closed: 0 },
    { ticket: 'old-win', proof_state: 'missing', closed: 0 },
  ]);
  const at = now * 1_000;
  expect(store.returns.due(at)).toEqual([]);
  expect(store.missingProofAt()).toBe(0);
  await store.returns.saveProof('old-win', proof, at);
  expect(store.returns.due(at)).toEqual([]);
  store.markProofPublished('old-win');
  expect(store.returns.due(at).map(({ purchase }) => purchase.ticket)).toEqual(['old-win']);
});

test('the migration to the returns can stop anywhere and run again, and the second start changes nothing', async () => {
  const host = finishedHost();
  const interrupted = (statement: string) => () =>
    createPoolStore({
      ...host,
      sql: {
        exec(query, ...bindings) {
          if (query.trim().startsWith(statement)) throw new Error('interrupted');
          return host.sql.exec(query, ...bindings);
        },
      },
    });
  expect(interrupted('CREATE TABLE IF NOT EXISTS returns')).toThrow('interrupted');
  expect(interrupted('INSERT OR IGNORE INTO returns')).toThrow('interrupted');
  const store = createPoolStore(host, everything);
  await store.returns.saveProof('old-win', proof, now * 1_000);
  const before = proofs(host);
  createPoolStore(host, everything);
  expect(proofs(host)).toEqual(before);
});

test('the previous version continues after returns were prepared, and what it finishes meanwhile gets a proof', async () => {
  const host = finishedHost();
  const store = createPoolStore(host);
  await store.returns.saveProof('old-win', proof, now * 1_000);
  store.markProofPublished('old-win');
  // The previous version reads and writes only its own columns. It settles and publishes the open purchase.
  const read = host.sql.exec('SELECT finished, outcome, published FROM jobs ORDER BY ticket').toArray();
  expect(read).toHaveLength(3);
  host.sql.exec(
    "UPDATE jobs SET revision = 5, finished = 1, outcome = 'settled', judged = 1, published = 1, job = ? WHERE ticket = ?",
    JSON.stringify({ ...job, revision: 5, outcome: 'settled', finished: true, attempt: null }),
    ticket,
  );
  const again = createPoolStore(host, everything);
  expect(proofs(host)).toContainEqual({ ticket, proof_state: 'missing', closed: 0 });
  expect(proofs(host)).toContainEqual({ ticket: 'old-win', proof_state: 'published', closed: 0 });
  expect(again.nextDueClaim(now * 1_000, 'pending')).not.toBe('old-win');
});

/** Finished draws as 02e960e saves them, in each state of a claim. */
function claimsHost() {
  const host = previous('02e960e');
  const claim = { ...job.attempt, purpose: 'claim', signature: 'claim-1' };
  for (const [id, outcome, finished, state, claimAt, fee, attempt] of [
    ['paid', 'settled', 1, 'done', null, null, null],
    ['waiting', 'settled', 1, 'pending', 0, null, null],
    ['sent', 'settled', 1, 'pending', now * 1_000 + 9_000, 'claim-1', claim],
    ['unpaid', 'refunded', 0, 'deferred_zero_balance', now * 1_000 + 9_000, null, null],
    ['refunded', 'refunded', 1, 'done', null, null, null],
  ] as const) {
    const purchase = { ...job.purchase, ticket: id };
    const saved = { ...job, ticket: id, purchase, outcome, finished: !!finished, attempt, claimState: state };
    host.sql.exec(
      `INSERT INTO jobs VALUES (?, 5, ?, ?, 0, 1, 1, 1000, NULL, ?, ?, ?, ?, ?, 0)`,
      id,
      finished,
      outcome,
      JSON.stringify(saved),
      state,
      claimAt,
      state === 'pending' ? now * 1_000 - 60_000 : null,
      fee,
    );
  }
  return host;
}
const jobsOf = (host: ReturnType<typeof previous>) =>
  host.sql.exec('SELECT * FROM jobs ORDER BY ticket').toArray();

test('the claims of 02e960e continue as they were while returns are off', () => {
  const host = claimsHost();
  const before = jobsOf(host);
  const store = createPoolStore(host);
  // The migration itself changes no job, so 02e960e could continue at once.
  expect(jobsOf(host)).toEqual(before);
  const at = now * 1_000 + 10_000;
  // The sent claim is followed first, and the refund has its own line.
  expect(store.nextDueClaim(at, 'pending')).toBe('sent');
  expect(store.claimQueue(at, 'pending').n).toBe(2);
  expect(store.nextDueClaim(at, 'deferred_zero_balance')).toBe('unpaid');
  expect(store.pendingWinnerFees()).toBe(1);
  expect(store.number('winnerScannedAt')).toBe(now - 600);
  expect(store.winnerRequests(utcDay(now * 1_000))).toBe(12);
  expect([store.returnWakeAt(at), store.returnInFlight()]).toEqual([null, false]);
  expect(proofs(host).map((row) => (row as { ticket: string }).ticket)).toEqual([
    'paid',
    'refunded',
    'sent',
    'unpaid',
    'waiting',
  ]);
});

test('02e960e continues its claims after returns were prepared, and the returns after it', async () => {
  const host = claimsHost();
  const store = createPoolStore(host);
  const at = now * 1_000;
  for (const id of ['paid', 'waiting', 'sent']) {
    await store.returns.saveProof(id, proof, at);
    store.markProofPublished(id);
  }
  store.unpublished(at);
  store.setNumber('returnScannedAt', now);
  // 02e960e reads its columns by name and its numbers by full name. It pays the waiting win.
  const [{ job: saved }] = host.sql.exec("SELECT job FROM jobs WHERE ticket = 'waiting'").toArray() as {
    job: string;
  }[];
  const paid = { ...(JSON.parse(saved) as SettlementJob), revision: 6, claimState: 'done' as const };
  host.sql.exec(
    `INSERT INTO jobs (ticket, revision, finished, outcome, halted, accepted_slot, job, claim_state,
                       claim_at, judged, published)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (ticket) DO UPDATE SET revision = excluded.revision, job = excluded.job,
       claim_state = excluded.claim_state, claim_at = excluded.claim_at`,
    'waiting',
    6,
    1,
    'settled',
    0,
    1_000,
    JSON.stringify(paid),
    'done',
    null,
    0,
    0,
  );
  const again = createPoolStore(host, everything);
  expect(again.returns.due(at).map(({ purchase }) => purchase.ticket)).toEqual(['paid', 'waiting']);
  // The claim that was sent before can still land, so its ticket waits for it.
  expect(again.nextDueClaim(at + 10_000, 'pending')).toBe('sent');
});
