// Runs the bundled worker in workerd. Use `scripts/wrangler-local.sh node --test settler/worker.harness.ts`.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import anchor from '@anchor-lang/core';
import { publicKeyFromSeed } from '@collectorcrypt/ecvrf';
import { Keypair, PublicKey } from '@solana/web3.js';
import bs58 from 'bs58';
import { createTestHarness, type TestHarnessOptions } from 'wrangler';
import idl from '../client/idl/gacha.json' with { type: 'json' };
import { recordPublisher } from './checks.ts';
import { verifyProverCheck } from './prover-check.ts';

const program = new PublicKey(idl.address);
const pool = PublicKey.findProgramAddressSync([Buffer.from('pool')], program)[0].toBase58();
const genesisHash = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const key = 'f4k3-0000-aaaa-key';
const rpcUrl = `https://settle.example/?api-key=${key}`;
const checkUrl = `https://check.example/?api-key=${key}`;
const feePayer = Keypair.fromSeed(Buffer.alloc(32, 9));
const proverSeed = Buffer.alloc(32, 79);
const publicKey = Buffer.from(publicKeyFromSeed(proverSeed)).toString('hex');
const secrets = {
  SETTLER_FEE_PAYER_KEY: bs58.encode(feePayer.secretKey),
  ECVRF_PROVER_SEED: proverSeed.toString('hex'),
  SOLANA_RPC_URLS: rpcUrl,
};
const vars = {
  ECVRF_DEPLOYMENT_ID: 'a1'.repeat(32),
  ECVRF_PUBLIC_KEY: publicKey,
  SETTLER_FEE_PAYER_ADDRESS: feePayer.publicKey.toBase58(),
  CHECK_RPC_URLS: checkUrl,
  RPC_NAMES: 'settle check',
  PRIORITY_FEE_MAX_LAMPORTS: '0',
  PRIORITY_FEE_DAILY_LAMPORTS: '0',
};

type Mode = 'ok' | 'limited' | 'timeout' | 'throw';
let mode: Mode = 'ok';
let poolAccount = '';
const calls: string[] = [];
const realFetch = globalThis.fetch;

/** The worker's outbound requests arrive here. */
const rpc = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const request = new Request(input, init);
  if (!new URL(request.url).hostname.endsWith('.example')) return realFetch(input, init);
  assert.ok(request.url.includes(key), 'the worker sends the key to its RPC');
  const { id, method, params } = (await request.json()) as { id: string; method: string; params: unknown[] };
  calls.push(method);
  if (mode === 'limited') return new Response(`limited ${request.url}`, { status: 429 });
  if (mode === 'throw') throw new Error(`failed to fetch ${request.url}`);
  if (mode === 'timeout') await sleep(3_500);
  const context = { slot: 5_000 };
  const results: Record<string, unknown> = {
    getGenesisHash: genesisHash,
    getSlot: 5_000,
    getBalance: { context, value: 10_000_000 },
    getProgramAccounts: [],
    getAccountInfo: {
      context,
      value:
        params?.[0] === pool
          ? {
              data: [poolAccount, 'base64'],
              owner: idl.address,
              executable: false,
              lamports: 1,
              rentEpoch: 0,
              space: 0,
            }
          : null,
    },
  };
  assert.ok(method in results, `unexpected ${method}`);
  return Response.json({ jsonrpc: '2.0', id, result: results[method] });
}) as typeof fetch;

const options = (changes: Record<string, string> = {}, stored = secrets): TestHarnessOptions => ({
  root: import.meta.dirname,
  workers: [
    {
      config: {
        name: 'web',
        main: 'harness-web.ts',
        compatibility_date: '2026-12-07',
        services: [{ binding: 'SETTLER', service: 'luster-settler', entrypoint: 'SettlerEntrypoint' }],
      },
    },
    { configPath: 'wrangler.jsonc', vars: { ...vars, ...changes }, secrets: stored },
  ],
});
const server = createTestHarness(options());
const settler = () => server.getWorker('luster-settler');
const instance = { name: pool };

async function call(method: 'status' | 'reserve', argument: unknown) {
  const response = await server.fetch('/', { method: 'POST', body: JSON.stringify([method, argument]) });
  return (await response.json()) as { state: string; reason?: string; expiresAt?: number };
}
const reservation = (n: number) => ({
  pool,
  requestId: n.toString(16).padStart(32, '0'),
  expiresAt: Math.floor(Date.now() / 1_000) + 90,
});
const storage = () => settler().getDurableObjectStorage('PoolSettler', instance);
const logged = () => JSON.stringify(server.getLogs());
const events = () => server.getLogs().map(({ message }) => String(message));

async function until(condition: () => boolean | Promise<boolean>, ms: number) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await condition()) return true;
  return false;
}

before(async () => {
  const account = await new anchor.BorshCoder(idl as unknown as anchor.Idl).accounts.encode('Pool', {
    admin: PublicKey.default,
    seeded: 100,
    settled: 0,
    root: Array(32).fill(0),
    available: new anchor.BN(1),
    queue: [],
  });
  poolAccount = account.toString('base64');
  globalThis.fetch = rpc;
  await server.listen();
});
after(async () => {
  await server.close();
  globalThis.fetch = realFetch;
});

test('web reserves through the Service Binding and the alarm runs a pass three seconds later', async () => {
  assert.deepEqual(await call('status', pool), { state: 'open' });
  const first = reservation(1);
  assert.deepEqual(await call('reserve', first), { state: 'reserved', expiresAt: first.expiresAt });
  assert.deepEqual(await call('status', PublicKey.default.toBase58()), { state: 'unavailable' });
  calls.length = 0;
  assert.ok(await until(() => calls.includes('getAccountInfo'), 6_000), 'the alarm reads the queue head');
  assert.ok(
    await until(() => calls.includes('getProgramAccounts'), 2_000),
    'the first pass scans for refunds',
  );
});

test('reservations and stops outlive a restart that keeps the storage', async () => {
  const sql = await storage();
  await sql.exec("INSERT INTO stops VALUES (77, 'late', 70, 'ticket', 80, NULL)");
  await settler().evictDurableObject('PoolSettler', instance);
  assert.deepEqual(await call('status', pool), { state: 'stopped', since: 70, reason: 'late' });
  assert.deepEqual(await call('reserve', reservation(2)), { state: 'stopped', since: 70, reason: 'late' });
  const rows = await (await storage()).exec('SELECT request_id FROM reservations');
  assert.equal(rows.length, 1);
  assert.ok(events().some((line) => line.includes('"code":"stopped"') && line.includes('"number":77')));
});

test('the conditional write of R2 keeps the first record', async () => {
  const { ECVRF_CHECKS } = (await settler().getEnv()) as unknown as {
    ECVRF_CHECKS: Parameters<typeof recordPublisher>[0];
  };
  const publish = recordPublisher(ECVRF_CHECKS);
  assert.equal(await publish('ecvrf-checks/a.json', '{"a":1}'), 'stored');
  assert.equal(await publish('ecvrf-checks/a.json', '{"a":1}'), 'same');
  assert.equal(await publish('ecvrf-checks/a.json', '{"a":2}'), 'different');
  assert.equal(await (await ECVRF_CHECKS.get('ecvrf-checks/a.json'))!.text(), '{"a":1}');
});

test('no log line contains the RPC key, whatever the RPC does', async () => {
  await (await storage()).exec('DELETE FROM stops');
  for (const next of ['ok', 'limited', 'timeout', 'throw'] as const) {
    mode = next;
    await settler().evictDurableObject('PoolSettler', instance);
    const { state } = await call('status', pool);
    assert.equal(state, next === 'ok' ? 'open' : 'unavailable', next);
    await call('reserve', reservation(3));
    await settler().scheduled({ cron: '*/10 * * * *', scheduledTime: new Date() });
    const before = calls.length;
    assert.ok(await until(() => calls.length > before, 9_000), `${next}: the alarm still runs`);
    assert.ok(!logged().includes(key), `${next}: the key is not logged`);
    assert.ok(!logged().includes('.example'), `${next}: no URL is logged`);
  }
  mode = 'ok';
  assert.ok(events().some((line) => line.includes('rateLimit')));
  assert.ok(events().some((line) => line.includes('transport')));
  for (const secret of Object.values(secrets)) assert.ok(!logged().includes(secret));
});

test('the prover check runs once per number, before any public key or pool is configured', async () => {
  const blank = { ECVRF_PUBLIC_KEY: '', ECVRF_DEPLOYMENT_ID: '', PROVER_CHECK: '12' };
  await server.update(options(blank, { ...secrets, SOLANA_RPC_URLS: '' }));
  server.clearLogs();
  const kick = () => settler().scheduled({ cron: '*/10 * * * *', scheduledTime: new Date() });
  await kick();
  await kick();
  const checks = events().filter((line) => line.includes('prover-check'));
  assert.equal(checks.length, 1);
  const { number, publicKey: shown, proof } = JSON.parse(checks[0]) as Record<string, string>;
  assert.equal(shown, publicKey);
  assert.ok(verifyProverCheck(shown, number, proof));
  assert.ok(events().some((line) => line.includes('"invalid-setting"')));
  assert.equal((await call('status', pool)).state, 'unavailable');
  assert.ok(!logged().includes(secrets.ECVRF_PROVER_SEED));
});
