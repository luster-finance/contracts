// A buyer whose empty account cannot receive the principal: the refund waits, also after RESUME_STOP.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { recordedPurchase } from './fake-chain.ts';
import { pool, reservation, startHarness, until } from './harness.ts';

const { ticket, buyer, amount, accepted, deadline } = recordedPurchase;
const harness = await startHarness();
const { chain, call, calls } = harness;
let empty = true;
let refused = 0;

before(async () => {
  await harness.listen();
  await harness.deploy({ REFUND_DRILL: `1:${buyer}` });
  harness.intercept((_request, { id, method }) => {
    if (method !== 'sendTransaction' || !empty || chain.state()?.state !== 'Refunded') return;
    refused++;
    // Index 1 is the buyer, the only writable account besides the fee payer and the ticket.
    const message =
      'Transaction simulation failed: Transaction results in an account (1) with insufficient funds for rent';
    const data = { err: { InsufficientFundsForRent: { account_index: 1 } }, logs: [] };
    return Response.json({ jsonrpc: '2.0', id, error: { code: -32_002, message, data } });
  });
});
after(() => harness.close());

const query = async (sql: string) => (await harness.storage()).exec(sql);
const saved = async () => (await query('SELECT claim_state, finished, halted FROM jobs'))[0];
const waiting = { claim_state: 'deferred_zero_balance', finished: 0, halted: 0 };
const stops = () => query('SELECT number, reason, resumed_at FROM stops');

test('a refund that the empty account of its buyer refuses waits without a failure', async () => {
  assert.equal((await call('reserve', reservation(1))).state, 'reserved');
  chain.purchase();
  await until(() => chain.slot() >= accepted + 8, 10_000);
  chain.moveTo(deadline - 2);
  assert.ok(await until(async () => (await saved())?.claim_state === waiting.claim_state, 25_000));
  assert.deepEqual(await saved(), waiting);
  assert.equal(refused, 1);
  assert.deepEqual(chain.payments, []);
  const status = await call('status', pool);
  assert.deepEqual([status.state, status.reason], ['stopped', 'refunded']);
  assert.deepEqual(
    (await stops()).map(({ reason }) => reason),
    ['refunded'],
  );
  assert.ok(harness.events().some((line) => line.includes('"code":"refund-claim-deferred"')));
  assert.ok(!harness.events().some((line) => line.includes('"code":"halted"')));
});

test('RESUME_STOP opens the pool, and the refund still waits without another stop', async () => {
  const [{ number }] = await stops();
  await harness.deploy({ RESUME_STOP: String(number) });
  await harness.kick();
  assert.deepEqual(await call('status', pool), { state: 'open' });
  assert.equal((await call('reserve', reservation(2))).state, 'reserved');
  // Two passes or more.
  const reads = calls.length;
  assert.ok(await until(() => calls.length >= reads + 2, 10_000));
  await new Promise((resolve) => setTimeout(resolve, 4_000));
  assert.deepEqual(await call('status', pool), { state: 'open' });
  assert.deepEqual(await saved(), waiting);
  assert.equal((await stops()).length, 1);
});

test('the next try waits again while the account is empty, and pays the buyer once it is not', async () => {
  // As if 90 minutes had passed.
  const retry = async () => {
    await query("UPDATE jobs SET claim_at = 0, job = json_set(job, '$.retryAt', 0) WHERE finished = 0");
    await harness.kick();
  };
  await retry();
  assert.ok(await until(() => refused === 2, 10_000));
  // The refusal is judged once the finalized ticket is as new as it.
  const judged = "json_extract(job, '$.attempt') IS NULL AND json_extract(job, '$.retryAt') > 0";
  assert.ok(await until(async () => (await query(`SELECT 1 FROM jobs WHERE ${judged}`)).length > 0, 15_000));
  assert.deepEqual(await saved(), waiting);
  empty = false;
  await retry();
  assert.ok(await until(async () => (await saved())?.claim_state === 'done', 25_000));
  assert.deepEqual(
    chain.payments.map(({ recipient, amount }) => ({ recipient, amount })),
    [{ recipient: buyer, amount }],
  );
  assert.equal((await stops()).length, 1);
  assert.deepEqual(await call('status', pool), { state: 'open' });
  assert.ok(await until(async () => (await harness.file('ecvrf-checks', ticket)) !== null, 15_000));
});
