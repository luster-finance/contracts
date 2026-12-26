import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { Connection } from '@solana/web3.js';
import clusters from '../client/clusters.json' with { type: 'json' };
import devnet from '../tests/fixtures/devnet-version-1.json' with { type: 'json' };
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

test.each([
  [1, 0],
  [2, 1],
])('a version %d transaction leaves %d unreadable', async (version, unreadableTransactions) => {
  const { slot, transaction } = devnet.json;
  const answers: Record<string, unknown> = {
    getSlot: slot,
    getFirstAvailableBlock: 0,
    getSignaturesForAddress: [{ signature: transaction.signatures[0], slot, err: null, memo: null }],
  };
  const answer = (method: string, params: { maxSupportedTransactionVersion: number }[]) => {
    if (method !== 'getTransaction') return { result: answers[method] };
    return params[1].maxSupportedTransactionVersion < version
      ? { error: { code: -32015, message: `Transaction version (${version}) is not supported` } }
      : { result: { ...devnet.json, version } };
  };
  const connection = new Connection('http://127.0.0.1:1', {
    fetch: (async (_: unknown, init: { body: string }) => {
      const { id, method, params } = JSON.parse(init.body);
      return Response.json({ jsonrpc: '2.0', id, ...answer(method, params) });
    }) as unknown as typeof fetch,
  });
  expect(await countEcvrfClosures(connection, slot)).toMatchObject({ count: 0, unreadableTransactions });
});

async function runCounter(
  firstAvailableBlock: number,
  slots = [9, 5],
  { genesis = clusters.devnet.genesisHash as string | null, hostname = '127.0.0.1' } = {},
) {
  const methods: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const { id, method } = (await request.json()) as { id: string; method: string };
      methods.push(method);
      const answers: Record<string, unknown> = {
        getGenesisHash: genesis,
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
  const endpoint = new URL(server.url);
  endpoint.hostname = hostname;
  try {
    const script = join(import.meta.dirname, 'count-ecvrf-closures.ts');
    const child = Bun.spawn([process.execPath, '--env-file=/dev/null', script, '5'], {
      env: { PATH: process.env.PATH, GACHA_READ_RPC: endpoint.href },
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
  expect(result.methods).toEqual(['getGenesisHash', 'getSlot', 'getFirstAvailableBlock']);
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
    'getGenesisHash',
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

test.each([
  ['serves another cluster', clusters.testnet.genesisHash, 'The RPC does not serve Devnet'],
  ['does not return a genesis hash', null, 'Could not read the requested finalized history'],
])('the closure counter exits 2 without reading if the RPC %s', async (_, genesis, message) => {
  // Any other name than 127.0.0.1 counts as a remote RPC.
  const result = await runCounter(4, [8, 5], { genesis, hostname: 'localhost' });
  expect(result.code).toBe(2);
  expect(result.stdout).toBe('');
  expect(result.methods).toEqual(['getGenesisHash']);
  expect(result.stderr.trim()).toBe(message);
});

test('the closure counter reads a remote Devnet RPC and a local validator', async () => {
  const devnet = await runCounter(4, [8, 5], { hostname: 'localhost' });
  const local = await runCounter(4, [8, 5], { genesis: 'local' });
  expect([devnet.code, local.code]).toEqual([0, 0]);
});
