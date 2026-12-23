import { expect, test } from 'bun:test';
import { startFaultRpc } from './fault-rpc';
import { conditions, failureOf, report, rule, slotsOf, type Row } from './settlement-slots';

const row = (changes: Partial<Row> = {}): Row => ({
  ticket: 'ticket',
  accepted: 100,
  finalized: 132,
  readable: 140,
  built: 142,
  firstSend: 143,
  landed: 145,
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
  expect(slotsOf(row())).toEqual({ total: 45, finality: 32, adjusted: 15 });
  expect(slotsOf(row({ finalized: 101 }))).toEqual({ total: 45, finality: 1, adjusted: 46 });
  expect(slotsOf(row({ landed: null }))).toEqual({ total: null, finality: 32, adjusted: null });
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

test('the report lists every purchase and fails an incomplete or empty run', () => {
  const rows = Array.from({ length: 30 }, () => row());
  const complete = report([{ condition: 'idle', slotMs: 201.23, rows }]);
  expect(complete.passed).toBe(true);
  expect(complete.markdown).toContain('| idle | 30/30 | 201.2 | 45 | 32 | 15 | 48 | 0 | 0 |');
  expect(complete.markdown).toContain('2026-12-23 10:10 JST');
  expect(complete.markdown.match(/\| ticket \| 45 \| 32 \| 15 \|/g)).toHaveLength(30);
  expect(report([{ condition: 'idle', slotMs: 200, rows: rows.slice(1) }]).passed).toBe(false);
  expect(report([]).passed).toBe(false);
  const refunds = Array.from({ length: 10 }, () => row({ outcome: 'refunded', claimed: true, landed: 200 }));
  const unlimited = report([{ condition: 'lost-3', slotMs: 200, rows: refunds }]);
  expect(unlimited.passed).toBe(true);
  expect(unlimited.markdown).toContain('| lost-3 | 10/10 | 200.0 | - | 32 | - | none | 10 | 0 |');
  expect(unlimited.markdown).toContain('has no slot standard');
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
