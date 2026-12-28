// Shared setup of the *.harness.ts files, which run the bundled worker in workerd.
import { setTimeout as sleep } from 'node:timers/promises';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
// Wrangler uses Miniflare's response type to carry the WebSocket into workerd.
import { Response as SocketResponse, WebSocketPair } from 'miniflare';
import { createTestHarness, type TestHarnessOptions } from 'wrangler';
import { gachaProgram, poolAddress } from '../client/gacha.mjs';
import { createFakeChain, recordedPurchase, recordedSeed, type Call } from './fake-chain.ts';

export const pool = poolAddress.toBase58();
export const genesisHash = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
/** Web's address of the public proofs. */
export const proofUrl = 'https://proofs.example/';
const feePayer = Keypair.fromSeed(Buffer.alloc(32, 9));
export const secrets = {
  SETTLER_FEE_PAYER_KEY: bs58.encode(feePayer.secretKey),
  ECVRF_PROVER_SEED: recordedSeed,
  SOLANA_RPC_URLS: 'https://settle.example/',
};
const vars = {
  ECVRF_DEPLOYMENT_ID: recordedPurchase.deployment,
  ECVRF_PUBLIC_KEY: recordedPurchase.publicKey,
  SETTLER_FEE_PAYER_ADDRESS: feePayer.publicKey.toBase58(),
  CHECK_RPC_URLS: 'https://check.example/',
  RPC_NAMES: 'settle check',
  PROOF_PUBLIC_URL: '',
  // The deployed file has other values.
  RESUME_STOP: '',
  CLOSE_TICKETS: 'off',
  CLOSE_TICKET_PURCHASES: '',
};

/** Return a response to replace the chain's answer. */
type Intercept = (request: Request, call: Call) => Promise<Response | void> | Response | void;

/** One test file runs one worker, because every purchase uses the same recorded ticket. */
export async function startHarness(changes: Record<string, string> = {}) {
  const chain = await createFakeChain(genesisHash);
  const calls: { host: string; method: string }[] = [];
  const poolReads: number[] = [];
  let intercept: Intercept = () => {};
  let webFails: (() => Response) | null = null;
  let upgrade: (request: Request) => Response = () => new Response('', { status: 404 });
  const realFetch = globalThis.fetch;
  // The worker's outbound requests arrive at the global `fetch` of this process.
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init);
    const { hostname } = new URL(request.url);
    if (hostname === '127.0.0.1' || hostname === 'localhost') return realFetch(input, init);
    if (request.headers.get('upgrade') === 'websocket') return upgrade(request);
    if (request.url.startsWith(proofUrl))
      return webFails?.() ?? serveProof(request.url.slice(proofUrl.length));
    const call = (await request.clone().json()) as Call;
    calls.push({ host: hostname, method: call.method });
    const replaced = await intercept(request, call);
    if (replaced) return replaced;
    const result = await chain.answer(call);
    if (result === undefined) return new Response('', { status: 504 });
    const response = Response.json({ jsonrpc: '2.0', id: call.id, result });
    if (call.method === 'getAccountInfo' && call.params?.[0] === pool) poolReads.push(Date.now());
    return response;
  }) as typeof fetch;

  const options = (
    changes: Record<string, string> = {},
    stored: Partial<typeof secrets> = {},
  ): TestHarnessOptions => ({
    root: import.meta.dirname,
    workers: [
      {
        config: {
          name: 'web',
          main: 'harness-web.ts',
          compatibility_date: '2026-12-07',
          services: [{ binding: 'SETTLER', service: 'luster-settler', entrypoint: 'SettlerEntrypoint' }],
        },
      },
      { configPath: 'wrangler.jsonc', vars: { ...vars, ...changes }, secrets: { ...secrets, ...stored } },
    ],
  });
  const server = createTestHarness(options(changes));
  const settler = () => server.getWorker('luster-settler');
  const instance = { name: pool };
  const env = async () =>
    (await settler().getEnv()) as unknown as Record<'ECVRF_CHECKS' | 'ECVRF_PROOFS', R2Like>;
  /** What web's route answers. */
  async function serveProof(key: string) {
    const object = await (await env()).ECVRF_PROOFS.get(key);
    if (!object) return new Response(null, { status: 404 });
    return new Response(await object.text(), { headers: { 'content-type': 'application/json' } });
  }

  return {
    server,
    chain,
    calls,
    poolReads,
    intercept: (next: Intercept) => void (intercept = next),
    /** Answer the WebSocket connections of the worker. Without it they are refused. */
    onUpgrade: (next: typeof upgrade) => void (upgrade = next),
    listen: () => server.listen(),
    /** Deploy with other settings. */
    deploy: (changes: Record<string, string> = {}, stored: Partial<typeof secrets> = {}) =>
      server.update(options(changes, stored)),
    async close() {
      await server.close();
      globalThis.fetch = realFetch;
    },
    async call(method: 'status' | 'reserve', argument: unknown) {
      const response = await server.fetch('/', { method: 'POST', body: JSON.stringify([method, argument]) });
      return (await response.json()) as { state: string; reason?: string; expiresAt?: number };
    },
    kick: () => settler().scheduled({ cron: '*/10 * * * *', scheduledTime: new Date() }),
    evict: () => settler().evictDurableObject('PoolSettler', instance),
    storage: () => settler().getDurableObjectStorage('PoolSettler', instance),
    logged: () => JSON.stringify(server.getLogs()),
    events: () => server.getLogs().map(({ message }) => String(message)),
    bucket: async () => (await env()).ECVRF_CHECKS,
    proofs: async () => (await env()).ECVRF_PROOFS,
    /** Replace the answer of web's route, or end that with null. */
    failWeb: (answer: typeof webFails) => void (webFails = answer),
    /** A public JSON file, or null. */
    async file(kind: 'ecvrf-checks' | 'settler-state', name: string) {
      const key = `${kind}/${genesisHash}/${gachaProgram.toBase58()}/${name}.json`;
      const object = await (await this.bucket()).get(key);
      return object ? (JSON.parse(await object.text()) as Record<string, never>) : null;
    },
  };
}
type R2Like = Parameters<typeof import('./checks.ts').recordPublisher>[0];

export function mockFeed(harness: Awaited<ReturnType<typeof startHarness>>) {
  const upgrades: { url: string; token: string | null; subscriptions: string[] }[] = [];
  let socket: { send(message: string): void; close(): void } | null = null;
  let slot = 0;
  harness.onUpgrade((request) => {
    const subscriptions: string[] = [];
    upgrades.push({ url: request.url, token: request.headers.get('x-token'), subscriptions });
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    server.addEventListener('message', ({ data }) => {
      const { id, method } = JSON.parse(String(data)) as { id: number; method: string };
      subscriptions.push(method);
      server.send(JSON.stringify({ jsonrpc: '2.0', id, result: id }));
    });
    server.addEventListener('close', () => {
      if (socket === server) socket = null;
    });
    socket = server;
    return new SocketResponse(null, { status: 101, webSocket: client }) as unknown as Response;
  });

  function connected() {
    if (!socket) throw new Error('The feed is disconnected');
    return socket;
  }
  function notify(method: string, result: object) {
    connected().send(JSON.stringify({ jsonrpc: '2.0', method, params: { result } }));
  }
  const ticking = setInterval(() => {
    if (socket) notify('slotNotification', { slot: ++slot });
  }, 250);
  return {
    upgrades,
    async reserve(n: number) {
      const now = Date.now();
      const input = reservation(n, now);
      const day = Math.floor(now / 86_400_000);
      const storage = await harness.storage();
      // Keep the feed fixture in the same read budget across midnight. Daily cleanup can still remove past days.
      await storage.exec(`
        DROP TRIGGER IF EXISTS keep_feed_budget;
        CREATE TRIGGER keep_feed_budget BEFORE DELETE ON numbers
          WHEN OLD.name = 'watchReads:${day + 1}'
          BEGIN SELECT RAISE(IGNORE); END;
        INSERT OR IGNORE INTO numbers VALUES ('watchReads:${day}', 9000), ('watchReads:${day + 1}', 9000);
      `);
      return harness.call('reserve', input);
    },
    disconnect() {
      const previous = connected();
      socket = null;
      previous.close();
    },
    stop: () => clearInterval(ticking),
    logs: (logs: string[]) => notify('logsNotification', { value: { err: null, logs } }),
    account(queue: number, settled: number) {
      // The subscription requests the slice from the settled count through the queue length.
      const data = Buffer.alloc(53);
      data[0] = settled;
      data.writeUInt32LE(queue, data.length - 4);
      notify('accountNotification', { value: { data: [data.toString('base64'), 'base64'] } });
    },
  };
}

export const reservation = (n: number, now = Date.now()) => ({
  pool,
  requestId: n.toString(16).padStart(32, '0'),
  expiresAt: Math.floor(now / 1_000) + 90,
});

export async function until(condition: () => boolean | Promise<boolean>, ms: number) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await condition()) return true;
  return false;
}
