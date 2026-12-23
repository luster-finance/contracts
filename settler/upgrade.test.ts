// A new version starts on the storage that caef77b or dfed09c wrote, and could be replaced by them again.
import { expect, test } from 'bun:test';
import type { DrawOutcome } from '../scripts/ecvrf-check';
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
};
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
const versions = { caef77b: [], dfed09c: later };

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
    feed: { open() {}, state: () => null, lostAt: () => 0, distrust() {} },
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

test.each(['caef77b', 'dfed09c'] as const)('what %s saved continues', async (version) => {
  const { store, alarm, service } = start(previous(version), 329_600 + 3 * 30_000);
  expect(await store.settlement.unfinished()).toEqual([ticket]);
  expect((await store.settlement.load(ticket)) as unknown).toEqual(job);
  expect(await store.checks.unpublished()).toEqual([ticket]);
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
  expect(next.number).toBe(78);
});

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
        return [name, of.sql.exec(`SELECT * FROM pragma_table_info('${name}')`).toArray()];
      });
  const { store, service } = start(host, 10_000_000);
  // The purchase of the previous version is finished, and its reads for unused reservations are spent.
  host.sql.exec("UPDATE jobs SET finished = 1, outcome = 'settled', judged = 1, published = 1");
  const day = utcDay(now * 1_000);
  for (let i = 0; i < 4_000; i++) store.countWatchRead(day);
  await service.reserve(request('b'.repeat(32)));
  await service.wake();
  expect(tablesOf(host)).toEqual(tablesOf(previous()));
  // The previous version reads every number by its full name, or by `requests:` and `priorityFee:`.
  expect(
    names()
      .filter((name) => !before.has(name))
      .toSorted(),
  ).toEqual(['fundsSince', 'savingDay', `watchReads:${day}`]);
  expect(store.requests('settle', day)).toBe(1_234);
});
