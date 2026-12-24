// Purchases resume for everyone while CLOSE_TICKETS is `allowlist`, and `all` follows later. See docs/SETTLER.md.
import { afterEach, expect, test } from 'bun:test';
import { recordedPurchase } from './fake-chain';
import { openPool } from './pool-host';

const { buyer, amount } = recordedPurchase;
const MINUTE = 60_000;
/** The winners' claims have requests left only late in the UTC day. */
const MORNING = Date.UTC(2026, 11, 24, 1);
const EVENING = Date.UTC(2026, 11, 24, 20);
/** The list names another purchase than the one of each test. */
const allowlist = { CLOSE_TICKETS: 'allowlist', CLOSE_TICKET_PURCHASES: '1'.repeat(64) };
const all = { CLOSE_TICKETS: 'all', CLOSE_TICKET_PURCHASES: '' };
let world: Awaited<ReturnType<typeof openPool>>;
afterEach(() => world.close());

async function buy() {
  expect(await world.reserve()).toBe('reserved');
  await world.run(4_000);
  world.chain.purchase();
}
const closed = () => world.row()?.closed === 1;
const sent = () => world.chain.sent.map(({ purpose }) => purpose);

test('a win under allowlist is claimed and public, and all closes it later', async () => {
  world = await openPool(allowlist, EVENING);
  await buy();
  await world.run(120 * MINUTE);
  expect(sent()).toEqual(['settle', 'claim']);
  expect(world.published.size).toBe(1);
  expect(closed()).toBe(false);
  expect(await world.status()).toEqual({ state: 'open' });
  await world.restart(all);
  expect(await world.run(10 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual(['settle', 'claim', 'close']);
});

test('a win that still waits for its claim does not hold back all, which claims and closes it at once', async () => {
  world = await openPool(allowlist, MORNING);
  await buy();
  await world.run(120 * MINUTE);
  expect(sent()).toEqual(['settle']);
  expect(world.published.size).toBe(1);
  expect(world.row()).toMatchObject({ claim_state: 'pending', closed: 0 });
  await world.restart(all);
  expect(await world.run(20 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual(['settle', 'claim+close']);
});

test('a refund under allowlist is paid, and all closes it later', async () => {
  const drill = { REFUND_DRILL: `1:${buyer}` };
  world = await openPool({ ...drill, ...allowlist }, EVENING);
  await buy();
  await world.run(120 * MINUTE);
  expect(sent()).toEqual(['refund', 'claim']);
  expect(world.chain.payments).toMatchObject([{ recipient: buyer, amount }]);
  expect(closed()).toBe(false);
  await world.restart({ ...drill, ...all });
  expect(await world.run(10 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual(['refund', 'claim', 'close']);
});

test.each([
  { time: 'morning', at: MORNING, before: ['settle'], after: ['settle', 'claim+close'] },
  { time: 'evening', at: EVENING, before: ['settle', 'claim'], after: ['settle', 'claim', 'close'] },
])(
  'under allowlist an old draw gets its proof from the requests for returns, in the $time',
  async ({ at, before, after }) => {
    world = await openPool({ PROOF_PUBLIC_URL: '' }, at);
    await buy();
    await world.run(5 * MINUTE);
    // As after the update from a version that kept no proofs.
    world.host.sql.exec('DELETE FROM returns');
    await world.restart(allowlist);
    const counted = { winner: world.count('winner'), return: world.count('return') };
    await world.run(10 * MINUTE);
    expect(world.published.size).toBe(1);
    expect(world.byMethod('return', counted.return)).toMatchObject({ getSlot: 1, getTransaction: 2 });
    expect(world.count('winner')).toBe(counted.winner);
    expect(closed()).toBe(false);
    expect(sent()).toEqual([...before]);
    await world.restart(all);
    expect(await world.run(20 * MINUTE, closed)).toBe(true);
    expect(sent()).toEqual([...after]);
  },
);
