import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import clusters from '../client/clusters.json';
import { gachaProgram, poolAddress } from '../client/gacha.mjs';
import { connectRpc } from './ecvrf-relayer';
import { verifyRpcReads } from './verify-rpc-history';

const key = 'f4k3aaaa0000bbbb1111cccc';
const newest = { signature: '5'.repeat(88), slot: 9, err: null, memo: null, blockTime: null };
const failed = { ...newest, signature: '4'.repeat(88), slot: 8, err: { InstructionError: [0, 'Custom'] } };
const creation = { ...newest, signature: '3'.repeat(88), slot: 7 };
const failing = {
  result: undefined,
  error: { code: -32011, message: `History is not available for ${key}` },
};
const context = { slot: 40 };
const account = (owner: string) => ({
  owner,
  data: [Buffer.from('data').toString('base64'), 'base64'],
  executable: false,
  lamports: 1,
  rentEpoch: 0,
});
const status = { slot: 7, confirmations: null, err: null, confirmationStatus: 'finalized' };
const transaction = (signature: string, slot: number, before: number) => ({
  slot,
  blockTime: null,
  meta: {
    err: null,
    fee: 5_000,
    innerInstructions: [],
    logMessages: [],
    preBalances: [before],
    postBalances: [1],
  },
  transaction: {
    signatures: [signature],
    message: {
      accountKeys: [poolAddress.toBase58()],
      header: { numRequiredSignatures: 1, numReadonlySignedAccounts: 0, numReadonlyUnsignedAccounts: 0 },
      instructions: [],
      recentBlockhash: '1'.repeat(32),
    },
  },
});
const answers: Record<string, object> = {
  getGenesisHash: { result: clusters.devnet.genesisHash },
  getSlot: { result: 40 },
  getBlockHeight: { result: 30 },
  getBalance: { result: { context, value: 0 } },
  getAccountInfo: {
    result: { context, value: account('Sysvar1111111111111111111111111111111111111') },
  },
  getMultipleAccounts: { result: { context, value: [account(gachaProgram.toBase58()), null] } },
  getProgramAccounts: { result: [] },
  getLatestBlockhash: {
    result: { context, value: { blockhash: '1'.repeat(32), lastValidBlockHeight: 180 } },
  },
  getSignaturesForAddress: { result: [newest, failed, creation] },
  getSignatureStatuses: { result: { context, value: [status] } },
  getBlockTime: { result: 1_790_000_000 },
  getSlotLeaders: { result: [poolAddress.toBase58()] },
};
const methods = [
  'getGenesisHash',
  'getSlot',
  'getBlockHeight',
  'getBalance',
  'getAccountInfo',
  'getMultipleAccounts',
  'getProgramAccounts',
  'getLatestBlockhash',
  'getSignaturesForAddress',
  'getTransaction',
  'getSignatureStatuses',
  'getBlockTime',
  'getSlotLeaders',
];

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
      const read =
        params?.[0] === creation.signature
          ? transaction(creation.signature, creation.slot, 0)
          : transaction(newest.signature, newest.slot, 1);
      const answer = method === 'getTransaction' ? { result: read } : answers[method];
      return Response.json({ jsonrpc: '2.0', id, ...answer, ...changes[method] });
    },
  });
  const lines: string[] = [];
  try {
    const { connection } = connectRpc(
      { url: server.url.href, headers: { 'x-token': key } },
      { timeoutMs: 2_000 },
    );
    return { passed: await verifyRpcReads(connection, (line) => void lines.push(line)), lines, calls };
  } finally {
    await server.stop(true);
  }
}

test('every method that the settler reads with is tried once, and nothing is sent', async () => {
  const { passed, lines, calls } = await run();
  expect(lines).toEqual(methods.map((method) => `${method}: yes`));
  expect(passed).toBe(true);
  expect([...new Set(calls.map(({ method }) => method))]).toEqual(methods);
  expect(calls.every(({ token }) => token === key)).toBe(true);
});

test('the status of the creation of the pool is searched in the history', async () => {
  const { calls } = await run();
  expect(calls.find(({ method }) => method === 'getSignatureStatuses')?.params).toEqual([
    [creation.signature],
    { searchTransactionHistory: true },
  ]);
});

test('the reads cover every method that the settler calls', async () => {
  const sources = ['ecvrf-relayer.ts', 'ecvrf-prover.ts', '../client/gacha.mts', '../client/payments.mts'];
  const text = await Promise.all(sources.map((file) => Bun.file(join(import.meta.dirname, file)).text()));
  const called = [...text.join('\n').matchAll(/connection\s*\.((?:get|send|simulate|request)\w+)\(/g)].map(
    ([, name]) => name.replace(/(Info)?AndContext$/, '$1').replace(/AccountsInfo$/, 'Accounts'),
  );
  expect([...new Set(called)].filter((name) => !methods.includes(name))).toEqual(['sendRawTransaction']);
});

test('each refused method is a no that shows nothing of the RPC, and the others are still tried', async () => {
  for (const method of methods.slice(1)) {
    const { passed, lines } = await run({ [method]: failing });
    expect(passed).toBe(false);
    expect(lines).toContain(`${method}: no`);
    expect(lines).toHaveLength(methods.length);
    expect(lines.join()).not.toContain(key);
  }
});

test('an answer that proves nothing is a no', async () => {
  for (const [method, result] of [
    ['getSignaturesForAddress', []],
    ['getTransaction', null],
    // The pool already existed before this transaction, so older history is missing.
    ['getTransaction', transaction(creation.signature, creation.slot, 1)],
    ['getSignatureStatuses', { context, value: [null] }],
    ['getSignatureStatuses', { context, value: [{ ...status, confirmationStatus: 'confirmed' }] }],
    ['getMultipleAccounts', { context, value: [null, null] }],
    ['getBlockTime', null],
    ['getSlotLeaders', []],
  ] as [string, unknown][]) {
    const { passed, lines } = await run({ [method]: { result } });
    expect(passed).toBe(false);
    expect(lines).toContain(`${method}: no`);
  }
});

test('nothing else is read from another cluster', async () => {
  for (const change of [{ result: clusters.testnet.genesisHash }, failing]) {
    const { passed, lines, calls } = await run({ getGenesisHash: change });
    expect([passed, lines, calls.length]).toEqual([false, ['getGenesisHash: no'], 1]);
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
