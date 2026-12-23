// The WebSocket feed of the bundled worker: its key, a purchase that only the feed announces, and a loss.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
// Wrangler's own dependency. Only its `Response` can carry a WebSocket into workerd.
import { Response as SocketResponse, WebSocketPair } from 'miniflare';
import anchor from '@anchor-lang/core';
import { PublicKey } from '@solana/web3.js';
import { gachaProgram, poolAddress } from '../client/gacha.mjs';
import idl from '../client/idl/gacha.json' with { type: 'json' };
import { recordedPurchase } from './fake-chain.ts';
import { pool, reservation, startHarness, until } from './harness.ts';

const harness = await startHarness();
const { chain, call, calls } = harness;
const key = 'made-up-key-1234567890';
const upgrades: { url: string; token: string | null }[] = [];
let socket: { send(message: string): void; close(): void } | null = null;
let slot = 0;
let ticking: ReturnType<typeof setInterval>;
const say = (message: object) => socket?.send(JSON.stringify({ jsonrpc: '2.0', ...message }));

function announce(queue: number, settled: number) {
  // The slice that the feed asks for: `settled`, `root`, `available` and the length of the queue.
  const data = Buffer.alloc(53);
  data[0] = settled;
  data.writeUInt32LE(queue, 49);
  const value = { data: [data.toString('base64'), 'base64'] };
  say({ method: 'accountNotification', params: { result: { value } } });
}

/** The logs of a purchase. The account does not mention it, as if that message were lost. */
function announceLogs() {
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
  const logs = [`Program ${program} invoke [1]`, `Program data: ${data}`, `Program ${program} success`];
  say({ method: 'logsNotification', params: { result: { value: { err: null, logs } } } });
}

before(async () => {
  harness.onUpgrade((request) => {
    upgrades.push({ url: request.url, token: request.headers.get('x-token') });
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.addEventListener('message', ({ data }) => say({ id: JSON.parse(String(data)).id, result: 1 }));
    server.addEventListener('close', () => (socket = null));
    socket = server;
    return new SocketResponse(null, { status: 101, webSocket: client }) as unknown as Response;
  });
  // The slots of the model chain go back when the purchase begins.
  ticking = setInterval(() => say({ method: 'slotNotification', params: { result: { slot: ++slot } } }), 250);
  await harness.listen();
  await harness.deploy({}, { SOLANA_RPC_URLS: `https://feed.quiknode.pro/${key}/` });
  assert.deepEqual(await call('status', pool), { state: 'open' });
  // The reads of the day for unused reservations are used up.
  const day = Math.floor(Date.now() / 86_400_000);
  await (await harness.storage()).exec(`INSERT INTO numbers VALUES ('watchReads:${day}', 9000)`);
});
after(async () => {
  clearInterval(ticking);
  await harness.close();
});

test('the feed connects with its key in a header and replaces the reads', async () => {
  assert.equal((await call('reserve', reservation(1))).state, 'reserved');
  assert.ok(await until(() => harness.logged().includes('feed-open'), 10_000), 'the feed opens');
  assert.deepEqual(upgrades, [{ url: 'https://feed.quiknode.pro/', token: key }]);
  assert.ok(!harness.logged().includes(key));
  // The reads of the first seconds show that the RPC and the feed agree.
  await sleep(15_000);
  calls.length = 0;
  await sleep(10_000);
  assert.deepEqual(calls, []);
});

test('a purchase that only the logs announce is settled in time', async () => {
  chain.purchase();
  setTimeout(announceLogs, 500);
  assert.ok(await until(() => chain.state()?.state === 'Won', 15_000), 'the purchase settles');
  announce(1, 1);
  const slots = chain.state()!.settledAt - recordedPurchase.accepted;
  console.log(`slots from the purchase to its settlement: ${slots}`);
  assert.ok(slots < 49, `settled after ${slots} slots`);
});

test('a closed feed is logged, and the pool is read again', async () => {
  const recorded = async () => (await harness.file('ecvrf-checks', recordedPurchase.ticket)) !== null;
  assert.ok(await until(recorded, 15_000));
  calls.length = 0;
  assert.ok(socket, 'the feed outlives the settlement');
  socket.close();
  assert.ok(await until(() => harness.logged().includes('feed-lost'), 5_000), 'the loss is logged');
  assert.ok(await until(() => calls.some(({ method }) => method === 'getAccountInfo'), 20_000));
});
