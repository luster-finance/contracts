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
  readEcvrfDraw,
  readTransaction,
  restoreEcvrfProof,
  verifyEcvrfProof,
} from '../client/gacha.mjs';
import type { SettlerApi } from '../settler/api';
import type { PublicBucket } from '../settler/checks';
import { openSqliteHost } from '../settler/sqlite-host';
import { proofBody } from './ecvrf-proofs';
import { CLOSE_GRACE_SLOTS } from './ecvrf-settlement';
import { prepareLocalPool, quotePurchase } from './local-pool';
import { sendFresh } from './send-fresh';

const DEPLOYMENT = 'a1'.repeat(32);
const PRICE = 1_000_000;
/** The close needs 352 slots, or about 90 seconds, and the refund waits for 96 of them first. */
const CASE_TIMEOUT_MS = 300_000;
const json = { 'content-type': 'application/json' };

const [mode] = process.argv.slice(2);
if (mode !== undefined && mode !== 'version-1') throw new Error('Pass version-1 or nothing');
/** How the buyers and the other senders send. The transactions of the worker never have a version. */
const sending = { version1: mode === 'version-1' };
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
const counted = { winner: '[]', return: '[]' };
function laneOf() {
  for (const lane of ['return', 'winner'] as const) {
    // With the day in the name, because the first count of a day can equal the last one of the day before.
    const counter = JSON.stringify(
      host.sql.exec('SELECT name, value FROM numbers WHERE name GLOB ?', `${lane}Requests:*`).toArray(),
    );
    if (counter === counted[lane]) continue;
    counted[lane] = counter;
    return lane;
  }
  return 'purchase';
}
/** What each read of the accounts saw: the finalized slot, and the clock of the chain in Unix seconds. */
type Look = { at: number; slot: number; time: number };
const looks: Look[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  if (String(input) !== workerUrl) return realFetch(input, init);
  const lane = laneOf();
  const { method } = JSON.parse(String(init?.body)) as { method: string };
  requests.push({ lane, method });
  const at = Date.now();
  const response = await realFetch(input, init);
  if (lane === 'return' && method === 'getMultipleAccounts') {
    const { result } = (await response.clone().json()) as {
      result?: { context: { slot: number }; value: { data: [string, string] }[] };
    };
    if (result) {
      const clock = Buffer.from(result.value[0].data[0], 'base64');
      looks.push({ at, slot: result.context.slot, time: Number(clock.readBigInt64LE(32)) });
    }
  }
  return response;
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
// The worker looks for the newest transaction of the pool before it opens.
await sendFresh(
  direct,
  new Transaction().add(
    SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: poolAddress, lamports: 0 }),
  ),
  admin,
  sending,
);
async function newestVersion(address: PublicKey) {
  const [newest] = await direct.getSignaturesForAddress(address, { limit: 1 }, 'finalized');
  return (await readTransaction(direct, newest.signature))?.version;
}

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
  /** Without looks before the ticket could be closed, and without the check of the cluster. */
  expected: Record<string, number>;
  /** Runs once the outcome is final. */
  meanwhile?(ticket: PublicKey): Promise<void>;
};
const oneReturn = {
  getMultipleAccounts: 2,
  getBalance: 1,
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
      await sendFresh(
        direct,
        new Transaction().add(await claimTicketInstruction(direct, ticket)),
        admin,
        sending,
      );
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
      await sendFresh(direct, new Transaction().add(claim), admin, sending);
      await until('the other close', () =>
        sendFresh(direct, new Transaction().add(close), admin, sending).then(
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

/** The public proof of a closed ticket must follow from its transactions alone. */
async function checkClosedDraw(ticket: PublicKey, version: string | number) {
  const [, published] = [...files].find(
    ([key]) => key.startsWith('ecvrf-proofs/') && key.includes(`/${ticket}/`),
  )!;
  const proof = await restoreEcvrfProof(direct, { ticket });
  if (proofBody(proof) !== published) throw new Error('The restored proof differs from the public one');
  const { signature } = proof.admission;
  const { status } = await verifyEcvrfProof(direct, proof, { ticket, purchaseSignature: signature });
  if (status !== 'verified') throw new Error(`The proof is ${status}`);
  const { data } = await readEcvrfDraw(direct, { ticket });
  const purchase = await readTransaction(direct, signature);
  if (data.status !== proof.outcome.status || purchase?.version !== version)
    throw new Error(`Read ${data.status} from version ${purchase?.version}`);
  print(
    `${ticket}: ${status}, ${data.status}, purchase version ${version}, newest version ${await newestVersion(ticket)}`,
  );
}

/** The worker expects a slot to last this long, and a slower one makes it look early. */
const EXPECTED_SLOT_MS = 260;
const MOST_REQUESTS = 8;
let clusterChecks = 0;
let different = false;
print('| case | requests | early looks | by method | settled after slots | deposit returned |');
print('| --- | --- | --- | --- | --- | --- |');
try {
  // The daily scan runs before the first case, so it is in none of them.
  await pool.kick();
  await until('the scan', () => requests.some(({ lane }) => lane === 'return'));
  // The worker reads finalized accounts, and the pool and its balance were confirmed only a moment ago.
  const expectedVersion = sending.version1 ? 1 : 'legacy';
  await until('the newest transaction', async () => (await newestVersion(poolAddress)) === expectedVersion);
  await until('the open pool', async () => (await pool.status(poolAddress.toBase58())).state === 'open');
  for (const { name, buyer, expected, meanwhile } of cases) {
    const from = requests.length;
    const firstLook = looks.length;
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
    if (reserved.state !== 'reserved') throw new Error(`Not reserved: ${JSON.stringify([reserved, logs])}`);
    await sendFresh(direct, new Transaction().add(...instructions), buyer, sending);
    const address = new PublicKey(ticket);
    const accounts = await direct.getMultipleAccountsInfo([address, ecvrfRecordAddress(address)]);
    const deposit = accounts.reduce((sum, account) => sum + account!.lamports, 0) - PRICE;
    /** When the proof was saved, and when the worker expected to close the ticket. */
    let planned: { at: number; closeAt: number } | null = null;
    const watch = setInterval(() => {
      const closeAt = Number(row(ticket)?.close_at ?? 0);
      if (!planned && closeAt) planned = { at: Date.now(), closeAt };
    }, 50);
    await until('the outcome', () => !!row(ticket)?.outcome);
    await meanwhile?.(address);
    // Only the return moves the buyer's balance from here on, except for the principal of a refund.
    await until('the principal', () => name !== 'refund' || row(ticket)?.claim_state === 'done');
    const closedBefore = !(await exists(address));
    const before = await direct.getBalance(buyer.publicKey, 'finalized');
    await until('the return', () => row(ticket)?.closed === 1);
    const paid = (await direct.getBalance(buyer.publicKey, 'finalized')) - before;
    if ((await exists(address)) || (await exists(ecvrfRecordAddress(address)))) throw new Error('Still open');
    clearInterval(watch);
    await checkClosedDraw(address, expectedVersion);
    const job = JSON.parse(String(row(ticket)!.job)) as {
      purchase: { acceptedSlot: number; deadlineSlot: number };
    };
    const closable = job.purchase.deadlineSlot + CLOSE_GRACE_SLOTS + 1;
    const used: Record<string, number> = {};
    for (const { lane, method } of requests.slice(from))
      if (lane === 'return') used[method] = (used[method] ?? 0) + 1;
    const total = Object.values(used).reduce((sum, n) => sum + n, 0);
    // Each early look is explained by slots that are slower than expected, or by a late clock of the chain.
    const { at, closeAt } = planned!;
    let last = { at, slot: closable - (closeAt - at) / EXPECTED_SLOT_MS };
    let early = 0;
    let explained = true;
    for (const look of looks.slice(firstLook)) {
      const tooSoon = look.slot < closable;
      const waitsForClock = look.time <= expiresAt;
      if (!tooSoon && !waitsForClock) break;
      const slotMs = (look.at - last.at) / (look.slot - last.slot);
      const clockLate = look.at / 1_000 - look.time;
      early++;
      explained &&= tooSoon ? slotMs > EXPECTED_SLOT_MS : clockLate > 0;
      print(
        `${name}: early look ${early}, ${closable - look.slot} slots and ${expiresAt - look.time} s left, ${slotMs.toFixed(0)} ms per slot, clock ${clockLate.toFixed(1)} s late`,
      );
      last = look;
    }
    const { getGenesisHash = 0, ...others } = used;
    clusterChecks += getGenesisHash;
    others.getMultipleAccounts -= early;
    const same =
      Bun.deepEquals(others, expected) && clusterChecks <= 1 && explained && total <= MOST_REQUESTS;
    const returned = closedBefore ? 'before' : paid === deposit;
    different ||= !same || !returned;
    const record = [...files].find(([key]) => key.startsWith('ecvrf-checks/') && key.includes(ticket));
    const settledSlot = record && (JSON.parse(record[1]) as { outcome: { slot: number } }).outcome.slot;
    const slots = settledSlot ? settledSlot - job.purchase.acceptedSlot : 'no record';
    const cells = [
      name,
      `${total}${same ? '' : ' (different)'}`,
      early,
      JSON.stringify(used),
      slots,
      returned,
    ];
    print(`| ${cells.join(' | ')} |`);
  }
} finally {
  await web.stop(true);
}
if (different) print(JSON.stringify(logs));
process.exit(different ? 1 : 0);
