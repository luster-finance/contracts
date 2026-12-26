// Reads of transactions in every version, through the worker's own Durable Object. See pool-host.ts.
import { afterEach, describe, expect, test } from 'bun:test';
import { poolAddress } from '../client/gacha.mjs';
import { recordedPurchase, type Call } from './fake-chain';
import { openPool } from './pool-host';

const MINUTE = 60_000;
const all = { CLOSE_TICKETS: 'all' };
const { deadline, treasury, amount } = recordedPurchase;
let world: Awaited<ReturnType<typeof openPool>>;
afterEach(() => world.close());

const closed = () => world.row()?.closed === 1;
const sent = () => world.chain.sent.map(({ purpose }) => purpose);

for (const version of ['legacy', 0, 1] as const)
  describe(`version ${version}`, () => {
    test('a purchase is settled, proved and returned with the same requests', async () => {
      world = await openPool(all);
      expect(await world.reserve()).toBe('reserved');
      await world.run(4_000);
      world.chain.purchase(version);
      expect(await world.run(5 * MINUTE, closed)).toBe(true);
      expect(sent()).toEqual(['settle', 'claim+close']);
      expect(world.chain.state()).toMatchObject({ state: 'Won', claimed: true, closed: true });
      expect(world.row()).toMatchObject({ outcome: 'settled', proof_state: 'published', published: 1 });
      expect(world.byMethod('purchase').getTransaction).toBe(7);
    });

    test('a proof is made from the claim and the close of somebody else', async () => {
      world = await openPool({ PROOF_PUBLIC_URL: '' });
      expect(await world.reserve()).toBe('reserved');
      await world.run(4_000);
      world.chain.purchase(version);
      await world.run(20_000);
      expect(sent()).toEqual(['settle']);
      world.host.sql.exec('DELETE FROM returns');
      world.chain.moveTo(deadline + 257);
      expect((await world.chain.byStranger(['claim', 'close'], { version })).err).toBeNull();
      await world.restart(all);
      expect(await world.run(5 * MINUTE, closed)).toBe(true);
      expect(world.row()).toMatchObject({ proof_state: 'published' });
    });
  });

/** Buy, and run until `known` holds. */
async function buyUntil(known: () => boolean, lostSends = 0) {
  world = await openPool(all);
  world.chain.drop(lostSends);
  expect(await world.reserve()).toBe('reserved');
  await world.run(4_000);
  world.chain.purchase();
  for (let i = 0; i < 400 && !known(); i++) await world.run(50);
  expect(known()).toBe(true);
}
const publicRecord = () => {
  const [, body] = [...world.files].find(([key]) => key.startsWith('ecvrf-checks/'))!;
  const { writtenAt: _, programs: __, ...record } = JSON.parse(body) as Record<string, unknown>;
  return record;
};

test('a claim of somebody else gives the same record and return in every version', async () => {
  const records = [];
  for (const version of ['legacy', 0, 1, 2] as const) {
    await buyUntil(() => world.chain.state()?.state === 'Won');
    expect((await world.chain.byStranger(['claim'], { version })).err).toBeNull();
    expect(await world.run(5 * MINUTE, closed)).toBe(true);
    expect(sent()).toEqual(['settle', 'close']);
    expect(world.row()).toMatchObject({
      outcome: 'settled',
      judged: 1,
      published: 1,
      proof_state: 'published',
    });
    expect(world.logs.map(({ code }) => code)).toEqual(['returned']);
    expect((await world.status()).state).toBe('open');
    const { outcome, admission, ticket } = publicRecord();
    records.push(JSON.stringify([outcome, admission, ticket]).replace(/"slot":\d+|"signature":"\w+"/g, ''));
    world.close();
  }
  expect(new Set(records).size).toBe(1);
});

test('a settlement of somebody else is judged by its slot in every version', async () => {
  for (const version of ['legacy', 0, 1, 2] as const) {
    await buyUntil(() => !!world.row(), 100);
    expect((await world.chain.byStranger(['settle'], { version })).err).toBeNull();
    world.chain.drop(0);
    await world.run(24 * 60 * MINUTE);
    const published = Number(version !== 2);
    expect(world.row()).toMatchObject({ outcome: 'settled', judged: 1, published, claim_state: 'done' });
    expect(world.chain.payments).toMatchObject([{ recipient: treasury, amount }]);
    expect((await world.status()).state).toBe('open');
    // The record waits for a client that reads the version, and is read again after longer and longer waits.
    const waits = world.logs.filter(({ code }) => code === 'check-unavailable');
    expect(waits).toMatchObject(published ? [] : [{ reason: 'version' }]);
    // A day without buyers takes about 230.
    expect(world.requests.length).toBeLessThan(400);
    world.close();
  }
});

/** A claim that the SDK does not read, and `others` more transactions of the ticket. */
async function buyWithUnreadClaim(others: number) {
  await buyUntil(() => world.chain.state()?.state === 'Won');
  expect((await world.chain.byStranger(['claim'], { version: 2 })).err).toBeNull();
  world.chain.spam(others);
  world.requests.length = 0;
}

test('a record in a version that the SDK does not read is read again after longer and longer waits', async () => {
  await buyWithUnreadClaim(25);
  await world.run(60 * MINUTE);
  expect(world.requests.length).toBeLessThan(400);
  world.requests.length = 0;
  await world.run(60 * MINUTE);
  expect(world.requests.length).toBeLessThan(100);
  expect(world.row()).toMatchObject({ outcome: 'settled', judged: 1 });
  expect(world.logs.filter(({ code }) => code === 'check-unavailable')).toMatchObject([
    { reason: 'version' },
  ]);
  expect((await world.status()).state).toBe('open');
});

test('a failed request does not make a record wait longer', async () => {
  await buyWithUnreadClaim(0);
  let failures = 3;
  // Only the read of the proof asks for the finalized slot.
  world.faults.rpc = ({ method, params }) =>
    method === 'getSlot' && JSON.stringify(params).includes('finalized') && failures-- > 0
      ? new Response('', { status: 429 })
      : undefined;
  await world.run(5 * MINUTE);
  expect(failures).toBeLessThan(0);
  expect(world.row()).toMatchObject({ outcome: 'settled', published: 1 });
  expect(world.logs.filter(({ code }) => code === 'check-unavailable')).toMatchObject(
    Array.from({ length: 3 }, () => ({ reason: 'rateLimit' })),
  );
});

const reads = ['getTransaction', 'getSignatureStatuses'];
const reply = (id: unknown, body: object) => Response.json({ jsonrpc: '2.0', id, ...body });
/** Answers about a transaction that is in the list of the pool. */
const failures: Record<string, (call: Call) => Response> = {
  'no answer': () => new Response('', { status: 504 }),
  'a missing transaction': ({ id, method }) =>
    reply(id, { result: method === 'getTransaction' ? null : { context: { slot: 1 }, value: [null] } }),
  'an error': ({ id }) => reply(id, { error: { code: -32011, message: 'History is not available' } }),
};

for (const version of ['legacy', 0, 1, 2] as const)
  describe(`the newest transaction of the pool has version ${version}`, () => {
    async function open() {
      world = await openPool();
      world.chain.spam(1, { named: [poolAddress], version });
      // It is final after half a second.
      await world.run(1_000);
    }
    const state = async () => (await world.status()).state;

    test('the history is found', async () => {
      await open();
      expect(await state()).toBe('open');
    });

    test.each(Object.keys(failures))('%s is not a history', async (name) => {
      await open();
      world.faults.rpc = (call) => (reads.includes(call.method) ? failures[name](call) : undefined);
      expect(await state()).toBe('unavailable');
    });

    test('a transaction from another slot is not a history', async () => {
      await open();
      const [entry] = (await world.chain.answer({
        id: 1,
        method: 'getSignaturesForAddress',
        params: [poolAddress.toBase58(), {}],
      })) as { slot: number }[];
      world.faults.rpc = ({ id, method }) =>
        method === 'getSignaturesForAddress'
          ? reply(id, { result: [{ ...entry, slot: entry.slot + 1 }] })
          : undefined;
      expect(await state()).toBe('unavailable');
    });
  });
