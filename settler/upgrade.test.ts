// A new version starts on the storage that the version of caef77b wrote, and could be replaced by it again.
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

function previous() {
  const host = openSqliteHost();
  for (const statement of [...tables.split(';'), ...rows]) host.sql.exec(statement);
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
    feed: { open() {}, close() {}, state: () => null, distrust() {} },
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

test('purchases, reservations, stops, drills and counts of the previous version continue', async () => {
  const { store, alarm, service } = start(previous(), 329_600 + 3 * 30_000);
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
  const { service } = start(host, 10_000_000);
  await service.reserve(request('b'.repeat(32)));
  const columns = (table: string) => host.sql.exec(`SELECT * FROM pragma_table_info('${table}')`).toArray();
  const before = previous();
  for (const table of ['jobs', 'unsaved', 'readings', 'reservations', 'stops', 'drills', 'numbers'])
    expect(columns(table)).toEqual(before.sql.exec(`SELECT * FROM pragma_table_info('${table}')`).toArray());
});
