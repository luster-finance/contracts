import { createHash } from 'node:crypto';
import { publicKeyFromSeed } from '@collectorcrypt/ecvrf';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import clusters from '../client/clusters.json';
import { coversPriorityFee } from './guard';
import { parseRpcEndpoint } from './rpc-endpoint';
import type { Closing } from './store';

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

const readEndpoints = (value: string | undefined) =>
  (value ?? '').split(/\s+/).filter(Boolean).map(parseRpcEndpoint);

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

function readPriorityFee(env: Settings) {
  const fee = {
    unitPrice: count(env, 'PRIORITY_FEE_UNIT_PRICE', 0),
    unitLimit: count(env, 'PRIORITY_FEE_UNIT_LIMIT', 200_000),
    // Neither limit has a default, because both decide how much the wallet can lose.
    maxLamports: count(env, 'PRIORITY_FEE_MAX_LAMPORTS'),
    dailyLamports: count(env, 'PRIORITY_FEE_DAILY_LAMPORTS'),
  };
  const lamports = Math.ceil((fee.unitPrice * fee.unitLimit) / 1_000_000);
  check('PRIORITY_FEE_UNIT_PRICE', () => require(lamports <= fee.maxLamports));
  // Reservations would otherwise accept purchases that the balance cannot carry to a refund.
  check('PRIORITY_FEE_MAX_LAMPORTS', () => require(!fee.unitPrice || coversPriorityFee(fee.maxLamports)));
  return fee;
}

/**
 * Which tickets to close, and where everyone can read the published proofs. A wrong value only turns the
 * returns off. It must not stop purchases, so it is no issue of `readConfig`.
 */
export function readClosing(env: Settings) {
  const issues: string[] = [];
  function optional<T>(setting: string, fallback: T, read: () => T): T {
    try {
      return read();
    } catch {
      issues.push(setting);
      return fallback;
    }
  }
  const proofUrl = optional('PROOF_PUBLIC_URL', null, () => {
    const value = (env.PROOF_PUBLIC_URL ?? '').trim();
    if (!value) return null;
    const url = new URL(value);
    require(url.protocol === 'https:' || isLocal(value));
    require(!url.username && !url.password && !url.search && !url.hash);
    return value.replace(/\/*$/, '/');
  });
  const closing = optional<Closing>('CLOSE_TICKETS', { mode: 'off' }, () => {
    const mode = (env.CLOSE_TICKETS ?? '').trim() || 'off';
    require(mode === 'off' || mode === 'allowlist' || mode === 'all');
    // Nothing is closed before everyone can read its proof.
    require(mode === 'off' || proofUrl);
    return mode === 'allowlist' ? { mode, purchases: [] } : { mode };
  });
  if (closing.mode !== 'allowlist') return { closing, proofUrl, issues };
  return {
    closing: optional<Closing>('CLOSE_TICKET_PURCHASES', { mode: 'off' }, () => {
      const purchases = (env.CLOSE_TICKET_PURCHASES ?? '').split(/[\s,]+/).filter(Boolean);
      require(purchases.length && purchases.every((signature) => bs58.decode(signature).length === 64));
      return { mode: 'allowlist', purchases };
    }),
    proofUrl,
    issues,
  };
}

/**
 * Parse every setting and secret. The fee payer, the settling RPC and the genesis hash throw a
 * `ConfigError`, because nothing works without them. Every other wrong setting becomes an issue. Refunds
 * and claims continue with it, while reservations and settlements do not.
 */
export function readConfig(env: Settings) {
  const feePayer = check('SETTLER_FEE_PAYER_KEY', () => {
    const value = (env.SETTLER_FEE_PAYER_KEY ?? '').trim();
    const bytes = value.startsWith('[') ? Uint8Array.from(JSON.parse(value) as number[]) : bs58.decode(value);
    require(bytes.length === 64);
    return Keypair.fromSecretKey(bytes);
  });
  const genesisHash = check('SOLANA_GENESIS_HASH', () => {
    const value = env.SOLANA_GENESIS_HASH ?? '';
    require(bs58.decode(value).length === 32);
    return value;
  });
  const settling = check('SOLANA_RPC_URLS', () => {
    const endpoints = readEndpoints(env.SOLANA_RPC_URLS);
    require(endpoints.length);
    return endpoints;
  });

  const issues: string[] = [];
  function optional<T>(fallback: T, read: () => T): T {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      issues.push(error.setting);
      return fallback;
    }
  }
  const proverSeed = optional(null, () => readProverSeed(env));
  // A secret of another environment would otherwise fail only when the first purchase settles.
  optional(null, () =>
    check('SETTLER_FEE_PAYER_ADDRESS', () =>
      require(env.SETTLER_FEE_PAYER_ADDRESS === feePayer.publicKey.toBase58()),
    ),
  );
  if (proverSeed)
    optional(null, () =>
      check('ECVRF_PUBLIC_KEY', () =>
        require(env.ECVRF_PUBLIC_KEY === Buffer.from(publicKeyFromSeed(proverSeed)).toString('hex')),
      ),
    );
  const deployment = optional(null, () =>
    check('ECVRF_DEPLOYMENT_ID', () => {
      const value = env.ECVRF_DEPLOYMENT_ID ?? '';
      require(/^[0-9a-f]{64}$/.test(value) && !/^0+$/.test(value));
      return value;
    }),
  );
  const endpoints = optional(settling, () =>
    check('CHECK_RPC_URLS', () => {
      const all = [...settling, ...readEndpoints(env.CHECK_RPC_URLS)];
      // Two keys of one provider are still one source.
      require(new Set(all.map(({ url }) => new URL(url).host)).size === all.length);
      return all;
    }),
  );
  // Names are published. The checker refuses a name that could carry a URL.
  const names = optional(
    endpoints.map((_, i) => `rpc-${i + 1}`),
    () =>
      check('RPC_NAMES', () => {
        const list = (env.RPC_NAMES ?? '').split(/\s+/).filter(Boolean);
        require(list.length === endpoints.length);
        require(new Set(list).size === list.length && list.every((name) => /^[a-z0-9-]{1,32}$/.test(name)));
        return list;
      }),
  );
  // The first 48 bits fit into a safe integer. They reveal nothing about a key in the URL.
  const reads = [
    genesisHash,
    feePayer.publicKey.toBase58(),
    deployment,
    proverSeed && Buffer.from(publicKeyFromSeed(proverSeed)).toString('hex'),
    settling[0],
  ];
  return {
    fingerprint: createHash('sha256').update(JSON.stringify(reads)).digest().readUIntBE(0, 6),
    feePayer,
    genesisHash,
    issues,
    proverSeed,
    deployment,
    sources: endpoints.map((endpoint, i) => ({ ...endpoint, name: names[i] })),
    priorityFee: optional({ unitPrice: 0, unitLimit: 0, maxLamports: 0, dailyLamports: 0 }, () =>
      readPriorityFee(env),
    ),
    /** Requests to one RPC in one UTC day, after which only accepted purchases continue. */
    dailyRequests: optional(Number.MAX_SAFE_INTEGER, () => count(env, 'RPC_DAILY_REQUESTS')),
    resumeStop: (env.RESUME_STOP ?? '').trim(),
    /** Null leaves the current manual stop as it is. */
    manualStop: optional(null, () =>
      check('MANUAL_STOP', () => {
        const value = (env.MANUAL_STOP ?? '').trim();
        require(['', '0', '1'].includes(value));
        return value === '1';
      }),
    ),
    drill: optional(null, () => readDrill(env, genesisHash, settling[0].url)),
  };
}
