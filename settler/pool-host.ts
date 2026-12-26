// Runs the worker's Durable Object in this process, against the fake chain and an in-memory bucket. Time
// moves only from alarm to alarm, so a day takes seconds and every request can be counted.
import { mock, setSystemTime } from 'bun:test';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import { poolAddress } from '../client/gacha.mjs';
import type { SettlerApi } from './api';
import type { PublicBucket } from './checks';
import { createFakeChain, recordedPurchase, recordedSeed, RpcRefusal, type Call } from './fake-chain';
import { openSqliteHost } from './sqlite-host';

const genesisHash = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const feePayer = Keypair.fromSeed(Buffer.alloc(32, 9));
const publicUrl = 'https://proofs.example/';
const RECONCILE_MS = 600_000;
const json = { 'content-type': 'application/json' };

export type Lane = 'purchase' | 'winner' | 'return';
export type LogLine = { code: string; [field: string]: unknown };

mock.module('cloudflare:workers', () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

export async function openPool(settings: Record<string, string> = {}, startedAt = Date.UTC(2026, 11, 24, 3)) {
  // Its types belong to the Workers runtime, which tsconfig.settler.json checks.
  const { PoolSettler } = (await import('./pool' as string)) as {
    PoolSettler: new (
      ctx: unknown,
      env: unknown,
    ) => SettlerApi & { kick(): Promise<void>; alarm(): Promise<void> };
  };
  let now = startedAt;
  setSystemTime(now);
  const chain = await createFakeChain(genesisHash);
  const host = openSqliteHost();
  const files = new Map<string, string>();
  /** The bucket that web serves to everyone. */
  const published = new Map<string, string>();
  const logs: LogLine[] = [];
  const requests: { lane: Lane; method: string; at: number }[] = [];
  let alarm: number | null = null;
  let work: Promise<unknown>[] = [];
  let vars = settings;

  const lanes = ['return', 'winner'] as const;
  /** The day and the count of a lane. The first count of a day can equal the last one of the day before. */
  const counterOf = (lane: (typeof lanes)[number]) =>
    JSON.stringify(
      host.sql.exec('SELECT name, value FROM numbers WHERE name GLOB ?', `${lane}Requests:*`).toArray(),
    );
  const counted = { winner: '[]', return: '[]' };
  /** Each lane counts a request right before it sends it. */
  function laneOf(): Lane {
    for (const lane of lanes) {
      const counter = counterOf(lane);
      if (counter === counted[lane]) continue;
      counted[lane] = counter;
      return lane;
    }
    return 'purchase';
  }

  const faults = {
    /** Replaces the answer of the RPC. */
    rpc: null as null | ((call: Call, lane: Lane) => Response | undefined | Promise<undefined>),
    put: null as null | ((key: string, body: string) => 'fail' | 'lose-reply' | undefined),
    get: null as null | ((key: string) => Response | undefined),
  };
  const openBucket = (files: Map<string, string>): PublicBucket => ({
    async put(key, body, { onlyIf }) {
      const fault = key.startsWith('ecvrf-proofs/') ? faults.put?.(key, body) : undefined;
      if (fault === 'fail') throw new Error('R2 is unavailable');
      if (onlyIf && files.has(key)) return null;
      files.set(key, body);
      if (fault === 'lose-reply') throw new Error('No reply');
      return {};
    },
    async get(key) {
      const body = files.get(key);
      return body === undefined ? null : { text: async () => body };
    },
  });
  const bucket = openBucket(files);
  const proofs = openBucket(published);

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(publicUrl)) {
      const key = url.slice(publicUrl.length);
      const body = published.get(key);
      const replaced = faults.get?.(key);
      if (replaced) return replaced;
      return body === undefined ? new Response(null, { status: 404 }) : new Response(body, { headers: json });
    }
    if (new Headers(init?.headers).get('upgrade')) return new Response('', { status: 404 });
    const call = JSON.parse(String(init?.body)) as Call;
    const lane = url.startsWith('https://settle.example') ? laneOf() : 'purchase';
    requests.push({ lane, method: call.method, at: now });
    const replaced = await faults.rpc?.(call, lane);
    if (replaced) return replaced;
    const result = await chain.answer(call).catch((error) => {
      if (error instanceof RpcRefusal) return error;
      throw error;
    });
    if (result instanceof RpcRefusal) {
      const { code, message } = result;
      return Response.json({ jsonrpc: '2.0', id: call.id, error: { code, message } });
    }
    if (result === undefined) return new Response('', { status: 504 });
    return Response.json({ jsonrpc: '2.0', id: call.id, result });
  }) as typeof fetch;
  const print = console.log;
  console.log = (line: unknown) => {
    if (typeof line === 'string' && line.startsWith('{"code"')) logs.push(JSON.parse(line) as LogLine);
    else print(line);
  };

  const start = () =>
    new PoolSettler(
      {
        storage: {
          ...host,
          getAlarm: async () => alarm,
          setAlarm: async (at: number) => void (alarm = at),
          deleteAlarm: async () => void (alarm = null),
        },
        waitUntil: (promise: Promise<unknown>) => void work.push(promise),
      },
      {
        SETTLER_FEE_PAYER_KEY: bs58.encode(feePayer.secretKey),
        SETTLER_FEE_PAYER_ADDRESS: feePayer.publicKey.toBase58(),
        ECVRF_PROVER_SEED: recordedSeed,
        ECVRF_DEPLOYMENT_ID: recordedPurchase.deployment,
        ECVRF_PUBLIC_KEY: recordedPurchase.publicKey,
        SOLANA_GENESIS_HASH: genesisHash,
        SOLANA_RPC_URLS: 'https://settle.example/',
        CHECK_RPC_URLS: '',
        RPC_NAMES: 'settle',
        RPC_DAILY_REQUESTS: '10000',
        PRIORITY_FEE_MAX_LAMPORTS: '0',
        PRIORITY_FEE_DAILY_LAMPORTS: '0',
        PROOF_PUBLIC_URL: publicUrl,
        ECVRF_CHECKS: bucket,
        ECVRF_PROOFS: proofs,
        ...vars,
      },
    );
  let pool = start();
  async function settle() {
    while (work.length) await Promise.all(work.splice(0));
  }
  function setTime(at: number) {
    now = at;
    setSystemTime(now);
  }
  let reconcileAt = now + RECONCILE_MS;
  let repeated = 0;

  const world = {
    chain,
    host,
    files,
    published,
    logs,
    requests,
    faults,
    now: () => now,
    alarm: () => alarm,
    settle,
    /** Lose the memory of the process, and optionally deploy other settings. */
    async restart(changes = vars) {
      vars = changes;
      work = [];
      pool = start();
      await pool.kick();
      await settle();
    },
    reserve: async (n = 1, seconds = 90) =>
      (
        await pool.reserve({
          pool: poolAddress.toBase58(),
          requestId: n.toString(16).padStart(32, '0'),
          expiresAt: Math.floor(now / 1_000) + seconds,
        })
      ).state,
    status: async () => pool.status(poolAddress.toBase58()),
    /** Run every alarm and every ten-minute cron until `done` or `ms` have passed. */
    async run(ms: number, done: () => boolean = () => false) {
      const end = now + ms;
      while (!done()) {
        const next = Math.min(alarm ?? Infinity, reconcileAt);
        if (next > end) {
          setTime(end);
          return done();
        }
        // An alarm that repeats without progress would never stop in the deployed worker either.
        if (next > now + 100) repeated = 0;
        else if (++repeated > 100) throw new Error('The alarm repeats without progress');
        setTime(Math.max(now + 50, next));
        if (now >= reconcileAt) {
          reconcileAt += RECONCILE_MS;
          await pool.kick();
        } else {
          alarm = null;
          await pool.alarm();
        }
        await settle();
      }
      return true;
    },
    row: () =>
      host.sql
        .exec('SELECT * FROM jobs LEFT JOIN returns USING (ticket) WHERE ticket = ?', recordedPurchase.ticket)
        .toArray()[0] as Record<string, string | number | null> | undefined,
    /** Pretend that the lane of the returns already made this many requests today. */
    spendReturns(requests: number) {
      host.sql.exec(
        'INSERT INTO numbers VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value',
        `returnRequests:${Math.floor(now / 86_400_000)}`,
        requests,
      );
      counted.return = counterOf('return');
    },
    count: (lane: Lane) => requests.filter((sent) => sent.lane === lane).length,
    /** Requests of a lane by method, from the `from`th one. */
    byMethod(lane: Lane, from = 0) {
      const counts: Record<string, number> = {};
      for (const { method } of requests.filter((sent) => sent.lane === lane).slice(from))
        counts[method] = (counts[method] ?? 0) + 1;
      return counts;
    },
    close() {
      globalThis.fetch = realFetch;
      console.log = print;
      setSystemTime();
    },
  };
  return world;
}
