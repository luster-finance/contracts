// Both log harnesses. One RPC key is in the query of its URL, and the other one in the path.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pool, reservation, secrets, startHarness, until } from './harness.ts';

const key = 'f4k3aaaa0000bbbb1111cccc';

type Mode = 'ok' | '429' | '403' | 'timeout' | 'exception' | 'redirect';
const modes: Mode[] = ['ok', '429', '403', 'timeout', 'exception', 'redirect'];

export async function testLogs(configured: string, sentTo: string, header: string | null) {
  const harness = await startHarness();
  const { calls } = harness;
  const host = new URL(sentTo).hostname;
  let mode: Mode = 'ok';
  let followed = 0;
  before(async () => {
    harness.intercept(async (request) => {
      if (new URL(request.url).hostname === 'elsewhere.example') {
        followed++;
        return Response.json({});
      }
      assert.equal(request.url, sentTo);
      assert.equal(request.headers.get('x-token'), header);
      if (mode === '429' || mode === '403')
        return new Response(`refused ${configured}`, { status: Number(mode) });
      if (mode === 'exception') throw new Error(`failed to fetch ${configured} with ${key}`);
      if (mode === 'timeout') await sleep(3_000);
      if (mode === 'redirect')
        return new Response(null, { status: 307, headers: { location: `https://elsewhere.example/${key}` } });
    });
    await harness.listen();
    await harness.deploy({ CHECK_RPC_URLS: '', RPC_NAMES: 'settle' }, { SOLANA_RPC_URLS: configured });
  });
  after(() => harness.close());

  for (const next of modes)
    test(`${host}: ${next} leaves no key in the log`, async () => {
      mode = next;
      // A new instance must not depend on what the previous mode left in memory.
      if (next !== modes[0]) await harness.evict();
      // A status may use what the previous mode saved. A reservation reads everything again.
      const status = await harness.call('status', pool);
      if (next === 'ok') assert.equal(status.state, 'open');
      const { state } = await harness.call('reserve', reservation(1));
      assert.equal(state, next === 'ok' ? 'reserved' : 'unavailable');
      await harness.kick();
      const sent = calls.length;
      assert.ok(await until(() => calls.length > sent, 9_000), 'the alarm still runs');
      const log = harness.logged();
      for (const secret of [key, host, 'elsewhere.example', ...Object.values(secrets)])
        assert.ok(!log.includes(secret));
      assert.equal(followed, 0);
      // The failures are in the log, so the checks above looked at the right lines.
      if (next !== 'ok') assert.ok(log.includes(next === '429' ? 'rateLimit' : 'transport'));
    });
}

export const dummyKey = key;
