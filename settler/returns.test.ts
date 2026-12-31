// Returns of storage deposits, through the worker's own Durable Object. See pool-host.ts.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { Keypair, Transaction } from '@solana/web3.js';
import { gachaProgram, poolAddress } from '../client/gacha.mjs';
import { HISTORY_REQUESTS } from '../scripts/ecvrf-proofs';
import { newJob } from '../scripts/ecvrf-settlement';
import { recordedPurchase, type Call } from './fake-chain';
import { REQUESTS_PER_RETURN, RETURN_REQUESTS_PER_DAY } from './guard';
import { openPool } from './pool-host';
import { createPoolStore } from './store';

const { buyer, treasury, amount, deadline } = recordedPurchase;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Late in the UTC day the winners' claims have requests left, so a win is claimed by itself. */
const EVENING = Date.UTC(2026, 11, 24, 20);
const all = { CLOSE_TICKETS: 'all' };
// Some tests compute several days. `world.run` itself ends an alarm that makes no progress.
setDefaultTimeout(60_000);
let world: Awaited<ReturnType<typeof openPool>>;
afterEach(() => world.close());

async function buy() {
  expect(await world.reserve()).toBe('reserved');
  await world.run(4_000);
  world.chain.purchase();
}
const closed = () => world.row()?.closed === 1;
const codes = () => world.logs.map(({ code }) => code);
const sent = () => world.chain.sent.map(({ purpose }) => purpose);

/** What the daily search for forgotten tickets costs. It does not depend on the number of returns. */
const scan = { getProgramAccounts: 1 };
/** Both accounts and the clock, the balance, the cluster, a blockhash, the send, and the accounts again. */
const oneReturn = {
  getMultipleAccounts: 2,
  getBalance: 1,
  getGenesisHash: 1,
  getLatestBlockhash: 1,
  sendTransaction: 1,
};

test('a win is claimed and closed by one transaction with six requests', async () => {
  world = await openPool(all);
  await buy();
  expect(await world.run(5 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual(['settle', 'claim+close']);
  expect(world.byMethod('return')).toEqual({ ...scan, ...oneReturn });
  expect(world.count('winner')).toBe(0);
  expect(world.chain.payments).toMatchObject([{ recipient: treasury, amount }]);
  expect(world.chain.state()).toMatchObject({ claimed: true, closed: true });
});

test('a win that was claimed before is only closed, with six requests', async () => {
  world = await openPool({}, EVENING);
  await buy();
  await world.run(5 * MINUTE);
  expect(world.row()).toMatchObject({ claim_state: 'done', closed: 0, proof_state: 'published' });
  expect(world.count('return')).toBe(0);
  await world.restart(all);
  expect(await world.run(5 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual(['settle', 'claim', 'close']);
  expect(world.byMethod('return')).toEqual({ ...scan, ...oneReturn });
});

test('a refund is closed after its payment, with six requests', async () => {
  world = await openPool({ ...all, REFUND_DRILL: `1:${buyer}` });
  await buy();
  expect(await world.run(5 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual(['refund', 'claim', 'close']);
  expect(world.byMethod('return')).toEqual({ ...scan, ...oneReturn });
  expect(world.chain.payments).toMatchObject([{ recipient: buyer, amount }]);
});

test('a ticket that somebody else closed ends with one request', async () => {
  world = await openPool(all);
  await buy();
  await world.run(20_000);
  world.chain.moveTo(deadline + 257);
  expect((await world.chain.byStranger(['claim', 'close'])).err).toBeNull();
  expect(await world.run(5 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual(['settle']);
  expect(world.byMethod('return')).toEqual({ ...scan, getMultipleAccounts: 1 });
});

test('the proof of an old draw stays within its request budget', async () => {
  world = await openPool({ PROOF_PUBLIC_URL: '' }, EVENING);
  await buy();
  await world.run(5 * MINUTE);
  // The version before this one saved no proofs.
  world.host.sql.exec('DELETE FROM returns');
  await world.restart(all);
  expect(await world.run(5 * MINUTE, closed)).toBe(true);
  expect(world.byMethod('return')).toEqual({
    ...scan,
    ...oneReturn,
    getSlot: 1,
    getSignaturesForAddress: 1,
    getTransaction: 2,
  });
});

test('a draw that somebody closed before its proof was made gets the proof from the history', async () => {
  world = await openPool({ PROOF_PUBLIC_URL: '' }, EVENING);
  await buy();
  await world.run(5 * MINUTE);
  world.host.sql.exec('DELETE FROM returns');
  expect((await world.chain.byStranger(['close'])).err).toBeNull();
  await world.run(20_000);
  await world.restart(all);
  expect(await world.run(15 * MINUTE, closed)).toBe(true);
  expect(world.published.size).toBe(1);
  expect(world.byMethod('return')).toEqual({
    ...scan,
    getMultipleAccounts: 1,
    getSlot: 1,
    getSignaturesForAddress: 1,
    getTransaction: 2,
  });
});

test('a lost send is repeated once, with eleven requests in total', async () => {
  world = await openPool(all);
  await buy();
  await world.run(20_000);
  world.chain.drop(1);
  expect(await world.run(10 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual(['settle', 'claim+close', 'claim+close']);
  expect(new Set(world.chain.sent.map(({ signature }) => signature)).size).toBe(2);
  expect(world.count('return')).toBe(1 + 11);
});

test('48 returns of a day fit into the requests for returns', () => {
  expect(48 * REQUESTS_PER_RETURN + 1).toBeLessThanOrEqual(RETURN_REQUESTS_PER_DAY);
});

const proof = () => [...world.published][0];
const html = () => new Response('<!DOCTYPE html>', { headers: { 'content-type': 'text/html' } });
const json = (body: string) => new Response(body, { headers: { 'content-type': 'application/json' } });

/** Nothing is closed while `broken`, the operator hears about it once, and the repair ends it. */
async function waitsForProof(broken: () => void, repaired: () => void) {
  world = await openPool(all, EVENING);
  broken();
  await buy();
  await world.run(9 * MINUTE);
  expect(codes()).toContain('proof-unavailable');
  expect(codes()).not.toContain('proofs-overdue');
  // The first failure is saved, so a restart does not start the ten minutes again.
  await world.restart();
  await world.run(5 * MINUTE);
  expect(codes().filter((code) => code === 'proofs-overdue')).toHaveLength(1);
  await world.run(60 * MINUTE);
  expect(codes().filter((code) => code === 'proofs-overdue')).toHaveLength(1);
  // The proceeds do not wait for the proof.
  expect(sent()).toEqual(['settle', 'claim']);
  expect(world.row()).toMatchObject({ proof_state: 'saved', claim_state: 'done', closed: 0 });
  repaired();
  expect(await world.run(10 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual(['settle', 'claim', 'close']);
}

test('a proof that could not be published leaves the claim to the winners at once, not after ten minutes', async () => {
  world = await openPool(all, EVENING);
  world.faults.put = () => 'fail';
  await buy();
  expect(await world.run(5 * MINUTE, () => sent().includes('claim'))).toBe(true);
  expect(sent()).toEqual(['settle', 'claim']);
  expect(codes()).toContain('proof-unavailable');
  expect(codes()).not.toContain('proofs-overdue');
});

// The winners' claims have requests left only from about 06:30 UTC, see `winnerRequestsFit`.
test.each([
  ['at 03:49 UTC the return also claims', Date.UTC(2026, 11, 24, 3, 49), ['settle', 'claim+close'], 0],
  ['at 09:43 UTC the claim goes first', Date.UTC(2026, 11, 24, 9, 43), ['settle', 'claim', 'close'], 6],
] as const)('after a proof that was unreadable once, %s', async (_, startedAt, transactions, winner) => {
  world = await openPool(all, startedAt);
  world.faults.get = html;
  await buy();
  expect(await world.run(MINUTE, () => codes().includes('proof-unavailable'))).toBe(true);
  world.faults.get = null;
  expect(await world.run(5 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual([...transactions]);
  expect(world.chain.payments).toMatchObject([{ recipient: treasury, amount }]);
  expect(world.byMethod('return')).toEqual({ ...scan, ...oneReturn });
  expect(world.count('winner')).toBe(winner);
});

test('no ticket is closed while its proof cannot be stored', () =>
  waitsForProof(
    () => (world.faults.put = () => 'fail'),
    () => (world.faults.put = null),
  ));

test.each([
  ['is missing', () => new Response(null, { status: 404 })],
  ['is the page of a site without the route', html],
  ['fails', () => new Response(null, { status: 503 })],
  ['has other content', () => json('{}')],
] as const)('no ticket is closed while its public file %s', (_, answer) =>
  waitsForProof(
    () => (world.faults.get = answer),
    () => (world.faults.get = null),
  ),
);

test('a stored proof with other content is never replaced and its ticket never closed', async () => {
  world = await openPool(all);
  world.faults.put = (key) => {
    world.published.set(key, '{"other":true}');
    return undefined;
  };
  await buy();
  await world.run(120 * MINUTE);
  expect(proof()[1]).toBe('{"other":true}');
  expect(world.logs).toContainEqual(
    expect.objectContaining({ code: 'proof-unavailable', reason: 'different' }),
  );
  expect(sent()).not.toContain('claim+close');
  expect(world.chain.state()!.closed).toBe(false);
});

test('a proof whose write lost its reply counts once everyone can read it', async () => {
  world = await openPool(all);
  let writes = 0;
  world.faults.put = () => (writes++, 'lose-reply');
  await buy();
  expect(await world.run(5 * MINUTE, closed)).toBe(true);
  expect(writes).toBe(1);
  expect(codes()).not.toContain('proof-unavailable');
});

test('the public proof names the ticket and the purchase, and holds the outcome', async () => {
  world = await openPool(all);
  await buy();
  expect(await world.run(5 * MINUTE, closed)).toBe(true);
  const [key, body] = proof();
  const { ticket } = recordedPurchase;
  const { admission, outcome, format } = JSON.parse(body);
  expect(key).toBe(
    `ecvrf-proofs/EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG/${admission.program}/${ticket}/${admission.signature}.json`,
  );
  expect({ format, ticket: admission.ticket, status: outcome.status }).toEqual({
    format: 'ecvrf-proof-1',
    ticket,
    status: 'settled',
  });
});

test('CLOSE_TICKETS is off by default: the proof is public, and nothing is closed or counted', async () => {
  world = await openPool({}, EVENING);
  await buy();
  await world.run(72 * 60 * MINUTE);
  expect(sent()).toEqual(['settle', 'claim']);
  expect(world.count('return')).toBe(0);
  expect(world.published.size).toBe(1);
  expect(world.row()).toMatchObject({ closed: 0, claim_state: 'done' });
  expect(codes()).toEqual([]);
});

test('while returns are off, an old draw gets its proof from the requests that winners leave', async () => {
  world = await openPool({ PROOF_PUBLIC_URL: '' }, EVENING);
  await buy();
  await world.run(5 * MINUTE);
  world.host.sql.exec('DELETE FROM returns');
  await world.restart({});
  const before = world.count('winner');
  await world.run(10 * MINUTE);
  expect(world.published.size).toBe(1);
  expect(world.byMethod('winner', before)).toEqual({
    getSlot: 1,
    getSignaturesForAddress: 1,
    getTransaction: 2,
  });
  expect(world.count('return')).toBe(0);
});

/** A draw whose record is public, and whose proof the version before this one did not save. */
async function withoutProof() {
  world = await openPool({ PROOF_PUBLIC_URL: '' }, EVENING);
  await buy();
  await world.run(5 * MINUTE);
  world.host.sql.exec('DELETE FROM returns');
}

test.each([
  ['with the saved signatures', { getSignaturesForAddress: 1, getTransaction: 2 }],
  ['without them', { getSignaturesForAddress: 1, getTransaction: 4 }],
])('while returns are off, a ticket that somebody closed gets its proof, %s', async (name, search) => {
  await withoutProof();
  if (name === 'without them')
    world.host.sql.exec("UPDATE jobs SET job = json_set(job, '$.admission', NULL, '$.past', json('[]'))");
  expect((await world.chain.byStranger(['close'])).err).toBeNull();
  await world.run(20_000);
  const before = world.count('winner');
  await world.restart({});
  await world.run(15 * MINUTE);
  expect(world.published.size).toBe(1);
  expect(world.byMethod('winner', before)).toEqual({ getSlot: 1, ...search });
  expect(world.count('return')).toBe(0);
  expect(sent()).toEqual(['settle', 'claim']);
});

test('allowlist closes the named purchase and no other one', async () => {
  const other = '1'.repeat(64);
  const allowlist = (purchases: string) => ({
    CLOSE_TICKETS: 'allowlist',
    CLOSE_TICKET_PURCHASES: purchases,
  });
  world = await openPool(allowlist(other), EVENING);
  await buy();
  await world.run(120 * MINUTE);
  expect(sent()).toEqual(['settle', 'claim']);
  await world.restart(allowlist(`${other} ${world.row()!.purchase}`));
  expect(await world.run(5 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual(['settle', 'claim', 'close']);
});

test.each([
  { CLOSE_TICKETS: 'yes' },
  { CLOSE_TICKETS: 'all', PROOF_PUBLIC_URL: '' },
  { CLOSE_TICKETS: 'allowlist' },
  { CLOSE_TICKETS: 'allowlist', CLOSE_TICKET_PURCHASES: 'short' },
  { CLOSE_TICKETS: 'all', PROOF_PUBLIC_URL: 'http://proofs.example/' },
] as Record<string, string>[])('a wrong setting only turns the returns off: %p', async (settings) => {
  world = await openPool(settings, EVENING);
  await buy();
  await world.run(10 * MINUTE);
  expect(codes()).toContain('invalid-setting');
  expect(sent()).toEqual(['settle', 'claim']);
  expect(await world.status()).toEqual({ state: 'open' });
});

test('purchases continue when the requests for returns are used up, and the return follows the next day', async () => {
  world = await openPool(all);
  world.spendReturns(RETURN_REQUESTS_PER_DAY - REQUESTS_PER_RETURN + 1);
  await buy();
  await world.run(10 * MINUTE);
  expect(sent()).toEqual(['settle']);
  expect(await world.status()).toEqual({ state: 'open' });
  expect(await world.reserve(2)).toBe('reserved');
  await world.run(11 * 60 * MINUTE);
  expect(codes().filter((code) => code === 'return-limit')).toHaveLength(1);
  expect(world.count('return')).toBe(0);
  const midnight = Math.ceil(world.now() / DAY) * DAY;
  expect(await world.run(24 * 60 * MINUTE, closed)).toBe(true);
  expect(world.now() - midnight).toBeLessThan(MINUTE);
});

test('a refund continues when the requests for returns are used up', async () => {
  world = await openPool({ ...all, REFUND_DRILL: `1:${buyer}` });
  world.spendReturns(RETURN_REQUESTS_PER_DAY);
  await buy();
  await world.run(10 * MINUTE);
  expect(sent()).toEqual(['refund', 'claim']);
  expect(world.chain.payments).toMatchObject([{ recipient: buyer, amount }]);
});

test('a return follows although the purchases have used up their requests', async () => {
  world = await openPool(all);
  await buy();
  await world.run(20_000);
  world.host.sql.exec("UPDATE numbers SET value = 10000 WHERE name GLOB 'requests:settle:*'");
  expect((await world.status()).state).toBe('stopped');
  expect(await world.run(5 * MINUTE, closed)).toBe(true);
});

test('requests of returns are never among those of purchases', async () => {
  world = await openPool(all);
  await buy();
  await world.run(5 * MINUTE, closed);
  const counted = (name: string) =>
    (
      world.host.sql.exec('SELECT value FROM numbers WHERE name GLOB ?', name).toArray()[0] as {
        value: number;
      }
    ).value;
  expect(counted('requests:settle:*')).toBe(world.count('purchase'));
  expect(counted('returnRequests:*')).toBe(world.count('return'));
});

test('a restart right after the send follows the same transaction', async () => {
  world = await openPool(all);
  await buy();
  await world.run(5 * MINUTE, () => sent().length === 2);
  await world.restart();
  expect(await world.run(5 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual(['settle', 'claim+close']);
  expect(world.count('return')).toBe(1 + REQUESTS_PER_RETURN);
  expect(world.chain.payments).toHaveLength(1);
});

test('a return leaves the fees of purchases and refunds alone, and follows after a top-up', async () => {
  world = await openPool(all);
  await buy();
  await world.run(20_000);
  // The purchase is settled. One more could still come: 329,600 and 30,000 for it, and 5,000 for the return.
  world.chain.setBalance(364_599);
  await world.run(120 * MINUTE);
  expect(sent()).toEqual(['settle']);
  // Each try reads the accounts and the balance, once an hour.
  expect(world.count('return')).toBeLessThanOrEqual(1 + 3 * 2);
  world.chain.setBalance(364_600);
  expect(await world.run(61 * MINUTE, closed)).toBe(true);
});

test('a reservation between the balance and the send of a return goes first', async () => {
  world = await openPool({ ...all, REFUND_DRILL: `1:${buyer}`, MANUAL_STOP: '' });
  await buy();
  // The refund is paid, and its stop is resumed. Only the return is left.
  await world.run(5 * MINUTE, () => sent().length === 2);
  const { number } = world.host.sql.exec('SELECT number FROM stops').toArray()[0] as { number: number };
  await world.restart({ ...all, RESUME_STOP: String(number) });
  // The first reservation still counts. The rest is enough for the return or for one more reservation, not for both.
  world.chain.setBalance(410_000);
  let answer: string | undefined;
  world.faults.rpc = async (call, lane) => {
    if (lane !== 'return' || call.method !== 'getLatestBlockhash' || answer) return undefined;
    answer = 'asked';
    answer = await world.reserve(2);
    return undefined;
  };
  await world.run(3 * MINUTE, () => !!answer && answer !== 'asked');
  expect(answer).toBe('reserved');
  await world.run(60_000);
  expect(sent()).toEqual(['refund', 'claim']);
  // The reservation ended unused, so its fees are free again.
  expect(await world.run(180 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual(['refund', 'claim', 'close']);
});

test('the operator hears once a day about a return that is a day late', async () => {
  world = await openPool(all);
  await buy();
  world.chain.setBalance(300_000);
  await world.run(24 * 60 * MINUTE);
  expect(codes()).not.toContain('returns-overdue');
  await world.run(48 * 60 * MINUTE);
  const late = world.logs.filter(({ code }) => code === 'returns-overdue');
  expect(late.length).toBeGreaterThanOrEqual(2);
  expect(late.length).toBeLessThanOrEqual(3);
  expect(late[0]).toMatchObject({ count: 1, ticket: recordedPurchase.ticket });
});

/** Stranger's transactions, as they are, through another program, and with a byte after the arguments. */
const forms = [
  { cpi: false, suffix: Buffer.alloc(0) },
  { cpi: true, suffix: Buffer.alloc(0) },
  { cpi: false, suffix: Buffer.from([1]) },
  { cpi: true, suffix: Buffer.from([1]) },
];

describe.each(forms)('somebody else, CPI $cpi, suffix $suffix', (form) => {
  test('claims a win: the worker only closes it', async () => {
    world = await openPool(all);
    await buy();
    await world.run(20_000);
    expect((await world.chain.byStranger(['claim'], form)).err).toBeNull();
    expect(await world.run(5 * MINUTE, closed)).toBe(true);
    expect(sent()).toEqual(['settle', 'close']);
  });

  test('closes a win before the worker saw anything but the purchase', async () => {
    world = await openPool(all);
    // The sends of the worker are lost, and then every read fails until somebody has done everything.
    world.chain.drop(9);
    await buy();
    await world.run(3_100);
    world.faults.rpc = () => new Response(null, { status: 503 });
    expect((await world.chain.byStranger(['settle'], form)).err).toBeNull();
    world.chain.moveTo(deadline + 257);
    expect((await world.chain.byStranger(['claim'], form)).err).toBeNull();
    await world.run(1_000);
    expect((await world.chain.byStranger(['close'], form)).err).toBeNull();
    await world.run(2_000);
    world.faults.rpc = null;
    expect(await world.run(15 * MINUTE, closed)).toBe(true);
    expect(world.row()).toMatchObject({
      outcome: 'settled',
      judged: 1,
      published: 1,
      proof_state: 'published',
    });
    expect(world.published.size).toBe(1);
    expect(sent().filter((purpose) => purpose !== 'settle')).toEqual([]);
  });

  test('closes a refund before the worker saw it: the refund still stops the pool', async () => {
    world = await openPool({ ...all, REFUND_DRILL: `1:${buyer}` });
    await buy();
    await world.run(3_100);
    world.faults.rpc = () => new Response(null, { status: 503 });
    world.chain.moveTo(deadline + 257);
    for (const purpose of ['refund', 'claim', 'close'] as const) {
      expect((await world.chain.byStranger([purpose], form)).err).toBeNull();
      await world.run(1_000);
    }
    await world.run(2_000);
    world.faults.rpc = null;
    expect(await world.run(15 * MINUTE, closed)).toBe(true);
    expect(world.row()).toMatchObject({ outcome: 'refunded', judged: 1, published: 1 });
    expect(await world.status()).toMatchObject({ state: 'stopped', reason: 'refunded' });
    expect(world.published.size).toBe(1);
  });
});

test('a closed ticket whose history is gone ends without stopping the pool', async () => {
  world = await openPool(all);
  world.chain.drop(9);
  await buy();
  await world.run(3_100);
  world.faults.rpc = () => new Response(null, { status: 503 });
  await world.chain.byStranger(['settle']);
  world.chain.moveTo(deadline + 257);
  await world.chain.byStranger(['claim']);
  await world.run(1_000);
  await world.chain.byStranger(['close']);
  await world.run(2_000);
  world.chain.forget();
  world.faults.rpc = null;
  await world.run(15 * MINUTE);
  expect(codes()).toContain('history-unavailable');
  expect(codes()).not.toContain('stopped');
  expect(world.row()).toMatchObject({ finished: 1, outcome: null, judged: 1, published: 1 });
  expect(await world.status()).toEqual({ state: 'open' });
  const requests = world.requests.length;
  await world.run(24 * 60 * MINUTE);
  expect(codes().filter((code) => code === 'history-unavailable').length).toBeLessThanOrEqual(2);
  // Nothing asks for this ticket again. An idle pool reads its queue and scans.
  const idle = new Set(world.requests.slice(requests).map(({ method }) => method));
  expect([...idle].toSorted()).toEqual(['getAccountInfo', 'getProgramAccounts']);
});

/** A settlement that lands more than 72 slots after its purchase, and before the deadline. */
async function settleLate(behind: boolean) {
  world = await openPool({}, EVENING);
  world.chain.drop(6);
  let answers = 0;
  if (behind)
    world.faults.rpc = ({ id, method }) => {
      if (world.row()?.outcome !== 'settled' || answers >= 4) return undefined;
      // A node from before the purchase knows neither its accounts nor its transactions.
      if (method === 'getMultipleAccounts') {
        answers++;
        return Response.json({ jsonrpc: '2.0', id, result: { context: { slot: 5 }, value: [null, null] } });
      }
      if (method === 'getSignaturesForAddress') return Response.json({ jsonrpc: '2.0', id, result: [] });
      return undefined;
    };
  await buy();
  await world.run(30 * MINUTE);
  return answers;
}

test.each([false, true])(
  'a late settlement stops the pool, also when an RPC is behind: %s',
  async (behind) => {
    expect(await settleLate(behind)).toBe(behind ? 4 : 0);
    expect(await world.status()).toMatchObject({ state: 'stopped', reason: 'late' });
    expect(codes()).not.toContain('history-unavailable');
  },
);

/** The record of the draw cannot be published, or not even written, while its proof is public or missing. */
const recordFaults = {
  'its bucket refuses the write': () => {
    const set = world.files.set.bind(world.files);
    world.files.set = (key, body) => {
      if (key.startsWith('ecvrf-checks/')) throw new Error('R2 is unavailable');
      return set(key, body);
    };
  },
  'its reads fail before the draft': () => {
    // The versions of both programs.
    world.faults.rpc = ({ params }) =>
      (params?.[1] as { dataSlice?: { length: number } } | undefined)?.dataSlice?.length === 45
        ? new Response(null, { status: 503 })
        : undefined;
  },
};

test.each(Object.keys(recordFaults) as (keyof typeof recordFaults)[])(
  'the proceeds do not wait for a record when %s, and the operator hears about it once',
  async (fault) => {
    world = await openPool(all, EVENING);
    recordFaults[fault]();
    await buy();
    await world.run(9 * MINUTE);
    expect(sent()).toEqual(['settle']);
    expect(codes()).not.toContain('proofs-overdue');
    // The wait is saved, so a restart does not start it again.
    await world.restart();
    await world.run(3 * MINUTE);
    expect(sent()).toEqual(['settle', 'claim']);
    await world.run(60 * MINUTE);
    expect(sent()).toEqual(['settle', 'claim']);
    expect(world.row()).toMatchObject({ claim_state: 'done', closed: 0, published: 0 });
    const overdue = world.logs.filter(({ code }) => code === 'proofs-overdue');
    expect(overdue).toEqual([expect.objectContaining({ count: 1, ticket: recordedPurchase.ticket })]);
  },
);

test('in the usual order no claim goes out by itself, although the winners have requests left', async () => {
  world = await openPool(all, EVENING);
  await buy();
  expect(await world.run(20 * MINUTE, closed)).toBe(true);
  await world.run(60 * MINUTE);
  expect(sent()).toEqual(['settle', 'claim+close']);
  expect(codes()).not.toContain('proofs-overdue');
});

/** The buyer's account is empty, so it cannot receive the principal alone. */
const refuseSmallPayment = () => {
  world.faults.rpc = ({ id, method, params }) => {
    if (method !== 'sendTransaction' || world.chain.state()?.state !== 'Refunded') return;
    const { instructions } = Transaction.from(Buffer.from(params![0] as string, 'base64'));
    if (instructions.length > 1) return;
    const message =
      'Transaction simulation failed: Transaction results in an account (1) with insufficient funds for rent';
    const data = { err: { InsufficientFundsForRent: { account_index: 1 } }, logs: [] };
    return Response.json({ jsonrpc: '2.0', id, error: { code: -32_002, message, data } });
  };
};

test('a refund that an empty account refuses is paid together with the deposit', async () => {
  world = await openPool({ ...all, REFUND_DRILL: `1:${buyer}` });
  refuseSmallPayment();
  await buy();
  await world.run(60_000);
  expect(world.row()).toMatchObject({ claim_state: 'deferred_zero_balance', closed: 0 });
  expect(await world.run(5 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual(['refund', 'claim+close']);
  expect(world.chain.payments).toMatchObject([{ recipient: buyer, amount }]);
  expect(world.row()).toMatchObject({ claim_state: 'done', finished: 1 });
});

test('that refund waits while returns are off, and allowlist includes it', async () => {
  const drill = { REFUND_DRILL: `1:${buyer}` };
  world = await openPool(drill);
  refuseSmallPayment();
  await buy();
  await world.run(120 * MINUTE);
  expect(sent()).toEqual(['refund']);
  await world.restart({ ...drill, CLOSE_TICKETS: 'allowlist', CLOSE_TICKET_PURCHASES: '1'.repeat(64) });
  expect(await world.run(5 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual(['refund', 'claim+close']);
});

test('lost storage: a claimed ticket that nobody closed is found again', async () => {
  world = await openPool({}, EVENING);
  world.chain.index();
  await buy();
  await world.run(5 * MINUTE);
  for (const table of ['jobs', 'returns', 'numbers']) world.host.sql.exec(`DELETE FROM ${table}`);
  world.published.clear();
  await world.restart(all);
  expect(await world.run(15 * MINUTE, closed)).toBe(true);
  expect(sent()).toEqual(['settle', 'claim', 'close']);
  expect(world.published.size).toBe(1);
  expect(codes()).not.toContain('stopped');
  // Without saved signatures the search adds the list of the ticket's transactions and the claim.
  const search = { getSlot: 1, getSignaturesForAddress: 1, getTransaction: 3 };
  expect(world.byMethod('return')).toEqual({ ...scan, ...oneReturn, ...search, getMultipleAccounts: 3 });
});

const noTransactions = ({ id, method }: Call) =>
  method === 'getTransaction' ? json(JSON.stringify({ jsonrpc: '2.0', id, result: null })) : undefined;

/** The record cannot be made until somebody has closed the ticket, and then its history is missing. */
async function closedBeforeRecord(settings = {}) {
  world = await openPool(settings, EVENING);
  // Only the record needs the state of the programs.
  world.faults.rpc = ({ params }) =>
    (params?.[1] as { dataSlice?: { length: number } } | undefined)?.dataSlice?.length === 45
      ? new Response(null, { status: 503 })
      : undefined;
  await buy();
  expect(await world.run(30 * MINUTE, () => world.row()?.claim_state === 'done')).toBe(true);
  // Until the ticket can be closed.
  await world.run(2 * MINUTE);
  expect((await world.chain.byStranger(['close'])).err).toBeNull();
  expect(world.row()).toMatchObject({ published: 0, proof_state: 'missing' });
  world.faults.rpc = noTransactions;
}
const records = () => [...world.files.keys()].filter((key) => key.startsWith('ecvrf-checks/'));

test.each([
  ['off', {}],
  ['all', all],
])(
  'a record whose history is missing for a while is published later, with returns %s',
  async (_, settings) => {
    await closedBeforeRecord(settings);
    await world.run(30 * MINUTE);
    expect(world.row()).toMatchObject({ published: 0 });
    expect(records()).toEqual([]);
    world.faults.rpc = null;
    expect(await world.run(DAY, () => world.row()?.published === 1)).toBe(true);
    await world.run(5 * MINUTE);
    expect(records()).toHaveLength(1);
    expect(world.published.size).toBe(1);
    expect(codes().filter((code) => code === 'history-unavailable')).toHaveLength(1);
    expect(codes()).not.toContain('stopped');
    expect(world.host.sql.exec("SELECT name FROM numbers WHERE name GLOB 'record*'").toArray()).toEqual([]);
  },
);

test('a record whose history never returns is read less and less, and the operator hears about it once', async () => {
  await closedBeforeRecord(all);
  const reads = () => world.requests.filter(({ method }) => method === 'getSlotLeaders').length;
  const before = reads();
  await world.run(DAY);
  const [firstDay, logged] = [reads(), world.logs.length];
  expect(firstDay - before).toBe(5);
  await world.run(7 * DAY);
  expect(reads() - firstDay).toBeLessThanOrEqual(7);
  // The proof has its own reads, and is given up after the fourth one.
  expect(world.logs.slice(logged).map(({ code }) => code)).toEqual(['history-unavailable']);
  expect(codes()).not.toContain('returns-overdue');
  expect(codes()).not.toContain('stopped');
  // Without any history the RPC itself closes the pool. The waiting record does not.
  world.faults.rpc = null;
  await world.run(2 * MINUTE);
  expect(world.row()).toMatchObject({ published: 0 });
  expect(await world.status()).toEqual({ state: 'open' });
});

test('the lane of a request is known although the count of the new day equals that of the old one', async () => {
  world = await openPool(all);
  await world.run(DAY + 60 * MINUTE);
  await world.run(DAY);
  // Only the daily scan.
  expect(world.byMethod('return')).toEqual({ getProgramAccounts: 3 });
});

test.each([
  ['in the evening', EVENING],
  ['around midnight UTC', Date.UTC(2026, 11, 24, 23, 45)],
])('an RPC without transactions for 30 minutes %s does not end an open ticket', async (_, startedAt) => {
  world = await openPool({ PROOF_PUBLIC_URL: '' }, startedAt);
  await buy();
  await world.run(5 * MINUTE);
  // The version before this one saved no proofs.
  world.host.sql.exec('DELETE FROM returns');
  world.faults.rpc = noTransactions;
  await world.restart(all);
  await world.run(30 * MINUTE);
  expect(world.row()).toMatchObject({ proof_state: 'missing', closed: 0 });
  world.faults.rpc = null;
  // By the end of the next UTC day.
  const end = (Math.floor(startedAt / DAY) + 2) * DAY;
  expect(await world.run(end - Date.now(), closed)).toBe(true);
  expect(codes()).not.toContain('history-unavailable');
  expect(world.published.size).toBe(1);
});

test.each([
  ['a win', {}, ['settle', 'claim+close']],
  ['a refund', { REFUND_DRILL: `1:${buyer}` }, ['refund', 'claim', 'close']],
])(
  'while a ticket waits for its history, %s is accepted, finished and returned',
  async (_, drill, purposes) => {
    world = await openPool({ ...all, ...drill });
    const old = Keypair.generate().publicKey.toBase58();
    const purchase = { ticket: old, pool: poolAddress.toBase58(), buyer, acceptedSlot: 1, deadlineSlot: 97 };
    const { settlement } = createPoolStore(world.host, { mode: 'all' });
    await settlement.save(
      { ...newJob(purchase), outcome: 'settled', finished: true, claimState: 'done' },
      { recovered: true },
    );
    await world.restart();
    const waiting = () =>
      world.host.sql.exec('SELECT proof_reads, proof_state FROM returns WHERE ticket = ?', old).toArray()[0];
    await buy();
    expect(await world.run(5 * MINUTE, closed)).toBe(true);
    expect(sent()).toEqual(purposes);
    // Still waiting. Without any history, the worker gives it up on the third UTC day.
    expect(waiting()).toEqual({ proof_reads: 2, proof_state: 'missing' });
    await world.run(DAY);
    expect(waiting()).toEqual({ proof_reads: 3, proof_state: 'missing' });
    await world.run(DAY);
    expect(waiting()).toEqual({ proof_reads: 4, proof_state: 'lost' });
    expect(world.logs.filter(({ code }) => code === 'history-unavailable')).toMatchObject([{ ticket: old }]);
  },
);

test('a search over several days that missed the settlement starts again, and never gives up an open ticket', async () => {
  world = await openPool({}, EVENING);
  world.chain.index();
  await buy();
  world.chain.spam(40, { named: [gachaProgram] });
  await world.run(5 * MINUTE);
  const [{ signature: settlement }] = world.chain.sent;
  for (const table of ['jobs', 'returns', 'numbers']) world.host.sql.exec(`DELETE FROM ${table}`);
  world.published.clear();
  // The list names the settlement, but the RPC does not return it in the first three searches of the history.
  let missed = 0;
  world.faults.rpc = ({ id, method, params }) => {
    if (method !== 'getTransaction' || params?.[0] !== settlement || missed === 3) return undefined;
    missed++;
    return json(JSON.stringify({ jsonrpc: '2.0', id, result: null }));
  };
  await world.restart(all);
  expect(await world.run(20 * DAY, closed)).toBe(true);
  expect(missed).toBe(3);
  expect(codes()).not.toContain('history-unavailable');
  expect(sent()).toEqual(['settle', 'claim', 'close']);
});

test.each([
  ['the ticket', []],
  ['the ticket and Gacha', [gachaProgram]],
])(
  'a history that others filled with %s is searched over several days, and the operator hears about it',
  async (_, named) => {
    world = await openPool({}, EVENING);
    world.chain.index();
    await buy();
    await world.run(5 * MINUTE);
    world.chain.spam(40, { named });
    await world.run(5_000);
    for (const table of ['jobs', 'returns', 'numbers']) world.host.sql.exec(`DELETE FROM ${table}`);
    world.published.clear();
    await world.restart(all);
    await world.run(2 * 60 * MINUTE);
    // The search, and the scan with the read of the ticket that it found.
    expect(world.count('return')).toBe(HISTORY_REQUESTS + 2);
    expect(world.row()).toMatchObject({ proof_state: 'missing' });
    expect(codes()).not.toContain('history-search-paused');
    await world.run(24 * 60 * MINUTE);
    expect(world.logs).toContainEqual(expect.objectContaining({ code: 'history-search-paused', days: 2 }));
    expect(codes()).not.toContain('history-unavailable');
    expect(await world.run(48 * 60 * MINUTE, closed)).toBe(true);
    expect(sent()).toEqual(['settle', 'claim', 'close']);
  },
);
