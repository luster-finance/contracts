// One purchase from its reservation to the public record, through the SDK's `readEcvrfDraw`.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { recordedPurchase } from './fake-chain.ts';
import { REQUESTS_PER_SETTLEMENT } from './guard.ts';
import { pool, reservation, startHarness, until } from './harness.ts';

const { ticket, accepted, slotHash, treasury, amount } = recordedPurchase;
// Keep the time-dependent RPC gate open at any UTC hour. The day model checks the real 10,000 limit.
const harness = await startHarness({ RPC_DAILY_REQUESTS: '13000' });
const { chain, call, calls } = harness;
let purchasedAt = 0;
let recoveryRequests = 0;
before(() => harness.listen());
after(() => harness.close());

test('a purchase is settled by one transaction, although its first send is lost', async () => {
  assert.equal((await call('reserve', reservation(1))).state, 'reserved');
  assert.ok(
    await until(async () => {
      const [scan] = await (
        await harness.storage()
      ).exec("SELECT value FROM numbers WHERE name = 'winnerScannedAt'");
      return !!scan;
    }, 15_000),
    'the startup scan completes before the measured purchase',
  );
  recoveryRequests = await winnerRequests();
  chain.drop(1);
  purchasedAt = Date.now();
  chain.purchase();
  assert.ok(await until(() => chain.state()?.state === 'Won', 20_000), 'the purchase settles');
  assert.deepEqual(
    chain.sent.filter(({ purpose }) => purpose === 'settle').map(({ purpose }) => purpose),
    ['settle', 'settle'],
  );
  assert.equal(
    new Set(chain.sent.filter(({ purpose }) => purpose === 'settle').map(({ signature }) => signature)).size,
    1,
  );
});

test('the finalized settlement is confirmed and recorded with both RPCs', async () => {
  assert.ok(await until(async () => (await harness.file('ecvrf-checks', ticket)) !== null, 15_000));
  const record = await harness.file('ecvrf-checks', ticket);
  const settledAt = chain.state()!.settledAt;
  assert.deepEqual(record!.outcome, {
    status: 'settled',
    signature: chain.sent[0].signature,
    slot: settledAt,
    slotHash,
    comparison: 'match',
  });
  assert.equal((record!.admission as { acceptedSlot: number }).acceptedSlot, accepted);
  assert.deepEqual(
    (record!.slotHashes as { source: string; slotHash: string }[]).map((read) => [
      read.source,
      read.slotHash,
    ]),
    [
      ['settle', slotHash],
      ['check', slotHash],
    ],
  );
  assert.deepEqual([record!.drill, record!.programHistory], [null, []]);
  assert.ok(settledAt - accepted < 49, `settled after ${settledAt - accepted} slots`);
  assert.deepEqual(await call('status', pool), { state: 'open' });
  const rows = await (await harness.storage()).exec('SELECT finished, judged, published FROM jobs');
  assert.deepEqual(rows, [{ finished: 1, judged: 1, published: 1 }]);
});

test('every request was counted for its RPC', async () => {
  const count = (host: string) => calls.filter((sent) => sent.host === `${host}.example`).length;
  const sql = await harness.storage();
  const counted = async (source: string) => {
    const [row] = await sql.exec(`SELECT value FROM numbers WHERE name GLOB 'requests:${source}:*'`);
    return (row as { value: number }).value;
  };
  // A pass can start between the two readings.
  assert.ok(await until(async () => (await counted('settle')) === count('settle'), 5_000));
  assert.equal(await counted('check'), count('check'));
  assert.equal(count('check'), 1);
});

const winnerRequests = async () => {
  const rows = await (
    await harness.storage()
  ).exec("SELECT SUM(value) AS used FROM numbers WHERE name GLOB 'winnerRequests:*'");
  return Number(rows[0].used);
};

test('the requests of a settlement fit into its share of the reserve', async () => {
  const winners = await winnerRequests();
  const used = calls.filter(({ host }) => host === 'settle.example').length - winners;
  console.log(`requests of one settlement: ${used}`);
  assert.ok(used <= REQUESTS_PER_SETTLEMENT, `${used} requests`);
});

test('the recorded treasury gets the finalized winner payment once', async () => {
  const sql = await harness.storage();
  assert.ok(
    await until(async () => {
      const [row] = await sql.exec('SELECT claim_state FROM jobs');
      return row?.claim_state === 'done';
    }, 30_000),
    'the worker observes the finalized claim',
  );
  // The model has 250 ms per slot. The worker reads the payment 15 seconds after it was sent.
  const paidAfter = ((chain.payments[0].slot - accepted) * 250) / 1_000;
  const seenAfter = (Date.now() - purchasedAt) / 1_000;
  assert.ok(paidAfter <= 60, `paid after ${paidAfter} seconds`);
  assert.deepEqual(chain.payments, [{ recipient: treasury, amount, slot: chain.state()!.slot }]);
  assert.equal(chain.sent.filter(({ purpose }) => purpose === 'claim').length, 1);
  const requests = (await winnerRequests()) - recoveryRequests;
  console.log(
    `winner claim: paid ${paidAfter} s after the purchase, seen after ${seenAfter} s, ${requests} requests, ${recoveryRequests} for the scan`,
  );
  assert.deepEqual(
    [requests, recoveryRequests],
    [5, 1],
    'a genesis hash, a blockhash, a balance, a send and a ticket',
  );
  await harness.evict();
  await harness.kick();
  assert.equal(chain.sent.filter(({ purpose }) => purpose === 'claim').length, 1);
});
