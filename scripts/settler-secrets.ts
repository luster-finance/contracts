import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { publicKeyFromSeed } from '@collectorcrypt/ecvrf';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import clusters from '../client/clusters.json';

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

type Ports = {
  genesisHash(): Promise<string>;
  /** Run Wrangler with `input` on its standard input. Its output is returned and never printed. */
  wrangler(args: string[], input?: string): Promise<{ code: number; output: string }>;
  print(line: string): void;
};

/**
 * Generate each secret in memory and hand it to `wrangler secret put` on standard input. No copy is kept,
 * so only the worker holds the value afterwards.
 */
export async function registerSecrets(names: readonly string[], { genesisHash, wrangler, print }: Ports) {
  if (!names.length || new Set(names).size !== names.length || !names.every(isSecretName))
    throw new Error(`Name one or more of ${Object.keys(generators).join(', ')}`);
  if ((await genesisHash()) !== clusters.devnet.genesisHash) throw new Error('The RPC is not Devnet');
  const listed = await wrangler(['secret', 'list', '--format', 'json']);
  if (listed.code !== 0) throw new Error('Wrangler could not list the secrets of the worker');
  const stored = secretNames(listed.output);
  if (!stored) throw new Error('Wrangler could not list the secrets of the worker');
  const taken = names.filter((name) => stored.includes(name));
  // A replaced prover seed would make every later settlement of the registered pool fail.
  if (taken.length) throw new Error(`Already stored, nothing was changed: ${taken.join(', ')}`);
  for (const name of names) {
    const { publicKey, value } = generators[name]();
    const { code } = await wrangler(['secret', 'put', name], value);
    // Wrangler's own message is withheld, because nothing guarantees that it leaves out the input.
    if (code !== 0) throw new Error(`Wrangler did not confirm ${name}. Run \`wrangler secret list\` next.`);
    print(`${name} ${publicKey}`);
  }
}

function runWrangler(args: string[], input = '') {
  return new Promise<{ code: number; output: string }>((resolve, reject) => {
    const child = spawn('node_modules/.bin/wrangler', [...args, '--config', 'settler/wrangler.jsonc'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        ...process.env,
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
    child.stdout.on('data', (data) => (output += data));
    child.on('error', () => reject(new Error('Wrangler did not start')));
    child.on('close', (code) => resolve({ code: code ?? 1, output }));
    child.stdin.end(input);
  });
}

async function devnetGenesisHash() {
  const response = await fetch(clusters.devnet.rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash' }),
  });
  return ((await response.json()) as { result: string }).result;
}

if (import.meta.main) {
  try {
    await registerSecrets(Bun.argv.slice(2), {
      genesisHash: devnetGenesisHash,
      wrangler: runWrangler,
      print: (line) => console.log(line),
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Failed');
    process.exitCode = 1;
  }
}
