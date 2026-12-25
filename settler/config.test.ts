import { expect, test } from 'bun:test';
import { publicKeyFromSeed, verifyVRF } from '@collectorcrypt/ecvrf';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import clusters from '../client/clusters.json';
import { ecvrfInput } from '../client/gacha.mjs';
import { proofPublisher, recordPublisher, stateKey, stateWriter, type PublicBucket } from './checks';
import { ConfigError, readClosing, readConfig, readProverCheck, type Settings } from './config';
import { parseRpcEndpoint } from './rpc-endpoint';
import { createProverCheck, proverCheckMessage, verifyProverCheck } from './prover-check';

const feePayer = Keypair.fromSeed(Buffer.alloc(32, 9));
const proverSeed = Buffer.alloc(32, 79);
const publicKey = Buffer.from(publicKeyFromSeed(proverSeed)).toString('hex');
const devnet = clusters.devnet.genesisHash;
const mainnet = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const buyer = feePayer.publicKey.toBase58();
const env: Settings = {
  SETTLER_FEE_PAYER_KEY: bs58.encode(feePayer.secretKey),
  ECVRF_PROVER_SEED: proverSeed.toString('hex'),
  SOLANA_RPC_URLS: 'https://api.devnet.solana.com',
  SETTLER_FEE_PAYER_ADDRESS: feePayer.publicKey.toBase58(),
  ECVRF_PUBLIC_KEY: publicKey,
  ECVRF_DEPLOYMENT_ID: 'a1'.repeat(32),
  SOLANA_GENESIS_HASH: devnet,
  RPC_NAMES: 'solana-public',
  RPC_DAILY_REQUESTS: '5000',
  PRIORITY_FEE_MAX_LAMPORTS: '0',
  PRIORITY_FEE_DAILY_LAMPORTS: '0',
};
/** The setting that is refused, and whether refunds stop with it. */
function failing(changes: Settings) {
  const hidden = (text: string) => {
    for (const value of Object.values(changes))
      if (value && value.length > 3) expect(text).not.toContain(value);
  };
  try {
    const { issues } = readConfig({ ...env, ...changes });
    hidden(issues.join());
    return issues[0] ?? null;
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    hidden(Bun.inspect(error));
    return error.setting;
  }
}

test('one pasted public URL is enough, and later URLs need a name each', () => {
  const config = readConfig(env);
  expect(config.sources).toEqual([
    { url: 'https://api.devnet.solana.com/', headers: {}, name: 'solana-public' },
  ]);
  expect(config.priorityFee).toEqual({ unitPrice: 0, unitLimit: 200_000, maxLamports: 0, dailyLamports: 0 });
  expect(config).toMatchObject({ manualStop: false, drill: null, resumeStop: '' });
  const two = readConfig({
    ...env,
    SOLANA_RPC_URLS: ' https://a.example/?api-key=x\n',
    CHECK_RPC_URLS: 'https://b.example',
    RPC_NAMES: 'helius onfinality',
  });
  expect(two.sources.map(({ name }) => name)).toEqual(['helius', 'onfinality']);
});

test('a priority fee that the balance condition does not cover refuses reservations and settlements', () => {
  const fee = (price: string, max: string) =>
    failing({
      PRIORITY_FEE_UNIT_PRICE: price,
      PRIORITY_FEE_UNIT_LIMIT: '100000',
      PRIORITY_FEE_MAX_LAMPORTS: max,
      PRIORITY_FEE_DAILY_LAMPORTS: '9000',
    });
  expect(fee('0', '0')).toBeNull();
  // Without a price nothing is added, so the limit alone does not matter.
  expect(fee('0', '5000')).toBeNull();
  expect(fee('10', '0')).toBe('PRIORITY_FEE_UNIT_PRICE');
  expect(fee('10', '1')).toBe('PRIORITY_FEE_MAX_LAMPORTS');
});

test('a QuickNode key moves to a header, and other URLs stay as they are', () => {
  const key = 'f4k3aaaa0000bbbb1111cccc';
  for (const path of [key, `${key}/`])
    expect(parseRpcEndpoint(`https://name.solana-devnet.quiknode.pro/${path}`)).toEqual({
      url: 'https://name.solana-devnet.quiknode.pro/',
      headers: { 'x-token': key },
    });
  for (const url of [
    'https://name.solana-devnet.quiknode.pro/',
    `https://devnet.helius-rpc.com/?api-key=${key}`,
    'https://solana-devnet.api.onfinality.io/public',
    'https://rpc.example/solana_devnet/rpc',
    // The provider is the end of the host name, not a part of it.
    'https://quiknode.pro.example/',
  ])
    expect(parseRpcEndpoint(url)).toEqual({ url, headers: {} });
});

test('a key in any other path, and any unclear URL, is refused without being shown', () => {
  const key = 'f4k3aaaa0000bbbb1111cccc';
  for (const url of [
    `https://solana-devnet.g.alchemy.com/rpc/${key}`,
    `https://rpc.example/${key}`,
    'https://rpc.example/ab12cd34',
    `https://quiknode.pro.example/${key}`,
    `https://name.quiknode.pro/extra/${key}`,
    `https://name.quiknode.pro/${key}?x=1`,
    'https://name.quiknode.pro/%ZZ',
    'https://name.quiknode.pro/%0Aabc',
    `http://name.quiknode.pro/${key}`,
    `https://user:${key}@rpc.example/`,
    `https://rpc.example/#${key}`,
  ]) {
    expect(() => parseRpcEndpoint(url)).toThrow('Unsupported RPC URL');
    expect(failing({ SOLANA_RPC_URLS: url })).toBe('SOLANA_RPC_URLS');
  }
});

test('the fee payer key is read as base58 or as a keypair file', () => {
  const file = JSON.stringify([...feePayer.secretKey]);
  expect(readConfig({ ...env, SETTLER_FEE_PAYER_KEY: file }).feePayer.publicKey).toEqual(feePayer.publicKey);
});

test('a missing or wrong setting is named without its value', () => {
  for (const name of Object.keys(env)) expect(failing({ [name]: '' })).toBe(name);
  expect(failing({ ECVRF_PROVER_SEED: 'secret-seed-value' })).toBe('ECVRF_PROVER_SEED');
  expect(failing({ SETTLER_FEE_PAYER_KEY: '[1,2,3,4,5]' })).toBe('SETTLER_FEE_PAYER_KEY');
  expect(failing({ SETTLER_FEE_PAYER_ADDRESS: publicKey })).toBe('SETTLER_FEE_PAYER_ADDRESS');
  expect(failing({ ECVRF_PUBLIC_KEY: 'ab'.repeat(32) })).toBe('ECVRF_PUBLIC_KEY');
  expect(failing({ SOLANA_RPC_URLS: 'http://rpc.example/?api-key=x' })).toBe('SOLANA_RPC_URLS');
  expect(failing({ SOLANA_RPC_URLS: 'https://user:pass@rpc.example' })).toBe('SOLANA_RPC_URLS');
  expect(failing({ SOLANA_RPC_URLS: 'not a url' })).toBe('SOLANA_RPC_URLS');
  expect(failing({ CHECK_RPC_URLS: 'https://b.example' })).toBe('RPC_NAMES');
  expect(failing({ CHECK_RPC_URLS: env.SOLANA_RPC_URLS })).toBe('CHECK_RPC_URLS');
  expect(failing({ RPC_NAMES: 'https://rpc.example' })).toBe('RPC_NAMES');
  expect(failing({ PRIORITY_FEE_UNIT_PRICE: '-1' })).toBe('PRIORITY_FEE_UNIT_PRICE');
  expect(failing({ MANUAL_STOP: 'yes' })).toBe('MANUAL_STOP');
});

test('a refund drill is refused outside Devnet and a local validator', () => {
  const drill = { REFUND_DRILL: `3:${buyer}` };
  expect(readConfig({ ...env, ...drill }).drill).toEqual({ number: 3, buyer });
  const local = { SOLANA_GENESIS_HASH: buyer, SOLANA_RPC_URLS: 'http://127.0.0.1:8899' };
  expect(readConfig({ ...env, ...drill, ...local }).drill).toEqual({ number: 3, buyer });
  for (const genesis of [mainnet, clusters.testnet.genesisHash, buyer])
    expect(failing({ ...drill, SOLANA_GENESIS_HASH: genesis })).toBe('REFUND_DRILL');
  // A local URL does not turn a public cluster into a local one.
  expect(failing({ ...drill, ...local, SOLANA_GENESIS_HASH: mainnet })).toBe('REFUND_DRILL');
  for (const value of [buyer, `0:${buyer}`, '3:', '3:not-an-address', `3:${buyer}:4`])
    expect(failing({ REFUND_DRILL: value })).toBe('REFUND_DRILL');
  // Without the setting, every cluster starts.
  expect(readConfig({ ...env, SOLANA_GENESIS_HASH: mainnet }).drill).toBeNull();
});

test('the prover check proves its number for the stored seed only', () => {
  const { number, proof, ...shown } = createProverCheck(proverSeed, '12');
  expect(shown.publicKey).toBe(publicKey);
  expect(verifyProverCheck(publicKey, number, proof)).toBe(true);
  expect(verifyProverCheck(publicKey, '13', proof)).toBe(false);
  const other = Buffer.from(publicKeyFromSeed(Buffer.alloc(32, 1))).toString('hex');
  expect(verifyProverCheck(other, number, proof)).toBe(false);
  for (const wrong of ['', 'zz', proof.slice(2), `${proof}00`])
    expect(verifyProverCheck(publicKey, number, wrong)).toBe(false);
  expect(readProverCheck({})).toBeNull();
  expect(readProverCheck({ PROVER_CHECK: '12' })).toBe('12');
  for (const value of ['0', '-1', 'ab'.repeat(32), '1 2'])
    expect(() => readProverCheck({ PROVER_CHECK: value })).toThrow(ConfigError);
});

test('no check message can be the input of a draw', () => {
  const input = ecvrfInput('ab'.repeat(32), 'cd'.repeat(32));
  expect(input).toHaveLength(32);
  for (const number of ['1', '9999999999999999'])
    expect(proverCheckMessage(number).length).toBeGreaterThan(input.length);
  // Neither the hash itself nor its hexadecimal form is a valid number.
  expect(() => proverCheckMessage(input.toString('hex'))).toThrow();
  const { proof } = createProverCheck(proverSeed, '1');
  expect(verifyVRF(Buffer.from(publicKey, 'hex'), input, Buffer.from(proof, 'hex'))).toBe(false);
});

test('a record is created once and the state file is replaced', async () => {
  const files = new Map<string, string>();
  const bucket: PublicBucket = {
    async put(key, body, { onlyIf }) {
      if (onlyIf?.get('if-none-match') === '*' && files.has(key)) return null;
      files.set(key, body);
      return {};
    },
    async get(key) {
      const body = files.get(key);
      return body === undefined ? null : { text: async () => body };
    },
  };
  const publish = recordPublisher(bucket);
  expect([await publish('a', '1'), await publish('a', '1'), await publish('a', '2')]).toEqual([
    'stored',
    'same',
    'different',
  ]);
  expect(files.get('a')).toBe('1');
  const key = stateKey('genesis', 'program', 'pool');
  expect(key.startsWith('ecvrf-checks/')).toBe(false);
  const write = stateWriter(bucket, key);
  const state = {
    format: 'settler-state-1',
    pool: 'pool',
    manualStopSince: null,
    requestLimitSince: null,
  } as const;
  await write({ ...state, stops: [], state: 'open', writtenAt: 1 });
  await write({ ...state, stops: [], state: 'open', writtenAt: 2 });
  expect(JSON.parse(files.get(key)!).writtenAt).toBe(2);
});

test('only the fee payer, the settling RPC and the genesis hash stop refunds', () => {
  const required = ['SETTLER_FEE_PAYER_KEY', 'SOLANA_RPC_URLS', 'SOLANA_GENESIS_HASH'];
  for (const name of Object.keys(env)) {
    const read = () => readConfig({ ...env, [name]: '' });
    if (required.includes(name)) expect(read).toThrow(ConfigError);
    else expect(read().issues).toEqual([name]);
  }
  const broken = readConfig({
    SETTLER_FEE_PAYER_KEY: env.SETTLER_FEE_PAYER_KEY,
    SOLANA_RPC_URLS: env.SOLANA_RPC_URLS,
    SOLANA_GENESIS_HASH: env.SOLANA_GENESIS_HASH,
    MANUAL_STOP: 'yes',
    REFUND_DRILL: 'first buyer',
    CHECK_RPC_URLS: 'https://rpc.example/f4k3aaaa0000bbbb1111cccc',
  });
  expect(broken).toMatchObject({ proverSeed: null, deployment: null, manualStop: null, drill: null });
  expect(broken.sources.map(({ name }) => name)).toEqual(['rpc-1']);
  expect(broken.issues.toSorted()).toEqual([
    'CHECK_RPC_URLS',
    'ECVRF_DEPLOYMENT_ID',
    'ECVRF_PROVER_SEED',
    'MANUAL_STOP',
    'PRIORITY_FEE_MAX_LAMPORTS',
    'REFUND_DRILL',
    'RPC_DAILY_REQUESTS',
    'RPC_NAMES',
    'SETTLER_FEE_PAYER_ADDRESS',
  ]);
});

test('the fingerprint changes with what a saved read depends on, and with nothing else', () => {
  const of = (changes: Record<string, string>) => readConfig({ ...env, ...changes }).fingerprint;
  const same = of({});
  expect(Number.isSafeInteger(same)).toBe(true);
  expect(of({ RESUME_STOP: '5', RPC_DAILY_REQUESTS: '7' })).toBe(same);
  const changed = [
    of({ SOLANA_RPC_URLS: 'https://other.example/?api-key=1' }),
    of({ SOLANA_RPC_URLS: 'https://other.example/?api-key=2' }),
    of({ ECVRF_DEPLOYMENT_ID: '77'.repeat(32) }),
    of({ SOLANA_GENESIS_HASH: mainnet }),
  ];
  expect(new Set([same, ...changed]).size).toBe(5);
});

test('a drill on another cluster is off and refuses reservations', () => {
  const config = readConfig({ ...env, SOLANA_GENESIS_HASH: mainnet, REFUND_DRILL: `3:${buyer}` });
  expect([config.drill, config.issues]).toEqual([null, ['REFUND_DRILL']]);
});

test('a write that a bucket lock refuses is compared with the stored record', async () => {
  const locked = (existing: string | null): PublicBucket => ({
    async put() {
      throw new Error('ObjectLockedByBucketPolicy');
    },
    get: async () => (existing === null ? null : { text: async () => existing }),
  });
  expect(await recordPublisher(locked('1'))('a', '1')).toBe('same');
  expect(await recordPublisher(locked('2'))('a', '1')).toBe('different');
  await expect(recordPublisher(locked(null))('a', '1')).rejects.toThrow('ObjectLockedByBucketPolicy');
});

const signature = (byte: number) => bs58.encode(Buffer.alloc(64, byte));
const PROOF_PUBLIC_URL = 'https://web.example/';

test('the returns are off without a setting, and each stage needs the public address of the proofs', () => {
  expect(readClosing({})).toEqual({ closing: { mode: 'off' }, proofUrl: null, issues: [] });
  expect(readClosing({ PROOF_PUBLIC_URL: 'https://web.example' })).toEqual({
    closing: { mode: 'off' },
    proofUrl: PROOF_PUBLIC_URL,
    issues: [],
  });
  expect(readClosing({ PROOF_PUBLIC_URL, CLOSE_TICKETS: 'all' }).closing).toEqual({ mode: 'all' });
  const purchases = [signature(1), signature(2)];
  expect(
    readClosing({
      PROOF_PUBLIC_URL,
      CLOSE_TICKETS: 'allowlist',
      CLOSE_TICKET_PURCHASES: purchases.join(', '),
    }),
  ).toEqual({ closing: { mode: 'allowlist', purchases }, proofUrl: PROOF_PUBLIC_URL, issues: [] });
});

test('the settings that are deployed publish the proofs on the site of web and return every deposit', async () => {
  const file = Bun.file(new URL('wrangler.jsonc', import.meta.url));
  const { vars } = Bun.JSONC.parse(await file.text()) as { vars: Settings };
  expect(readClosing(vars)).toEqual({
    closing: { mode: 'all' },
    proofUrl: 'https://testnet.luster.finance/',
    issues: [],
  });
});

test.each<[Settings, string]>([
  [{ CLOSE_TICKETS: 'all' }, 'CLOSE_TICKETS'],
  [{ CLOSE_TICKETS: 'ALL', PROOF_PUBLIC_URL }, 'CLOSE_TICKETS'],
  [{ CLOSE_TICKETS: 'allowlist', PROOF_PUBLIC_URL }, 'CLOSE_TICKET_PURCHASES'],
  [
    { CLOSE_TICKETS: 'allowlist', PROOF_PUBLIC_URL, CLOSE_TICKET_PURCHASES: `${signature(1)} ${buyer}` },
    'CLOSE_TICKET_PURCHASES',
  ],
  [{ PROOF_PUBLIC_URL: 'http://web.example/' }, 'PROOF_PUBLIC_URL'],
  [{ PROOF_PUBLIC_URL: 'https://name:word@web.example/' }, 'PROOF_PUBLIC_URL'],
  [{ PROOF_PUBLIC_URL: 'https://web.example/?key=1' }, 'PROOF_PUBLIC_URL'],
])('a wrong setting of the returns %j turns them off and stops no purchase', (changes, setting) => {
  const { closing, issues } = readClosing(changes);
  expect([closing.mode, issues]).toEqual(['off', [setting]]);
  expect(readConfig({ ...env, ...changes }).issues).toEqual([]);
});

const json = (body: string, type = 'application/json') =>
  new Response(body, { headers: { 'content-type': type } });
const moved = () => Response.redirect('https://other.example/', 302);

test.each<[string, 'ok' | 'fails' | 'lost' | 'other', () => Response | Error, string | null]>([
  ['the same file', 'ok', () => json('proof'), null],
  ['the same file with a charset', 'ok', () => json('proof', 'application/json; charset=utf-8'), null],
  ['the same file after a lost reply', 'lost', () => json('proof'), null],
  ['an outage of the bucket', 'fails', () => new Response(null, { status: 404 }), 'store'],
  ['no answer', 'ok', () => new Error('timeout'), 'read'],
  ['a missing file', 'ok', () => new Response(null, { status: 404 }), 'read'],
  ['an error with the same body', 'ok', () => new Response('proof', { status: 500 }), 'read'],
  ['a page with status 200', 'ok', () => json('<!DOCTYPE html>', 'text/html'), 'read'],
  ['a page that holds the same text', 'ok', () => json('proof', 'text/html'), 'read'],
  ['a redirect', 'ok', moved, 'read'],
  ['another public file', 'ok', () => json('changed'), 'different'],
  ['another stored file', 'other', () => json('proof'), 'different'],
])('publishing a proof with %s', async (_, write, answer, expected) => {
  let stored: string | null = write === 'other' ? 'changed' : null;
  const bucket: PublicBucket = {
    async put(_key, body) {
      if (write === 'fails') throw new Error('R2 is unavailable');
      if (stored !== null) return null;
      stored = body;
      if (write === 'lost') throw new Error('No reply');
      return {};
    },
    get: async () => (stored === null ? null : { text: async () => stored! }),
  };
  const asked: { url: string; init?: RequestInit }[] = [];
  const get = (async (url: string, init?: RequestInit) => {
    asked.push({ url, init });
    const response = answer();
    if (response instanceof Error) throw response;
    return response;
  }) as typeof fetch;
  expect(await proofPublisher(bucket, PROOF_PUBLIC_URL, get)('ecvrf-proofs/a.json', 'proof')).toBe(
    expected as never,
  );
  for (const { url, init } of asked) {
    expect(url).toBe('https://web.example/ecvrf-proofs/a.json');
    // As a buyer reads it: without credentials, not from a cache, and at this address only.
    expect(init).toMatchObject({ redirect: 'error', cache: 'no-store' });
    expect(init!.headers).toBeUndefined();
  }
});
