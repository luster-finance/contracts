// One purchase from its reservation to the public record, through the SDK's `readEcvrfDraw`.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { recordedPurchase } from './fake-chain.ts';
import { REQUESTS_PER_SETTLEMENT } from './guard.ts';
import { pool, reservation, startHarness, until } from './harness.ts';

const { ticket, accepted, slotHash } = recordedPurchase;
const harness = await startHarness();
const { chain, call, calls } = harness;
before(() => harness.listen());
after(() => harness.close());

test('a purchase is settled by one transaction, although its first send is lost', async () => {
  assert.equal((await call('reserve', reservation(1))).state, 'reserved');
  chain.drop(1);
  chain.purchase();
  assert.ok(await until(() => chain.state()?.state === 'Won', 20_000), 'the purchase settles');
  assert.deepEqual(
    chain.sent.map(({ purpose }) => purpose),
    ['settle', 'settle'],
  );
  assert.equal(new Set(chain.sent.map(({ signature }) => signature)).size, 1);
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

test('the requests of a settlement fit into its share of the reserve', () => {
  const used = calls.filter(({ host }) => host === 'settle.example').length;
  console.log(`requests of one settlement: ${used}`);
  assert.ok(used <= REQUESTS_PER_SETTLEMENT, `${used} requests`);
});
