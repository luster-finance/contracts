import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { poolAddress } from '../client/gacha.mjs';
import { subscriptions } from '../settler/feed';
import { verifyRpcFeed } from './verify-rpc-feed';

const key = 'f4k3aaaa0000bbbb1111cccc';
const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
});

type Rpc = {
  status?: number;
  refuses?: string;
  leavesOut?: string;
  closesEarly?: boolean;
  /** When the node sends a slot, in milliseconds after the subscription, and which one. */
  slots?: readonly (readonly [at: number, slot: number])[];
};
/** A node that answers every subscription and then sends one message of each kind. */
async function run(
  { status, refuses, leavesOut, closesEarly, slots = [[0, 1]] }: Rpc = {},
  times: { watchMs: number; silenceMs?: number } = { watchMs: 200 },
) {
  const tokens: (string | null)[] = [];
  const sent: { id: number; method: string; params: unknown[] }[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request, server) {
      tokens.push(request.headers.get('x-token'));
      if (status) return new Response(`Refused ${key}`, { status });
      return server.upgrade(request) ? undefined : new Response(null, { status: 400 });
    },
    websocket: {
      message(socket, data) {
        const request = JSON.parse(String(data)) as (typeof sent)[number];
        sent.push(request);
        const { id, method } = request;
        if (method === refuses) return void socket.send(JSON.stringify({ id, error: { message: key } }));
        socket.send(JSON.stringify({ id, result: id }));
        const notification = method.replace('Subscribe', 'Notification');
        if (notification === leavesOut) return;
        if (notification === 'slotNotification')
          for (const [at, slot] of slots)
            setTimeout(
              () => socket.send(JSON.stringify({ method: notification, params: { result: { slot } } })),
              at,
            );
        else socket.send(JSON.stringify({ method: notification, params: {} }));
        if (closesEarly) socket.close();
      },
    },
  });
  servers.push(server);
  const lines: string[] = [];
  const passed = await verifyRpcFeed(
    { url: `http://127.0.0.1:${server.port}/`, headers: { 'x-token': key } },
    (line) => lines.push(line),
    { connectMs: 1_000, ...times },
  );
  expect(lines.join()).not.toContain(key);
  expect(lines.join()).not.toContain('127.0.0.1');
  return { passed, lines, tokens, sent };
}

test('it sends the key in the header and the subscriptions of the settler, and prints only counts', async () => {
  const { passed, lines, tokens, sent } = await run();
  expect(passed).toBe(true);
  expect(tokens).toEqual([key]);
  expect(sent.slice(0, 3)).toEqual(subscriptions(poolAddress.toBase58()) as typeof sent);
  expect(lines).toEqual([
    'connection: yes',
    'accountSubscribe: yes',
    'slotSubscribe: yes',
    'logsSubscribe: yes',
    'slotNotification: yes (1)',
    'accountNotification: yes (2)',
    'logsNotification: yes (2)',
    'a slot at least every 3 seconds: yes',
    'connected until the end: yes',
  ]);
});

test('a refused connection or subscription, a missing message and an early end are a no', async () => {
  for (const [rpc, line] of [
    [{ status: 401 }, 'connection: no'],
    [{ refuses: 'accountSubscribe' }, 'accountSubscribe: no'],
    [{ refuses: 'slotSubscribe' }, 'slotSubscribe: no'],
    [{ refuses: 'logsSubscribe' }, 'logsSubscribe: no'],
    [{ leavesOut: 'slotNotification' }, 'a slot at least every 3 seconds: no'],
    [{ leavesOut: 'accountNotification' }, 'accountNotification: no (0)'],
    [{ leavesOut: 'logsNotification' }, 'logsNotification: no (0)'],
    [{ closesEarly: true }, 'connected until the end: no'],
  ] as const) {
    const { passed, lines } = await run(rpc);
    expect(passed).toBe(false);
    expect(lines).toContain(line);
    expect(lines).toHaveLength(9);
  }
});

test('the first slot can be late too, and a repeated slot is silence', async () => {
  const times = { watchMs: 900, silenceMs: 500 };
  const at = [0, 200, 400, 600, 800];
  const line = 'a slot at least every 3 seconds: ';
  for (const [slots, answer] of [
    [at.map((ms, i) => [ms, i + 1] as const), 'yes'],
    [[[700, 1]], 'no'],
    [at.map((ms) => [ms, 1] as const), 'no'],
  ] as const)
    expect((await run({ slots }, times)).lines).toContain(line + answer);
});

test('the command names a bad setting without its value', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'rpc-feed-'));
  try {
    writeFileSync(
      join(directory, '.env'),
      `RPC_URL=https://made-up-name.example\nQUICKNODE_API_KEY=${key}\n`,
    );
    const child = Bun.spawn([process.execPath, join(import.meta.dirname, 'verify-rpc-feed.ts')], {
      cwd: directory,
      env: { PATH: process.env.PATH, HOME: directory },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const output = (await new Response(child.stdout).text()) + (await new Response(child.stderr).text());
    expect(await child.exited).toBe(1);
    expect(output).toBe('RPC_URL is not a QuickNode URL without a key\n');
  } finally {
    rmSync(directory, { recursive: true });
  }
});
