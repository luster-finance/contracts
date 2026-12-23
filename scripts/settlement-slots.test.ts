import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { startFaultRpc } from './fault-rpc';
import {
  conditions,
  failureOf,
  fromArchive,
  judge,
  remaining,
  report,
  rule,
  slotsOf,
  type Result,
  type Row,
} from './settlement-slots';

const row = (changes: Partial<Row> = {}): Row => ({
  ticket: 'ticket',
  accepted: 100,
  finalized: 132,
  notYetFinalized: 131,
  readable: 140,
  built: 142,
  firstSend: 143,
  landed: 145,
  elapsedMs: 45 * 200,
  outcome: 'settled',
  claimed: false,
  sends: 1,
  transactions: 1,
  ...changes,
});

test('the finality wait of each purchase is replaced with two slots', () => {
  expect(rule).toEqual({
    decidedAt: '2026-12-23 10:10 JST',
    formula: 'adjusted = total - finality + 2',
    normalLimit: 48,
    lostSendsLimit: 72,
  });
  expect(slotsOf(row())).toEqual({ total: 45, finality: 32, adjusted: 15, slotMs: 200, nominal: 45 });
  expect(slotsOf(row({ finalized: 101 }))).toMatchObject({ total: 45, finality: 1, adjusted: 46 });
  expect(slotsOf(row({ landed: null }))).toMatchObject({ total: null, finality: 32, adjusted: null });
});

test('limits include their own value', () => {
  const at = (adjusted: number) => row({ finalized: 102, landed: 100 + adjusted });
  expect(failureOf(at(48), conditions.idle)).toBeNull();
  expect(failureOf(at(49), conditions.load)).toBe('over 48');
  expect(failureOf(at(72), conditions['lost-2'])).toBeNull();
  expect(failureOf(at(73), conditions['lost-2'])).toBe('over 72');
  expect(failureOf(at(95), conditions['lost-3'])).toBeNull();
});

test('a refund, a missing claim or an unresolved ticket fails where it should', () => {
  const refunded = row({ outcome: 'refunded', claimed: true, landed: 200 });
  expect(failureOf(refunded, conditions.idle)).toBe('refunded');
  expect(failureOf(refunded, conditions.blocked)).toBeNull();
  expect(failureOf(row(), conditions.blocked)).toBe('settled');
  expect(failureOf({ ...refunded, claimed: false }, conditions.limited)).toBe('unclaimed');
  expect(failureOf(row({ outcome: 'pending', landed: null }), conditions.restart)).toBe('unresolved');
  expect(failureOf(row({ finalized: null }), conditions.idle)).toBe('unmeasured');
});

const result = (changes: Partial<Result> = {}): Result => ({
  condition: 'idle',
  attempt: 1,
  ticksPerSlot: 32,
  slotMs: 201.23,
  rows: Array.from({ length: 30 }, () => row()),
  finished: true,
  ...changes,
});

test('the report lists every purchase and fails an incomplete or empty run', () => {
  const complete = report([result()]);
  expect(complete.passed).toBe(true);
  expect(complete.markdown).toContain(
    '| idle | 1 | 32 | 30/30 | 201.2 | 200.0 | 45 | 32 | 15 | 48 | 0 | 0 | passed |',
  );
  // What was added later must not read as fixed before the measurement.
  const paragraph = (text: string) => complete.markdown.split('\n').find((line) => line.includes(text))!;
  for (const decided of ['2026-12-23 10:10 JST', '2026-12-23 10:34 JST', '2026-12-23 10:48 JST'])
    expect(paragraph(decided)).toContain('before any measurement');
  expect(paragraph('Added at 2026-12-23 11:15 JST')).toContain('not used for it');
  expect(paragraph('Added at 2026-12-23 11:15 JST')).not.toContain('before any measurement');
  expect(paragraph('Added at 2026-12-23 11:18 JST')).toContain('during the measurement');
  expect(paragraph('Added at 2026-12-23 11:18 JST')).not.toContain('refund');
  expect(paragraph('Added at 2026-12-23 11:24 JST')).toContain('a refund that never reaches the buyer');
  expect(paragraph('Added at 2026-12-23 11:24 JST')).toContain('a purchase whose outcome is unknown');
  expect(paragraph('the first attempts used 32 ticks')).toContain('after its first results');
  expect(paragraph('the first attempts used 32 ticks')).not.toContain('before any measurement');
  expect(complete.markdown).toContain('one new run is allowed');
  expect(complete.markdown.match(/\| ticket \| 45 \| 32 \| 15 \| 31–32 \| 200.0 \| 45 \|/g)).toHaveLength(30);
  expect(report([result({ rows: result().rows.slice(1) })]).passed).toBe(false);
  expect(report([]).passed).toBe(false);
});

test('a condition without a slot standard says so and still needs final states', () => {
  const refunds = Array.from({ length: 10 }, () => row({ outcome: 'refunded', claimed: true }));
  const unlimited = report([result({ condition: 'lost-3', rows: refunds })]);
  expect(unlimited.passed).toBe(true);
  expect(unlimited.markdown).toContain(
    '| lost-3 | 1 | 32 | 10/10 | 201.2 | 200.0 | - | 32 | - | none | 10 | 0 |',
  );
  expect(unlimited.markdown).toContain('has no slot standard');
  refunds[3] = row({ outcome: 'refunded', claimed: false });
  expect(report([result({ condition: 'lost-3', rows: refunds })]).passed).toBe(false);
});

test('long slots make a condition invalid, on average or for one purchase', () => {
  const slow = (ms: number) => row({ elapsedMs: 45 * ms });
  const withOne = (ms: number) => result({ rows: [slow(ms), ...result().rows.slice(1)] });
  expect(judge(result({ slotMs: 210 }))).toBe('passed');
  expect(judge(result({ slotMs: 210.1 }))).toBe('not valid');
  expect(judge(withOne(240))).toBe('passed');
  expect(judge(withOne(240.1))).toBe('not valid');
  // Shorter slots only make the limit harder to meet.
  expect(judge(result({ slotMs: 150 }))).toBe('passed');
  expect(judge(result({ slotMs: Number.NaN }))).toBe('not valid');
  expect(report([withOne(300)]).markdown).toContain('slots took 300 ms instead of 200');
});

test('an attempt that stopped has failed once a purchase was accepted, and is not valid before that', () => {
  const started = result({ slotMs: null, rows: [], finished: false });
  expect(judge(started)).toBe('not valid');
  const open = row({ outcome: 'pending', landed: null, elapsedMs: null });
  for (const slotMs of [201, 400]) {
    // The process ended during the settlement of the last accepted purchase.
    expect(judge(result({ slotMs, rows: [row(), open], finished: false }))).toBe('failed');
    expect(judge(result({ slotMs, rows: [open], finished: false }))).toBe('failed');
    // Every saved purchase had settled, and the run still did not end by itself.
    expect(judge(result({ slotMs, rows: result().rows.slice(5), finished: false }))).toBe('failed');
  }
  // A run that ended by itself fails too, however long its slots were.
  for (const slotMs of [201, 400]) expect(judge(result({ slotMs, rows: [open] }))).toBe('failed');
  const cancelled = report([result({ rows: [row(), open], finished: false }), result({ attempt: 2 })]);
  expect(cancelled.passed).toBe(false);
  expect(cancelled.markdown).toContain('| failed, stopped early |');
  expect(cancelled.markdown).toContain('unresolved');
  expect(report([started, result({ attempt: 2 })]).passed).toBe(true);
});

/** The first two cores belong to the validator, and the values are for the other two. */
const loaded = (...settler: number[]): Result['cores'] => ({
  total: 4,
  validator: [0, 1],
  settler: [2, 3],
  spinning: 2,
  usage: [0.3, 0.5, ...settler],
});

test('the load condition counts only if its own cores were busy enough on average', () => {
  const withLoad = (cores: Result['cores']) => judge(result({ condition: 'load', cores }));
  expect(withLoad(loaded(0.6, 1))).toBe('passed');
  expect(withLoad(loaded(0.6, 0.99))).toBe('not valid');
  // The first run recorded no usage, and a busy validator core is no load on the settler.
  expect(withLoad(undefined)).toBe('not valid');
  expect(withLoad({ ...loaded(1, 1)!, usage: null })).toBe('not valid');
  expect(withLoad({ ...loaded(1, 1)!, settler: null })).toBe('not valid');
  expect(withLoad({ ...loaded(0.1, 0.1)!, usage: [1, 1, 0.1, 0.1] })).toBe('not valid');
  // Too little load excuses no purchase above the limit.
  const late = [row({ finalized: 102, landed: 149, elapsedMs: 49 * 200 })];
  expect(judge(result({ condition: 'load', cores: loaded(0, 0), rows: late }))).toBe('failed');
  // Other conditions only record it.
  expect(judge(result({ cores: { ...loaded(0, 0)!, validator: null, settler: null } }))).toBe('passed');
  const { markdown } = report([result({ condition: 'load', cores: loaded(0.9, 0.96) })]);
  expect(markdown).toContain('Cores: 4, validator on 0, 1 (40% busy), settler on 2, 3 (93% busy)');
  expect(markdown).toContain('Busy share of each core: 0: 30%, 1: 50%, 2: 90%, 3: 96%.');
  const decided = markdown.split('\n').find((line) => line.includes('2026-12-23 11:27 JST'))!;
  expect(decided).toContain('after the first results');
  expect(decided).toContain('at least 80% busy');
  const third = markdown.split('\n').find((line) => line.includes('Decided at 2026-12-23 12:22 JST'))!;
  expect(third).toContain('after the second results');
  expect(third).toContain('uses 21 ticks per slot');
  const chosen = markdown.split('\n').find((line) => line.startsWith('How 21 was chosen'))!;
  expect(chosen).toContain('24 decided at 2026-12-23 12:18 JST. Neither was measured.');
  expect(chosen).toContain('considered and rejected');
  expect(third).toContain('The first used 32 and the second 30');
  const fourth = markdown.split('\n').find((line) => line.startsWith('Changed at 2026-12-23 12:49 JST'))!;
  expect(fourth).toContain('after the third results');
  expect(fourth).toContain('is a guess');
  expect(fourth).toContain('is the last one whatever it shows');
  const others = Object.entries(conditions).filter(([name]) => !['load', 'idle-devnet'].includes(name));
  expect(conditions.load.ticksPerSlot).toBe(21);
  expect(others.every(([, { ticksPerSlot }]) => ticksPerSlot === 30)).toBe(true);
});

/** One valid first attempt of every condition. */
const firstRun = () =>
  (Object.keys(conditions) as Result['condition'][]).map((condition) =>
    result({
      condition,
      ...(condition === 'load' && { cores: loaded(0.8, 0.8) }),
      rows: Array.from({ length: conditions[condition].purchases }, () =>
        row(condition === 'blocked' ? { outcome: 'refunded', claimed: true } : {}),
      ),
    }),
  );

test('a complete report needs one first attempt of every condition and names what is undecided', () => {
  const all = firstRun();
  expect(report(all, true).passed).toBe(true);
  expect(report(all, true).markdown).toContain(
    '**Overall result: passed.** Conditions without a valid attempt: none.',
  );
  const slow = all.map((item) => (item.condition === 'load' ? { ...item, slotMs: 369 } : item));
  expect(report(slow, true).passed).toBe(false);
  expect(report(slow, true).markdown).toContain(
    '**Overall result: failed.** Conditions without a valid attempt: load.',
  );
  // A lost file must not read as a condition that is still to be measured.
  for (const results of [all.slice(1), [...all, all[0]], all.map((item) => ({ ...item, attempt: 2 }))]) {
    expect(() => report(results, true)).toThrow('Not exactly one first attempt');
    expect(() => remaining(results)).toThrow('Not exactly one first attempt');
  }
});

test('a refund that never reaches the buyer fails its condition even if the slots were too long', () => {
  const rows = [row({ outcome: 'refunded', claimed: false, landed: 220, elapsedMs: 120 * 215 })];
  for (const slotMs of [201, 215]) expect(judge(result({ condition: 'slow', slotMs, rows }))).toBe('failed');
});

test('a purchase above the limit fails its condition even if the slots were too long', () => {
  const long = (adjusted: number) =>
    row({ finalized: 102, landed: 100 + adjusted, elapsedMs: adjusted * 260 });
  const withOne = (condition: 'idle' | 'lost-2' | 'slow', adjusted: number) =>
    judge(result({ condition, slotMs: 215, rows: [long(adjusted), row()] }));
  expect(withOne('idle', 48)).toBe('not valid');
  expect(withOne('idle', 49)).toBe('failed');
  expect(withOne('lost-2', 72)).toBe('not valid');
  expect(withOne('lost-2', 73)).toBe('failed');
  // Without a limit, the slots decide nothing.
  expect(withOne('slow', 95)).toBe('not valid');
});

test('the first run keeps its own rules for an attempt that stopped between purchases', () => {
  const stopped = result({
    condition: 'lost-3',
    slotMs: 215,
    rows: [row(), row()],
    finished: false,
    stopped: 'Blockhash not found',
  });
  expect(judge(stopped)).toBe('failed');
  const first = { ...stopped, judgedBy: 'e25c183' } as const;
  expect(judge(first)).toBe('not valid');
  // A purchase whose outcome is unknown can have been accepted, so it must not disappear.
  expect(judge({ ...first, rows: [], unsavedPurchase: 'unknown' })).toBe('failed');
  expect(judge({ ...first, rows: [], unsavedPurchase: 'not accepted' })).toBe('not valid');
  // With valid slots, the first rules fail a run that did not reach every purchase.
  expect(judge({ ...first, slotMs: 201 })).toBe('failed');
  const markdown = report([first]).markdown;
  expect(markdown).toContain('| not valid, stopped early: Blockhash not found |');
});

test('archived files are used only as they were uploaded', () => {
  // The first version of the script wrote neither the setting nor whether the run ended.
  const { condition, attempt, slotMs, rows } = result({ condition: 'lost-3', slotMs: 215 });
  const content = JSON.stringify({ condition, attempt, slotMs, rows: rows.slice(0, 2) });
  const file = {
    name: 'lost-3-1.json',
    artifact: 7,
    sha256: createHash('sha256').update(content).digest('hex'),
    stopped: 'Blockhash not found',
  };
  const archive = {
    run: 'url',
    commit: 'e25c183',
    ticksPerSlot: 32,
    judgedBy: 'e25c183',
    files: [file],
  } as const;
  const kept = { ...archive, files: [...archive.files] };
  const [read] = fromArchive(kept, [{ name: file.name, content }]);
  expect(read).toMatchObject({ ticksPerSlot: 32, finished: false, stopped: 'Blockhash not found' });
  expect(judge(read)).toBe('not valid');
  const own = { ...kept, files: [{ ...file, ticksPerSlot: 38 }] };
  expect(fromArchive(own, [{ name: file.name, content }])[0].ticksPerSlot).toBe(38);
  expect(() => fromArchive(kept, [{ name: file.name, content: content.replace('215', '205') }])).toThrow(
    'differs from the archive',
  );
  // Files of a later run already contain everything, so nothing in them is replaced.
  const later = JSON.stringify(result({ attempt: 2, ticksPerSlot: 30 }));
  const second = {
    run: 'url',
    commit: '7c849e6',
    files: [{ name: 'idle-2.json', artifact: 8, sha256: createHash('sha256').update(later).digest('hex') }],
  };
  expect(fromArchive(second, [{ name: 'idle-2.json', content: later }])).toEqual([JSON.parse(later)]);
  expect(() => fromArchive(second, [{ name: 'idle-2.json', content: later.replace('201', '199') }])).toThrow(
    'differs from the archive',
  );
  expect(() => fromArchive(kept, [])).toThrow('differ');
  expect(() => fromArchive(kept, [{ name: 'other.json', content }])).toThrow('differs from the archive');
});

test('only conditions without a valid attempt are measured again, and a failed one stops everything', () => {
  const all = firstRun();
  expect(remaining(all)).toEqual([]);
  const slow = (name: string) => (item: Result) =>
    item.condition === name ? { ...item, slotMs: 215 } : item;
  const mixed = all.map(slow('slow')).map(slow('idle'));
  expect(remaining(mixed)).toEqual(['idle', 'slow']);
  const second = [...mixed, result({ attempt: 2, ticksPerSlot: 30 })];
  expect(remaining(second)).toEqual(['slow']);
  const both = report(second, true).markdown;
  expect(both).toContain('| idle | 1 | 32 | 30/30 | 215.0 |');
  expect(both).toContain('| idle | 2 | 30 | 30/30 | 201.2 |');
  // A condition that was never valid is not measured a fourth time, and the report still names it.
  const last = [...second, result({ condition: 'slow', attempt: 3, slotMs: 215 })];
  expect(remaining(last)).toEqual([]);
  expect(report(last, true).markdown).toContain('Conditions without a valid attempt: slow.');
  const late = Array.from({ length: 10 }, () => row({ landed: 300, elapsedMs: 200 * 200 }));
  expect(() =>
    remaining(mixed.map((item) => (item.condition === 'lost-1' ? { ...item, rows: late } : item))),
  ).toThrow('Failed conditions: lost-1');
});

test('the 0.24-second condition is informative whatever it shows', () => {
  const rows = [row({ outcome: 'pending', landed: null, elapsedMs: null })];
  const only = report([result({ condition: 'idle-devnet', slotMs: 300, rows })]);
  expect(only.passed).toBe(true);
  expect(only.markdown).toContain('| informative |');
});

test('only an invalid attempt can be repeated, and every attempt stays listed', () => {
  const late = result().rows.with(0, row({ landed: 100 + 200, elapsedMs: 200 * 200 }));
  const [invalid, failed, good] = [{ slotMs: 250 }, { rows: late }, {}];
  const run = (...attempts: Partial<Result>[]) =>
    report(attempts.map((changes, i) => result({ ...changes, attempt: i + 1 })));
  expect(run(invalid, good).passed).toBe(true);
  expect(run(invalid, invalid, good).passed).toBe(true);
  expect(run(invalid, invalid, invalid).passed).toBe(false);
  // The fourth attempt is one too many, also when an earlier one left no file.
  expect(run(invalid, invalid, invalid, good).passed).toBe(false);
  expect(report([result({ ...invalid }), result({ attempt: 4 })]).passed).toBe(false);
  const repeated = run(failed, good);
  expect(repeated.passed).toBe(false);
  expect(repeated.markdown).toContain('| passed, does not count |');
  expect(run(good, failed).passed).toBe(true);
  expect(run(invalid, good).markdown).toContain('### idle, attempt 1, 32 ticks per slot');
});

test('the load condition gets a fourth attempt and no fifth, and its warm-up stays separate', () => {
  const load = (attempt: number, changes: Partial<Result> = {}) =>
    result({ condition: 'load', attempt, cores: loaded(1, 1), ...changes });
  const invalid = [1, 2, 3].map((attempt) => load(attempt, { slotMs: 243 }));
  const others = firstRun().filter(({ condition }) => condition !== 'load');
  expect(remaining([...others, ...invalid])).toEqual(['load']);
  const warm = load(4, { warmUp: { ms: 60_000, slotMs: 260 } });
  const all = report([...others, ...invalid, warm], true);
  expect(all.passed).toBe(true);
  expect(all.markdown).toContain('60 seconds. Its slots lasted 260.0 ms on average');
  // Whatever the fourth shows, nothing follows it.
  const last = [...others, ...invalid, load(4, { slotMs: 243 })];
  expect(remaining(last)).toEqual([]);
  expect(report([...last, load(5)], true).passed).toBe(false);
});

test('the fault proxy spoils only the armed requests and forwards the rest', async () => {
  const forwarded: string[] = [];
  const upstream = Bun.serve({
    port: 0,
    async fetch(request) {
      const { id, method } = (await request.json()) as { id: number; method: string };
      forwarded.push(method);
      return Response.json({ jsonrpc: '2.0', id, result: method });
    },
  });
  const call = async (url: string, method: string) =>
    (await fetch(url, { method: 'POST', body: JSON.stringify({ id: 1, method }) })).status;
  const proxies = [
    startFaultRpc(upstream.url.href, { kind: 'drop', count: 2 }),
    startFaultRpc(upstream.url.href, { kind: 'limited', count: 1 }),
    startFaultRpc(upstream.url.href, { kind: 'blocked' }),
  ];
  const [drop, limited, blocked] = proxies;
  try {
    proxies.forEach((proxy) => proxy.arm());
    expect(await call(drop.url, 'getSlot')).toBe(200);
    for (const expected of [504, 504, 200]) expect(await call(drop.url, 'sendTransaction')).toBe(expected);
    expect(drop.seen).toEqual({ requests: 4, sends: 3, dropped: 2, limited: 0 });
    for (const expected of [429, 200]) expect(await call(limited.url, 'getSlot')).toBe(expected);
    expect(await call(blocked.url, 'sendTransaction')).toBe(504);
    blocked.unblock();
    expect(await call(blocked.url, 'sendTransaction')).toBe(200);
    expect(forwarded).toEqual(['getSlot', 'sendTransaction', 'getSlot', 'sendTransaction']);
  } finally {
    await Promise.all([...proxies.map((proxy) => proxy.stop()), upstream.stop(true)]);
  }
});
