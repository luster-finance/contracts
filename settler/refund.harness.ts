// A refund drill from its reservation to the claimed refund, the stop and the public record.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { recordedPurchase } from './fake-chain.ts';
import { REQUESTS_PER_PURCHASE } from './guard.ts';
import { mockFeed, pool, startHarness, until } from './harness.ts';

const { ticket, buyer, accepted, deadline } = recordedPurchase;
const harness = await startHarness();
const { chain, call, calls, poolReads } = harness;
const feed = mockFeed(harness);
before(async () => {
  await harness.deploy({ REFUND_DRILL: `1:${buyer}` });
  await harness.listen();
});
after(async () => {
  feed.stop();
  await harness.close();
});

test('the drill refunds and claims in two transactions without a settlement', async () => {
  assert.equal((await feed.reserve(1)).state, 'reserved');
  assert.ok(await until(() => harness.logged().includes('feed-open'), 10_000), 'the feed opens');
  calls.length = 0;
  chain.purchase();
  assert.ok(await until(() => chain.slot() >= accepted + 2, 5_000));
  feed.account(1, 0);
  assert.ok(await until(() => harness.logged().includes('refund-drill'), 15_000), 'the drill starts');
  assert.deepEqual(chain.sent, []);
  // The first eight seconds are real. The rest of the deadline is skipped and accounted for below.
  await until(() => chain.slot() >= accepted + 32, 10_000);
  chain.moveTo(deadline - 2);
  assert.ok(
    await until(() => {
      const state = chain.state();
      return state?.state === 'Refunded' && chain.slot() >= state.slot + 2;
    }, 15_000),
    'the refund is finalized',
  );
  assert.ok(await until(() => chain.state()?.claimed === true, 25_000), 'the principal is claimed');
  assert.deepEqual(
    chain.sent.map(({ purpose }) => purpose),
    ['refund', 'claim'],
  );
});

test('the refund notification restores idle pool polling', async () => {
  const window = 10_000;
  const beforeNotification = poolReads.length;
  assert.ok(
    await until(() => poolReads.length >= beforeNotification + 2, window),
    'polling still follows the purchase',
  );
  const atDelivery = poolReads.length;
  feed.account(0, 0);
  await sleep(window);
  assert.equal(poolReads.length, atDelivery, 'the refund notification ends the fast polling');
  assert.ok(!harness.logged().includes('feed-lost'), 'the feed remains connected');
});

test('the refund stops the pool and its record names the drill', async () => {
  assert.ok(await until(async () => (await harness.file('ecvrf-checks', ticket)) !== null, 15_000));
  const record = await harness.file('ecvrf-checks', ticket);
  const { bound, ...outcome } = record!.outcome as Record<string, never>;
  assert.equal(record!.drill, 1);
  assert.equal(outcome.status, 'refunded');
  assert.equal(outcome.signature, chain.sent[0].signature);
  assert.equal((bound as { receipt: string }).receipt, ticket);
  const status = await call('status', pool);
  assert.deepEqual([status.state, status.reason], ['stopped', 'refunded']);
  assert.ok(await until(async () => (await harness.file('settler-state', pool)) !== null, 5_000));
  const state = await harness.file('settler-state', pool);
  assert.equal((state!.stops as { ticket: string }[])[0].ticket, ticket);
});

test('the requests of a refund fit into the reserve of one purchase', () => {
  const used = calls.filter(({ host }) => host === 'settle.example').length;
  // Skipped: 62 slots of waiting, or five passes. Each reads the pool and at most five values.
  const total = used + 5 * 6;
  console.log(`requests of one refund: ${used} counted, ${total} with the skipped passes`);
  assert.ok(total <= REQUESTS_PER_PURCHASE, `${total} requests`);
});
