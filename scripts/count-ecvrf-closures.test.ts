import { expect, test } from 'bun:test';
import { join } from 'node:path';
import type { Connection } from '@solana/web3.js';
import { countEcvrfClosures } from './count-ecvrf-closures.ts';

test('the closure counter walks back beyond 1,000 signatures', async () => {
  const cursors: (string | undefined)[] = [];
  const fake = {
    getSlot: async () => 2_000,
    getFirstAvailableBlock: async () => 0,
    getSignaturesForAddress: async (_address: unknown, options: { before?: string }) => {
      cursors.push(options.before);
      const failed = { InstructionError: [0, 'InvalidArgument'] };
      return options.before
        ? [
            { signature: 'older', slot: 1_000, err: null },
            { signature: 'upgrade', slot: 999, err: failed },
          ]
        : Array.from({ length: 1_000 }, (_, i) => ({
            signature: `entry-${i}`,
            slot: 2_000 - i,
            err: failed,
          }));
    },
    getTransaction: async () => null,
  } as unknown as Connection;
  expect(await countEcvrfClosures(fake, 999)).toEqual({
    fromSlot: 999,
    throughSlot: 2_000,
    count: 0,
    unreadableTransactions: 1,
  });
  expect(cursors).toEqual([undefined, 'entry-999']);
});

async function runCounter(firstAvailableBlock: number, slots = [9, 5]) {
  const methods: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { id, method } = (await request.json()) as { id: string; method: string };
      methods.push(method);
      const answers: Record<string, unknown> = {
        getSlot: 10,
        getFirstAvailableBlock: firstAvailableBlock,
        getSignaturesForAddress: slots.map((slot) => ({
          signature: `at-${slot}`,
          slot,
          // Only the transaction at slot 9 succeeded, so only that one is read.
          err: slot === 9 ? null : { InstructionError: [0, 'InvalidArgument'] },
          memo: null,
          blockTime: null,
        })),
        getTransaction: null,
      };
      return Response.json({ jsonrpc: '2.0', id, result: answers[method] });
    },
  });
  try {
    const script = join(import.meta.dirname, 'count-ecvrf-closures.ts');
    const child = Bun.spawn([process.execPath, '--env-file=/dev/null', script, '5'], {
      env: { PATH: process.env.PATH, GACHA_READ_RPC: server.url.href },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout, stderr, methods };
  } finally {
    server.stop(true);
  }
}

test('the closure counter exits 2 if the start slot has been pruned', async () => {
  const result = await runCounter(6);
  expect(result.code).toBe(2);
  expect(result.stdout).toBe('');
  expect(result.methods).toEqual(['getSlot', 'getFirstAvailableBlock']);
  expect(result.stderr.trim()).toBe('Could not read the requested finalized history');
});

test('the closure counter exits 2 and reports unreadable transactions', async () => {
  const result = await runCounter(4);
  expect(result.code).toBe(2);
  expect(JSON.parse(result.stdout)).toEqual({
    fromSlot: 5,
    throughSlot: 10,
    count: 0,
    unreadableTransactions: 1,
  });
  expect(result.methods).toEqual([
    'getSlot',
    'getFirstAvailableBlock',
    'getSignaturesForAddress',
    'getTransaction',
  ]);
});

test.each([
  ['is empty', []],
  ['ends one slot after the start', [8, 6]],
  ['skips the start', [8, 4]],
])('the closure counter exits 2 if the signature list %s', async (_, slots) => {
  const result = await runCounter(4, slots);
  expect(result.code).toBe(2);
  expect(result.stdout).toBe('');
  expect(result.stderr.trim()).toBe('Could not read the requested finalized history');
});

test.each([
  ['ends in the first slot', [8, 5]],
  ['continues before the first slot', [8, 5, 4]],
])('the closure counter exits 0 if the signature list %s', async (_, slots) => {
  const result = await runCounter(4, slots);
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ count: 0, unreadableTransactions: 0 });
});
