// The proof of a purchase in a real bucket, and the return of its deposit, by the bundled worker.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { proofKey } from '../scripts/ecvrf-proofs.ts';
import { recordedPurchase } from './fake-chain.ts';
import { REQUESTS_PER_RETURN, REQUESTS_PER_SETTLEMENT } from './guard.ts';
import { genesisHash, proofUrl, reservation, startHarness, until } from './harness.ts';

const { ticket, accepted, deadline, treasury, amount } = recordedPurchase;
const harness = await startHarness({ PROOF_PUBLIC_URL: proofUrl, CLOSE_TICKETS: 'all' });
const { chain, call, calls } = harness;
before(() => harness.listen());
after(() => harness.close());

const sql = async (query: string) => (await harness.storage()).exec(query);
const purposes = () => chain.sent.map(({ purpose }) => purpose);
async function used(lane: 'winnerRequests' | 'returnRequests') {
  const [row] = await sql(`SELECT SUM(value) AS used FROM numbers WHERE name GLOB '${lane}:*'`);
  return Number(row.used);
}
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

test('the return used its own requests, and the settlement stays within its share', async () => {
  const [returns, winners] = [await used('returnRequests'), await used('winnerRequests')];
  const all = calls.filter(({ host }) => host === 'settle.example').length;
  console.log(`requests of one return: ${returns - 1}, and 1 for the scan. Winners: ${winners}`);
  // The new process checks the cluster once more.
  assert.ok(returns - 1 <= REQUESTS_PER_RETURN + 1, `${returns} requests`);
  assert.ok(all - returns - winners <= REQUESTS_PER_SETTLEMENT, `${all - returns - winners} requests`);
});
