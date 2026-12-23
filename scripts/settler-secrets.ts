import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { publicKeyFromSeed } from '@collectorcrypt/ecvrf';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import clusters from '../client/clusters.json';
import { parseRpcEndpoint, type RpcEndpoint } from '../settler/rpc-endpoint';

type Generated = { name: string; publicKey: string; value: string };
const generators = {
  ECVRF_PROVER_SEED(): Generated {
    const seed = randomBytes(32);
    const publicKey = Buffer.from(publicKeyFromSeed(seed)).toString('hex');
    return { name: 'ECVRF_PROVER_SEED', publicKey, value: seed.toString('hex') };
  },
  SETTLER_FEE_PAYER_KEY(): Generated {
    const { publicKey, secretKey } = Keypair.generate();
    return { name: 'SETTLER_FEE_PAYER_KEY', publicKey: publicKey.toBase58(), value: bs58.encode(secretKey) };
  },
};
type SecretName = keyof typeof generators;
const isSecretName = (name: string): name is SecretName => Object.hasOwn(generators, name);

/** An unreadable list must not pass as an empty one. */
function secretNames(output: string) {
  try {
    const list = JSON.parse(output.slice(output.indexOf('['), output.lastIndexOf(']') + 1)) as {
      name: string;
    }[];
    return list.every(({ name }) => typeof name === 'string') ? list.map(({ name }) => name) : null;
  } catch {
    return null;
  }
}

/** Run Wrangler with `input` on its standard input. Its output is returned and never printed. */
type Wrangler = (
  args: string[],
  input?: string,
) => Promise<{ code: number; output: string; errors?: string }>;
type Ports = { genesisHash(): Promise<string>; wrangler: Wrangler; print(line: string): void };

/** A stored value is never replaced. Another prover seed would break the pool that registered its key. */
async function requireAbsent(names: readonly string[], wrangler: Wrangler) {
  const listed = await wrangler(['secret', 'list', '--format', 'json']);
  if (/more than one account/i.test(`${listed.output}${listed.errors ?? ''}`))
    throw new Error(
      'The login has more than one Cloudflare account. Set CLOUDFLARE_ACCOUNT_ID to one of them.',
    );
  const stored = listed.code === 0 ? secretNames(listed.output) : null;
  if (!stored) throw new Error('Wrangler could not list the secrets of the worker');
  const taken = names.filter((name) => stored.includes(name));
  if (taken.length) throw new Error(`Already stored, nothing was changed: ${taken.join(', ')}`);
}

async function put(name: string, value: string, wrangler: Wrangler) {
  const { code } = await wrangler(['secret', 'put', name], value);
  // Wrangler's own message is withheld, because nothing guarantees that it leaves out the input.
  if (code !== 0) throw new Error(`Wrangler did not confirm ${name}. Run \`wrangler secret list\` next.`);
}

/**
 * Generate each secret in memory and hand it to `wrangler secret put` on standard input. No copy is kept,
 * so only the worker holds the value afterwards.
 */
export async function registerSecrets(names: readonly string[], { genesisHash, wrangler, print }: Ports) {
  if (!names.length || new Set(names).size !== names.length || !names.every(isSecretName))
    throw new Error(`Name one or more of ${Object.keys(generators).join(', ')}, or only ${RPC_SECRET}`);
  if ((await genesisHash()) !== clusters.devnet.genesisHash) throw new Error('The RPC is not Devnet');
  await requireAbsent(names, wrangler);
  for (const name of names) {
    const { publicKey, value } = generators[name]();
    await put(name, value, wrangler);
    print(`${name} ${publicKey}`);
  }
}

const RPC_SECRET = 'SOLANA_RPC_URLS';
const RPC_VARIABLES = ['RPC_URL', 'QUICKNODE_API_KEY'] as const;

/** Join QuickNode's host and key into the URL form that the worker accepts. No error shows either value. */
export function quickNodeUrl(env: Record<string, string | undefined>) {
  // Bun would print every request with its headers, and one of them carries the key.
  if (env.BUN_CONFIG_VERBOSE_FETCH) throw new Error('Unset BUN_CONFIG_VERBOSE_FETCH first');
  const [address, key] = RPC_VARIABLES.map((name) => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is not set`);
    return value;
  });
  const url = URL.parse(address);
  const plain =
    url?.protocol === 'https:' &&
    url.hostname.endsWith('.quiknode.pro') &&
    url.pathname === '/' &&
    !(url.port || url.search || url.hash || url.username || url.password);
  if (!plain) throw new Error('RPC_URL is not a QuickNode URL without a key');
  if (!/^[\w-]{16,128}$/.test(key)) throw new Error('QUICKNODE_API_KEY does not look like a key');
  return `${url.origin}/${key}/`;
}

/**
 * Store the settling RPC from `RPC_URL` and `QUICKNODE_API_KEY`. It is tried first in the same way as the
 * worker uses it, with the key in a header.
 */
export async function registerRpcUrl(
  env: Record<string, string | undefined>,
  {
    genesisHash,
    wrangler,
    print,
  }: Omit<Ports, 'genesisHash'> & { genesisHash(endpoint: RpcEndpoint): Promise<string> },
) {
  const value = quickNodeUrl(env);
  await requireAbsent([RPC_SECRET], wrangler);
  const genesis = await genesisHash(parseRpcEndpoint(value)).catch(() => null);
  const devnet = genesis === clusters.devnet.genesisHash;
  print(`Devnet genesis hash: ${devnet ? 'yes' : 'no'}`);
  if (!devnet) throw new Error('Nothing was stored');
  await put(RPC_SECRET, value, wrangler);
  print(`${RPC_SECRET} stored`);
}

const root = join(import.meta.dirname, '..');
/** Everything else stays here. Bun loads the `.env` file of the current directory into this process. */
const passedVariables = [
  'PATH',
  'HOME',
  'USER',
  'LANG',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'CLOUDFLARE_ACCOUNT_ID',
];

export function wranglerRunner(command = join(root, 'node_modules/.bin/wrangler')): Wrangler {
  return (args, input = '') =>
    new Promise((resolve, reject) => {
      const child = spawn(command, [...args, '--config', join(root, 'settler/wrangler.jsonc')], {
        cwd: root,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...Object.fromEntries(passedVariables.map((name) => [name, process.env[name]])),
          WRANGLER_LOG: 'log',
          WRANGLER_HIDE_BANNER: 'true',
          WRANGLER_LOG_SANITIZE: 'true',
          WRANGLER_WRITE_LOGS: 'false',
          WRANGLER_SEND_METRICS: 'false',
          WRANGLER_SEND_ERROR_REPORTS: 'false',
          CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
        },
      });
      let output = '';
      let errors = '';
      child.stdout.on('data', (data) => (output += data));
      child.stderr.on('data', (data) => (errors += data));
      child.on('error', () => reject(new Error('Wrangler did not start')));
      // A command that fails early closes its input, which is not an error of its own.
      child.stdin.on('error', () => {});
      child.on('close', (code) => resolve({ code: code ?? 1, output, errors }));
      child.stdin.end(input);
    });
}

export async function readGenesisHash({ url, headers }: RpcEndpoint) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash' }),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  return ((await response.json()) as { result: string }).result;
}

if (import.meta.main) {
  const names = Bun.argv.slice(2);
  const wrangler = wranglerRunner();
  const print = (line: string) => console.log(line);
  try {
    if (names.join() === RPC_SECRET)
      await registerRpcUrl(process.env, { genesisHash: readGenesisHash, wrangler, print });
    else
      await registerSecrets(names, {
        genesisHash: () =>
          readGenesisHash({ url: clusters.devnet.rpc, headers: {} }).catch(() => {
            throw new Error('The Devnet RPC did not answer');
          }),
        wrangler,
        print,
      });
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Failed');
    process.exitCode = 1;
  }
}
