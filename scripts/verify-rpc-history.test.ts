import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import clusters from '../client/clusters.json';
import { poolAddress } from '../client/gacha.mjs';
import { connectRpc } from './ecvrf-relayer';
import { verifyRpcHistory } from './verify-rpc-history';

const key = 'f4k3aaaa0000bbbb1111cccc';
const signature = '5'.repeat(88);
const failing = { error: { code: -32011, message: `History is not available for ${key}` } };
const answers: Record<string, object> = {
  getGenesisHash: { result: clusters.devnet.genesisHash },
  getSignaturesForAddress: { result: [{ signature, slot: 7, err: null, memo: null, blockTime: null }] },
  getTransaction: {
    result: {
      slot: 7,
      blockTime: null,
      meta: null,
      transaction: {
        signatures: [signature],
        message: {
          accountKeys: [poolAddress.toBase58()],
          header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 },
          instructions: [],
          recentBlockhash: '1'.repeat(32),
        },
      },
    },
  },
};

async function run(changes: Record<string, object> = {}) {
  const calls: { method: string; params: unknown[]; token: string | null }[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { id, method, params } = (await request.json()) as {
        id: string;
        method: string;
        params: unknown[];
      };
      calls.push({ method, params, token: request.headers.get('x-token') });
      return Response.json({ jsonrpc: '2.0', id, ...answers[method], ...changes[method] });
    },
  });
  const lines: string[] = [];
  try {
    const { connection } = connectRpc(
      { url: server.url.href, headers: { 'x-token': key } },
      { timeoutMs: 2_000 },
    );
    return { passed: await verifyRpcHistory(connection, (line) => void lines.push(line)), lines, calls };
  } finally {
    await server.stop(true);
  }
}

test('three answers show that the history of the pool can be read with the key in a header', async () => {
  const { passed, lines, calls } = await run();
  expect(passed).toBe(true);
  expect(lines).toEqual([
    'Devnet genesis hash: yes',
    'Pool signatures readable: yes',
    'Pool transaction readable: yes',
  ]);
  expect(calls.map(({ method }) => method)).toEqual([
    'getGenesisHash',
    'getSignaturesForAddress',
    'getTransaction',
  ]);
  expect(calls.every(({ token }) => token === key)).toBe(true);
  expect(calls[1].params[0]).toBe(poolAddress.toBase58());
});

test('a refused, empty or missing answer is a no that shows nothing of the RPC', async () => {
  for (const [changes, last] of [
    [{ getGenesisHash: { result: 'mainnet' } }, 'Devnet genesis hash: no'],
    [{ getGenesisHash: { ...failing, result: undefined } }, 'Devnet genesis hash: no'],
    [{ getSignaturesForAddress: { ...failing, result: undefined } }, 'Pool signatures readable: no'],
    [{ getSignaturesForAddress: { result: [] } }, 'Pool signatures readable: no'],
    [{ getTransaction: { ...failing, result: undefined } }, 'Pool transaction readable: no'],
    [{ getTransaction: { result: null } }, 'Pool transaction readable: no'],
  ] as [Record<string, object>, string][]) {
    const { passed, lines } = await run(changes);
    expect(passed).toBe(false);
    expect(lines.at(-1)).toBe(last);
    expect(lines.join()).not.toContain(key);
  }
});

test('the command reads the .env of its directory and names a bad setting without its value', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'rpc-history-'));
  try {
    // This host is refused before any request is made.
    writeFileSync(
      join(directory, '.env'),
      `RPC_URL=https://made-up-name.example\nQUICKNODE_API_KEY=${key}\n`,
    );
    const child = Bun.spawn([process.execPath, join(import.meta.dirname, 'verify-rpc-history.ts')], {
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
