import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordedPurchase } from './fake-chain.ts';
import { reservation, startHarness, until } from './harness.ts';

test('regular reconciliation preserves a completed settlement and its payment', async (t) => {
  const harness = await startHarness({ RPC_DAILY_REQUESTS: '13000' });
  t.after(() => harness.close());
  await harness.listen();
  const { chain, call, poolReads } = harness;
  const record = () => harness.file('ecvrf-checks', recordedPurchase.ticket);
  assert.equal((await call('reserve', reservation(1))).state, 'reserved');
  chain.purchase();
  assert.ok(await until(async () => chain.state()?.claimed === true && (await record()) !== null, 30_000));
  const original = await record();
  const reads = poolReads.length;
  assert.ok(await until(() => poolReads.length >= reads + 2, 15_000), 'the regular passes continue');
  assert.deepEqual(
    chain.sent.map(({ purpose }) => purpose),
    ['settle', 'claim'],
  );
  assert.equal(chain.payments.length, 1);
  assert.deepEqual(await record(), original);
});
