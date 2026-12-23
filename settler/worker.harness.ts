// Alarm, restart, R2 and the prover check. Run every harness with `bun run test:settler`.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { recordPublisher } from './checks.ts';
import { recordedPurchase, recordedSeed } from './fake-chain.ts';
import { pool, reservation, startHarness, until } from './harness.ts';
import { verifyProverCheck } from './prover-check.ts';

const harness = await startHarness();
const { call, calls } = harness;
const called = (method: string) => calls.some((sent) => sent.method === method);
before(() => harness.listen());
after(() => harness.close());

test('web reserves through the Service Binding and the alarm runs a pass three seconds later', async () => {
  assert.deepEqual(await call('status', pool), { state: 'open' });
  const first = reservation(1);
  assert.deepEqual(await call('reserve', first), { state: 'reserved', expiresAt: first.expiresAt });
  assert.deepEqual(await call('status', PublicKey.default.toBase58()), { state: 'unavailable' });
  calls.length = 0;
  assert.ok(await until(() => called('getAccountInfo'), 6_000), 'the alarm reads the queue head');
  assert.ok(await until(() => called('getProgramAccounts'), 2_000), 'the first pass scans for refunds');
});

test('reservations, stops and request counts outlive a restart that keeps the storage', async () => {
  const sql = await harness.storage();
  await sql.exec("INSERT INTO stops VALUES (77, 'late', 70, 'ticket', 80, NULL)");
  const requests = "SELECT value FROM numbers WHERE name GLOB 'requests:settle:*'";
  const [{ value: before }] = (await sql.exec(requests)) as { value: number }[];
  assert.ok(before > 0);
  await harness.evict();
  assert.deepEqual(await call('status', pool), { state: 'stopped', since: 70, reason: 'late' });
  assert.deepEqual(await call('reserve', reservation(2)), { state: 'stopped', since: 70, reason: 'late' });
  const restarted = await harness.storage();
  assert.equal((await restarted.exec('SELECT request_id FROM reservations')).length, 1);
  assert.ok(((await restarted.exec(requests)) as { value: number }[])[0].value >= before);
  const lines = harness.events();
  assert.ok(lines.some((line) => line.includes('"code":"stopped"') && line.includes('"number":77')));
});

test('the conditional write of R2 keeps the first record', async () => {
  const bucket = await harness.bucket();
  const publish = recordPublisher(bucket);
  assert.equal(await publish('ecvrf-checks/a.json', '{"a":1}'), 'stored');
  assert.equal(await publish('ecvrf-checks/a.json', '{"a":1}'), 'same');
  assert.equal(await publish('ecvrf-checks/a.json', '{"a":2}'), 'different');
  assert.equal(await (await bucket.get('ecvrf-checks/a.json'))!.text(), '{"a":1}');
});

test('the prover check runs once per number, before any public key, pool or RPC is configured', async () => {
  const blank = { ECVRF_PUBLIC_KEY: '', ECVRF_DEPLOYMENT_ID: '', PROVER_CHECK: '12' };
  await harness.deploy(blank, { SOLANA_RPC_URLS: '' });
  harness.server.clearLogs();
  await harness.kick();
  await harness.kick();
  const checks = harness.events().filter((line) => line.includes('prover-check'));
  assert.equal(checks.length, 1);
  const { number, publicKey, proof } = JSON.parse(checks[0]) as Record<string, string>;
  assert.equal(publicKey, recordedPurchase.publicKey);
  assert.ok(verifyProverCheck(publicKey, number, proof));
  assert.ok(harness.events().some((line) => line.includes('"invalid-setting"')));
  assert.equal((await call('status', pool)).state, 'unavailable');
  assert.ok(!harness.logged().includes(recordedSeed));
});
