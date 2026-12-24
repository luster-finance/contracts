// The worker's own Durable Object against a local validator, in real time. Started by measure-returns.sh.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { publicKeyFromSeed } from '@collectorcrypt/ecvrf';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import bs58 from 'bs58';
import {
  claimTicketInstruction,
  closeEcvrfTicketInstruction,
  ecvrfRecordAddress,
  poolAddress,
} from '../client/gacha.mjs';
import type { SettlerApi } from '../settler/api';
import type { PublicBucket } from '../settler/checks';
import { openSqliteHost } from '../settler/sqlite-host';
import { prepareLocalPool, quotePurchase } from './local-pool';
import { sendFresh } from './send-fresh';

const DEPLOYMENT = 'a1'.repeat(32);
const PRICE = 1_000_000;
/** The close needs 352 slots, or about 90 seconds, and the refund waits for 96 of them first. */
const CASE_TIMEOUT_MS = 300_000;
const json = { 'content-type': 'application/json' };

const url = new URL(process.env.ANCHOR_PROVIDER_URL ?? '');
if (url.hostname !== '127.0.0.1') throw new Error('Use the local validator RPC');
/** The worker reads through this address, and this script through the other name of the same host. */
const workerUrl = url.href;
const direct = new Connection(`http://localhost:${url.port}`, 'confirmed');
const admin = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(process.env.ANCHOR_WALLET!, 'utf8')) as number[]),
);
const [proverSeed, quoteKey] = [randomBytes(32), randomBytes(32)];
const [feePayer, winner, refunded] = [Keypair.generate(), Keypair.generate(), Keypair.generate()];

Bun.plugin({
  name: 'cloudflare-workers',
  setup(build) {
    build.module('cloudflare:workers', () => ({
      loader: 'object',
      exports: {
        DurableObject: class {
          constructor(
            readonly ctx: unknown,
            readonly env: unknown,
          ) {}
        },
      },
    }));
  },
});

const host = openSqliteHost();
const files = new Map<string, string>();
const bucket: PublicBucket = {
  async put(key, body, { onlyIf }) {
    if (onlyIf && files.has(key)) return null;
    files.set(key, body);
    return {};
  },
  async get(key) {
    const body = files.get(key);
    return body === undefined ? null : { text: async () => body };
  },
};
/** Web's route to the proofs. It can fail, and then nothing may be closed. */
let webFails = false;
const web = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(request) {
    const body = files.get(new URL(request.url).pathname.slice(1));
    if (webFails || body === undefined) return new Response(null, { status: 404 });
    return new Response(body, { headers: json });
  },
});

/** Each lane counts a request in its store right before it sends it. */
const requests: { lane: 'purchase' | 'winner' | 'return'; method: string }[] = [];
const counted = { winner: 0, return: 0 };
function laneOf() {
  for (const lane of ['return', 'winner'] as const) {
    const [row] = host.sql
      .exec('SELECT sum(value) AS n FROM numbers WHERE name GLOB ?', `${lane}Requests:*`)
      .toArray() as { n: number | null }[];
    if ((row.n ?? 0) === counted[lane]) continue;
    counted[lane] = row.n ?? 0;
    return lane;
  }
  return 'purchase';
}
const realFetch = globalThis.fetch;
globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  if (String(input) === workerUrl)
    requests.push({ lane: laneOf(), method: (JSON.parse(String(init?.body)) as { method: string }).method });
  return realFetch(input, init);
}) as typeof fetch;

const logs: { code: string; ticket?: string }[] = [];
const print = console.log;
console.log = (line: unknown) => {
  if (typeof line === 'string' && line.startsWith('{"code"')) logs.push(JSON.parse(line) as (typeof logs)[0]);
  else print(line);
};

const genesisHash = await direct.getGenesisHash();
await prepareLocalPool(direct, admin, { deployment: DEPLOYMENT, proverSeed, quoteKey });
await sendFresh(
  direct,
  new Transaction().add(
    ...[feePayer, winner, refunded].map(({ publicKey }) =>
      SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: publicKey, lamports: 1e9 }),
    ),
  ),
  admin,
);

const { PoolSettler } = (await import('../settler/pool' as string)) as {
  PoolSettler: new (
    ctx: unknown,
    env: unknown,
  ) => SettlerApi & { kick(): Promise<void>; alarm(): Promise<void> };
};
let alarm: { at: number; timer: ReturnType<typeof setTimeout> } | null = null;
function setAlarm(at: number) {
  if (alarm) clearTimeout(alarm.timer);
  const timer = setTimeout(() => {
    alarm = null;
    void pool.alarm();
  }, at - Date.now());
  alarm = { at, timer };
}
const pool = new PoolSettler(
  {
    storage: {
      ...host,
      getAlarm: async () => alarm?.at ?? null,
      setAlarm: async (at: number) => setAlarm(at),
      deleteAlarm: async () => {
        if (alarm) clearTimeout(alarm.timer);
        alarm = null;
      },
    },
    waitUntil: () => {},
  },
  {
    SETTLER_FEE_PAYER_KEY: bs58.encode(feePayer.secretKey),
    SETTLER_FEE_PAYER_ADDRESS: feePayer.publicKey.toBase58(),
    ECVRF_PROVER_SEED: proverSeed.toString('hex'),
    ECVRF_DEPLOYMENT_ID: DEPLOYMENT,
    ECVRF_PUBLIC_KEY: Buffer.from(publicKeyFromSeed(proverSeed)).toString('hex'),
    SOLANA_GENESIS_HASH: genesisHash,
    SOLANA_RPC_URLS: workerUrl,
    CHECK_RPC_URLS: '',
    RPC_NAMES: 'localnet',
    RPC_DAILY_REQUESTS: '10000',
    PRIORITY_FEE_MAX_LAMPORTS: '0',
    PRIORITY_FEE_DAILY_LAMPORTS: '0',
    REFUND_DRILL: `1:${refunded.publicKey.toBase58()}`,
    PROOF_PUBLIC_URL: web.url.href,
    CLOSE_TICKETS: 'all',
    ECVRF_CHECKS: bucket,
    ECVRF_PROOFS: bucket,
  },
);

const row = (ticket: string) =>
  host.sql
    .exec('SELECT * FROM jobs LEFT JOIN returns USING (ticket) WHERE ticket = ?', ticket)
    .toArray()[0] as Record<string, string | number | null> | undefined;
async function until(what: string, condition: () => boolean | Promise<boolean>) {
  for (const end = Date.now() + CASE_TIMEOUT_MS; Date.now() < end; await sleep(200))
    if (await condition()) return;
  throw new Error(`Timeout: ${what}. ${JSON.stringify(logs.slice(-10))}`);
}
const exists = async (address: PublicKey) => (await direct.getAccountInfo(address, 'finalized')) !== null;

type Case = {
  name: string;
  buyer: Keypair;
  expected: Record<string, number>;
  /** Runs once the outcome is final. */
  meanwhile?(ticket: PublicKey): Promise<void>;
};
const oneReturn = {
  getMultipleAccounts: 2,
  getBalance: 1,
  getGenesisHash: 1,
  getLatestBlockhash: 1,
  sendTransaction: 1,
};
const cases: Case[] = [
  { name: 'win, claimed and closed together', buyer: winner, expected: oneReturn },
  {
    name: 'win, claimed before',
    buyer: winner,
    expected: oneReturn,
    async meanwhile(ticket) {
      await sendFresh(direct, new Transaction().add(await claimTicketInstruction(direct, ticket)), admin);
    },
  },
  {
    name: 'win, claimed and closed by somebody else',
    buyer: winner,
    expected: { getMultipleAccounts: 1 },
    async meanwhile(ticket) {
      // The worker waits for the proof, so the other sender is first.
      webFails = true;
      const claim = await claimTicketInstruction(direct, ticket);
      const close = await closeEcvrfTicketInstruction(direct, ticket, winner.publicKey);
      await sendFresh(direct, new Transaction().add(claim), admin);
      await until('the other close', () =>
        sendFresh(direct, new Transaction().add(close), admin).then(
          () => true,
          () => false,
        ),
      );
      await until('the final close', async () => !(await exists(ticket)));
      webFails = false;
    },
  },
  // The drill stops the pool, so it is the last one.
  { name: 'refund', buyer: refunded, expected: oneReturn },
];

let different = false;
print('| case | requests | by method | settled after slots | deposit returned |');
print('| --- | --- | --- | --- | --- |');
try {
  // The daily scan runs before the first case, so it is in none of them.
  await pool.kick();
  await until('the scan', () => requests.some(({ lane }) => lane === 'return'));
  for (const { name, buyer, expected, meanwhile } of cases) {
    const from = requests.length;
    const { ticket, expiresAt, instructions } = await quotePurchase(direct, {
      buyer: buyer.publicKey,
      quoteKey,
      lamports: PRICE,
      seconds: 60,
    });
    const reserved = await pool.reserve({
      pool: poolAddress.toBase58(),
      requestId: randomBytes(16).toString('hex'),
      expiresAt,
    });
    if (reserved.state !== 'reserved') throw new Error(`Not reserved: ${JSON.stringify(reserved)}`);
    await sendFresh(direct, new Transaction().add(...instructions), buyer);
    const address = new PublicKey(ticket);
    const accounts = await direct.getMultipleAccountsInfo([address, ecvrfRecordAddress(address)]);
    const deposit = accounts.reduce((sum, account) => sum + account!.lamports, 0) - PRICE;
    await until('the outcome', () => !!row(ticket)?.outcome);
    await meanwhile?.(address);
    // Only the return moves the buyer's balance from here on, except for the principal of a refund.
    await until('the principal', () => name !== 'refund' || row(ticket)?.claim_state === 'done');
    const closedBefore = !(await exists(address));
    const before = await direct.getBalance(buyer.publicKey, 'finalized');
    await until('the return', () => row(ticket)?.closed === 1);
    const paid = (await direct.getBalance(buyer.publicKey, 'finalized')) - before;
    if ((await exists(address)) || (await exists(ecvrfRecordAddress(address)))) throw new Error('Still open');
    const used: Record<string, number> = {};
    for (const { lane, method } of requests.slice(from))
      if (lane === 'return') used[method] = (used[method] ?? 0) + 1;
    const total = Object.values(used).reduce((sum, n) => sum + n, 0);
    const same = Bun.deepEquals(used, expected);
    const returned = closedBefore ? 'before' : paid === deposit;
    different ||= !same || !returned;
    const job = JSON.parse(String(row(ticket)!.job)) as { purchase: { acceptedSlot: number } };
    const record = [...files].find(([key]) => key.startsWith('ecvrf-checks/') && key.includes(ticket));
    const settledSlot = record && (JSON.parse(record[1]) as { outcome: { slot: number } }).outcome.slot;
    const slots = settledSlot ? settledSlot - job.purchase.acceptedSlot : 'no record';
    const cells = [name, `${total}${same ? '' : ' (different)'}`, JSON.stringify(used), slots, returned];
    print(`| ${cells.join(' | ')} |`);
  }
} finally {
  await web.stop(true);
}
if (different) print(JSON.stringify(logs));
process.exit(different ? 1 : 0);
