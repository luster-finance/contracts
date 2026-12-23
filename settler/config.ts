import { publicKeyFromSeed } from '@collectorcrypt/ecvrf';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import clusters from '../client/clusters.json';

/** Clusters on which a settlement must never be withheld on purpose. */
const publicClusters = new Set([
  '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  clusters.testnet.genesisHash,
]);

/** A wrong setting. The message names the setting and never contains its value. */
export class ConfigError extends Error {
  readonly setting: string;
  constructor(setting: string) {
    super(`Invalid setting ${setting}`);
    this.setting = setting;
  }
}

export type Settings = Partial<Record<string, string>>;

function check<T>(setting: string, read: () => T): T {
  try {
    return read();
  } catch {
    throw new ConfigError(setting);
  }
}

function require(condition: unknown): asserts condition {
  if (!condition) throw new Error();
}

export function readProverSeed(env: Settings) {
  return check('ECVRF_PROVER_SEED', () => {
    const value = (env.ECVRF_PROVER_SEED ?? '').trim();
    require(/^[0-9a-f]{64}$/.test(value));
    return Buffer.from(value, 'hex');
  });
}

/** The check runs before the pool or its public key exists, so it depends on no other setting. */
export function readProverCheck(env: Settings) {
  const number = (env.PROVER_CHECK ?? '').trim();
  if (!number) return null;
  return check('PROVER_CHECK', () => {
    require(/^[1-9][0-9]{0,15}$/.test(number));
    return number;
  });
}

function readUrls(value: string | undefined) {
  const urls = (value ?? '').split(/\s+/).filter(Boolean);
  for (const url of urls) {
    const { protocol, hostname, username, password } = new URL(url);
    const local = hostname === '127.0.0.1' || hostname === 'localhost';
    require(protocol === 'https:' || (protocol === 'http:' && local));
    // Redaction removes the query of a URL and leaves its user name and password.
    require(!username && !password);
  }
  return urls;
}

const isLocal = (url: string) => ['127.0.0.1', 'localhost'].includes(new URL(url).hostname);

/** `<number>:<buyer>`. The first new purchase of this buyer is refunded instead of settled. */
function readDrill(env: Settings, genesisHash: string, settleUrl: string) {
  const value = (env.REFUND_DRILL ?? '').trim();
  if (!value) return null;
  return check('REFUND_DRILL', () => {
    const [, number, buyer] = /^([1-9][0-9]{0,8}):([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(value) ?? [];
    require(number && bs58.decode(buyer).length === 32);
    require(!publicClusters.has(genesisHash));
    require(genesisHash === clusters.devnet.genesisHash || isLocal(settleUrl));
    return { number: Number(number), buyer };
  });
}

function count(env: Settings, setting: string, fallback?: number) {
  const value = (env[setting] ?? '').trim();
  if (!value && fallback !== undefined) return fallback;
  return check(setting, () => {
    require(/^(0|[1-9][0-9]{0,14})$/.test(value));
    return Number(value);
  });
}

/** Parse every setting and secret. Throws `ConfigError` for the first one that is missing or wrong. */
export function readConfig(env: Settings) {
  const proverSeed = readProverSeed(env);
  const feePayer = check('SETTLER_FEE_PAYER_KEY', () => {
    const value = (env.SETTLER_FEE_PAYER_KEY ?? '').trim();
    const bytes = value.startsWith('[') ? Uint8Array.from(JSON.parse(value) as number[]) : bs58.decode(value);
    require(bytes.length === 64);
    return Keypair.fromSecretKey(bytes);
  });
  // A secret of another environment would otherwise fail only when the first purchase settles.
  check('SETTLER_FEE_PAYER_ADDRESS', () =>
    require(env.SETTLER_FEE_PAYER_ADDRESS === feePayer.publicKey.toBase58()),
  );
  check('ECVRF_PUBLIC_KEY', () =>
    require(env.ECVRF_PUBLIC_KEY === Buffer.from(publicKeyFromSeed(proverSeed)).toString('hex')),
  );
  const deployment = check('ECVRF_DEPLOYMENT_ID', () => {
    const value = env.ECVRF_DEPLOYMENT_ID ?? '';
    require(/^[0-9a-f]{64}$/.test(value) && !/^0+$/.test(value));
    return value;
  });
  const genesisHash = check('SOLANA_GENESIS_HASH', () => {
    const value = env.SOLANA_GENESIS_HASH ?? '';
    require(bs58.decode(value).length === 32);
    return value;
  });
  const settleUrls = check('SOLANA_RPC_URLS', () => {
    const urls = readUrls(env.SOLANA_RPC_URLS);
    require(urls.length);
    return urls;
  });
  const urls = check('CHECK_RPC_URLS', () => {
    const all = [...settleUrls, ...readUrls(env.CHECK_RPC_URLS)];
    require(new Set(all).size === all.length);
    return all;
  });
  // Names are published. The checker refuses a name that could carry a URL.
  const names = check('RPC_NAMES', () => {
    const list = (env.RPC_NAMES ?? '').split(/\s+/).filter(Boolean);
    require(list.length === urls.length);
    require(new Set(list).size === list.length && list.every((name) => /^[a-z0-9-]{1,32}$/.test(name)));
    return list;
  });
  return {
    proverSeed,
    feePayer,
    deployment,
    genesisHash,
    sources: urls.map((url, i) => ({ url, name: names[i] })),
    priorityFee: {
      unitPrice: count(env, 'PRIORITY_FEE_UNIT_PRICE', 0),
      unitLimit: count(env, 'PRIORITY_FEE_UNIT_LIMIT', 200_000),
      // Neither limit has a default, because both decide how much the wallet can lose.
      maxLamports: count(env, 'PRIORITY_FEE_MAX_LAMPORTS'),
      dailyLamports: count(env, 'PRIORITY_FEE_DAILY_LAMPORTS'),
    },
    resumeStop: (env.RESUME_STOP ?? '').trim(),
    manualStop: check('MANUAL_STOP', () => {
      const value = (env.MANUAL_STOP ?? '').trim();
      require(['', '0', '1'].includes(value));
      return value === '1';
    }),
    drill: readDrill(env, genesisHash, settleUrls[0]),
  };
}
