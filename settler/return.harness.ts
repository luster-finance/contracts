// The proof of a purchase in a real bucket, and the return of its deposit, by the bundled worker.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { proofKey } from '../scripts/ecvrf-proofs.ts';
import { recordedPurchase } from './fake-chain.ts';
import { REQUESTS_PER_RETURN, REQUESTS_PER_SETTLEMENT } from './guard.ts';
import { genesisHash, pool, proofUrl, reservation, startHarness, until } from './harness.ts';

const { ticket, accepted, deadline, treasury, amount } = recordedPurchase;
const harness = await startHarness({ PROOF_PUBLIC_URL: proofUrl, CLOSE_TICKETS: 'all' });
const { chain, call, calls } = harness;
const sql = async (query: string) => (await harness.storage()).exec(query);
before(async () => {
  await harness.listen();
  assert.deepEqual(await call('status', pool), { state: 'open' });
  // From about 06:30 UTC the winners' claims have requests left, and a claim does not wait for a proof that
  // failed once. They are held back, so the return also claims at any hour. returns.test.ts has both hours.
  await sql(`INSERT INTO numbers VALUES ('winnerRetryAt', ${Date.now() + 3_600_000})
    ON CONFLICT (name) DO UPDATE SET value = excluded.value`);
});
after(() => harness.close());

const purposes = () => chain.sent.map(({ purpose }) => purpose);
async function used(lane: 'requests:settle' | 'winnerRequests' | 'returnRequests') {
  const [row] = await sql(`SELECT SUM(value) AS used FROM numbers WHERE name GLOB '${lane}:*'`);
  return Number(row.used);
}
/** Requests of the settling RPC so far, by method. */
function methods() {
  const counts: Record<string, number> = {};
  for (const { host, method } of calls)
    if (host === 'settle.example') counts[method] = (counts[method] ?? 0) + 1;
  return counts;
}
/** At the end of the settlement, when its record is public and its proof is saved. */
const settled = { at: 0, requests: 0, methods: {} as Record<string, number> };
const saved = async () => (await sql('SELECT proof_state, purchase, closed FROM returns'))[0];

test('a purchase is settled within 48 slots while returns are on', async () => {
  // Without the route, a site answers with its own page and status 200.
  harness.failWeb(() => new Response('<!DOCTYPE html>', { headers: { 'content-type': 'text/html' } }));
  assert.equal((await call('reserve', reservation(1))).state, 'reserved');
  chain.purchase();
  assert.ok(await until(() => chain.state()?.state === 'Won', 20_000), 'the purchase settles');
  const slots = chain.state()!.settledAt - accepted;
  assert.ok(slots <= 48, `settled after ${slots} slots`);
  // The grace slots would take 90 seconds. The slot in which the proof is read then allows the close.
  chain.moveTo(deadline + 257);
});

test('nothing is closed while the public address does not serve the proof', async () => {
  assert.ok(await until(async () => (await saved())?.proof_state === 'saved', 20_000), 'the proof is saved');
  const done = 'SELECT 1 FROM jobs WHERE finished = 1 AND judged = 1 AND published = 1';
  assert.ok(await until(async () => (await sql(done)).length === 1, 10_000), 'the settlement is recorded');
  const requests = (await used('requests:settle')) - (await used('winnerRequests'));
  Object.assign(settled, { at: Date.now(), requests, methods: methods() });
  assert.ok(await until(() => harness.logged().includes('proof-unavailable'), 10_000));
  assert.deepEqual(purposes(), ['settle']);
});

test('the published proof is served, and one transaction claims and closes the ticket', async () => {
  harness.failWeb(null);
  assert.ok(await until(() => purposes().includes('claim+close'), 40_000), 'the return is sent');
  // The process ends right after the send. The next one follows the same transaction.
  await harness.evict();
  await harness.kick();
  assert.ok(await until(async () => (await saved()).closed === 1, 40_000), 'the return is final');
  assert.deepEqual(purposes(), ['settle', 'claim+close']);
  assert.deepEqual(chain.payments, [{ recipient: treasury, amount, slot: chain.payments[0].slot }]);
  const { purchase } = await saved();
  const proof = await (await harness.proofs()).get(proofKey(genesisHash, ticket, String(purchase)));
  assert.equal(JSON.parse(await proof!.text()).admission.ticket, ticket);
});

test('the settlement, the return and the reads around it each stay within their own share', async () => {
  const [returns, winners] = [await used('returnRequests'), await used('winnerRequests')];
  const later = (await used('requests:settle')) - winners - settled.requests;
  const seconds = (Date.now() - settled.at) / 1_000;
  const now = methods();
  const since = (method: string) => (now[method] ?? 0) - (settled.methods[method] ?? 0);
  console.log(`requests of one settlement: ${settled.requests}`);
  console.log(`requests of one return: ${returns - 1}, and 1 for the scan. Winners: ${winners}`);
  const others = Object.keys(now).flatMap((method) => (since(method) ? [`${method} ${since(method)}`] : []));
  console.log(
    `later requests of the purchases: ${later} in ${seconds} s. All later ones: ${others.join(', ')}`,
  );
  assert.ok(settled.requests <= REQUESTS_PER_SETTLEMENT, `${settled.requests} requests`);
  assert.equal(winners, 0);
  // The new process checks the cluster once more.
  assert.ok(returns - 1 <= REQUESTS_PER_RETURN + 1, `${returns} requests`);
  // The reservation is still open, so the pool is read every three seconds, with returns or without.
  const watch = since('getAccountInfo');
  assert.ok(watch <= seconds / 3 + 1, `${watch} reads of the pool in ${seconds} s`);
  // The balance before and after the send, and the cluster after the restart.
  assert.ok(later - watch <= 2 + 1, `${later - watch} other requests of the purchases`);
});
