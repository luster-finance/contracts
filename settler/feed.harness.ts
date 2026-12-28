import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import anchor from '@anchor-lang/core';
import { PublicKey } from '@solana/web3.js';
import { gachaProgram, poolAddress } from '../client/gacha.mjs';
import idl from '../client/idl/gacha.json' with { type: 'json' };
import { recordedPurchase } from './fake-chain.ts';
import { WATCHED_GAP_MS } from './guard.ts';
import { mockFeed, pool, startHarness, until } from './harness.ts';

const harness = await startHarness();
const { chain, call, calls, poolReads } = harness;
const key = 'made-up-key-1234567890';
const feed = mockFeed(harness);
const subscriptions = ['accountSubscribe', 'slotSubscribe', 'logsSubscribe'];
const openings = () => harness.events().filter((message) => message.includes('feed-open')).length;

/** The logs of a purchase. The account does not mention it, as if that message were lost. */
function purchaseLogs() {
  const { BN, BorshCoder } = anchor;
  const { types } = new BorshCoder(idl as unknown as anchor.Idl);
  const { discriminator } = idl.events.find(({ name }) => name === 'DrawRequested')!;
  const event = types.encode('DrawRequested', {
    pool: poolAddress,
    receipt: new PublicKey(recordedPurchase.ticket),
    buyer: new PublicKey(recordedPurchase.buyer),
    request_id: Array(16).fill(0),
    seed: Array(32).fill(0),
    randomness: PublicKey.default,
    version: new BN(1),
    payment_mint: PublicKey.default,
    amount: new BN(1),
    ticket_price: new BN(1),
    deadline_slot: new BN(recordedPurchase.deadline),
  });
  const data = Buffer.concat([Buffer.from(discriminator), event]).toString('base64');
  const program = gachaProgram.toBase58();
  return [`Program ${program} invoke [1]`, `Program data: ${data}`, `Program ${program} success`];
}

before(async () => {
  await harness.deploy(
    { RPC_DAILY_REQUESTS: '13000' },
    { SOLANA_RPC_URLS: `https://feed.quiknode.pro/${key}/` },
  );
  await harness.listen();
  assert.deepEqual(await call('status', pool), { state: 'open' });
});
after(async () => {
  feed.stop();
  await harness.close();
});

test('the feed connects with its key in a header and replaces the reads', async () => {
  assert.equal((await feed.reserve(1)).state, 'reserved');
  assert.ok(await until(() => openings() === 1, 10_000), 'the feed opens');
  assert.deepEqual(feed.upgrades, [{ url: 'https://feed.quiknode.pro/', token: key, subscriptions }]);
  assert.ok(!harness.logged().includes(key));
  // The reads of the first seconds show that the RPC and the feed agree.
  await sleep(15_000);
  calls.length = 0;
  await sleep(10_000);
  assert.deepEqual(calls, []);
});

test('the feed reconnects after a temporary disconnect', async () => {
  assert.equal((await feed.reserve(2)).state, 'reserved');
  const readsBeforeDisconnect = poolReads.length;
  feed.disconnect();
  assert.ok(await until(() => harness.logged().includes('feed-lost'), 5_000), 'the loss is logged');
  assert.ok(await until(() => poolReads.length > readsBeforeDisconnect, 10_000));
  assert.ok(await until(() => openings() === 2, 45_000), 'the feed opens again');
  assert.deepEqual(feed.upgrades[1].subscriptions, subscriptions);
});

test('a purchase from the reconnected feed settles in time', { timeout: 75_000 }, async () => {
  const idleAfter = Date.now() + 15_000;
  assert.ok(
    await until(() => {
      const [previous, latest] = poolReads.slice(-2);
      return latest >= idleAfter && latest - previous >= WATCHED_GAP_MS - 1_000;
    }, 50_000),
    'an idle read completes after a full polling interval',
  );
  const idleRead = poolReads.at(-1)!;
  const reads = poolReads.length;
  chain.purchase();
  assert.ok(await until(() => chain.slot() >= recordedPurchase.accepted + 2, 5_000));
  assert.equal(poolReads.length, reads, 'the pool is still idle before the purchase notification');
  feed.logs(purchaseLogs());
  const notificationWindow = idleRead + WATCHED_GAP_MS / 2 - Date.now();
  assert.ok(
    await until(() => poolReads.length > reads && chain.state()?.state === 'Won', notificationWindow),
    'the purchase notification settles the purchase before the next idle read',
  );
  feed.account(1, 1);
  const slots = chain.state()!.settledAt - recordedPurchase.accepted;
  console.log(`slots from the purchase to its settlement: ${slots}`);
  assert.ok(slots < 49, `settled after ${slots} slots`);
});

test('a repeated purchase notification leaves the completed settlement unchanged', async () => {
  const record = () => harness.file('ecvrf-checks', recordedPurchase.ticket);
  assert.ok(await until(async () => chain.payments.length === 1 && (await record()) !== null, 25_000));
  const original = await record();
  const sent = chain.sent.map(({ purpose }) => purpose);
  assert.deepEqual(sent, ['settle', 'claim']);
  assert.equal((await feed.reserve(3)).state, 'reserved');
  assert.ok(await until(() => Date.now() - (poolReads.at(-1) ?? 0) < 1_000, 40_000));
  const first = poolReads.length;
  feed.logs(purchaseLogs());
  // The idle feed polls every 30 seconds. A second reply in this window proves the first pass finished.
  assert.ok(await until(() => poolReads.length >= first + 2, 10_000), 'the replay was checked');
  assert.deepEqual(
    chain.sent.map(({ purpose }) => purpose),
    sent,
  );
  assert.equal(chain.payments.length, 1);
  assert.deepEqual(await record(), original);
});
