import { expect, test } from 'bun:test';
import { publicKeyFromSeed } from '@collectorcrypt/ecvrf';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import clusters from '../client/clusters.json';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RpcEndpoint } from '../settler/rpc-endpoint';
import { registerRpcUrl, registerSecrets } from './settler-secrets';

function fixture({ stored = [] as string[], failing = '' } = {}) {
  const calls: { args: string[]; input?: string }[] = [];
  const printed: string[] = [];
  const ports = {
    genesisHash: async () => clusters.devnet.genesisHash,
    async wrangler(args: string[], input?: string) {
      calls.push({ args, input });
      if (args[1] === 'list')
        return { code: 0, output: JSON.stringify(stored.map((name) => ({ name, type: 'secret_text' }))) };
      // A careless tool could echo its input.
      return { code: args[2] === failing ? 1 : 0, output: `stored ${input}` };
    },
    print: (line: string) => void printed.push(line),
  };
  return { calls, printed, ports };
}

test('both secrets go to standard input, and only names and public keys are printed', async () => {
  const { calls, printed, ports } = fixture();
  await registerSecrets(['ECVRF_PROVER_SEED', 'SETTLER_FEE_PAYER_KEY'], ports);
  const [, prover, payer] = calls;
  expect(calls.map(({ args }) => args)).toEqual([
    ['secret', 'list', '--format', 'json'],
    ['secret', 'put', 'ECVRF_PROVER_SEED'],
    ['secret', 'put', 'SETTLER_FEE_PAYER_KEY'],
  ]);
  const proverKey = Buffer.from(publicKeyFromSeed(Buffer.from(prover.input!, 'hex'))).toString('hex');
  const payerKey = Keypair.fromSecretKey(bs58.decode(payer.input!)).publicKey.toBase58();
  expect(printed).toEqual([`ECVRF_PROVER_SEED ${proverKey}`, `SETTLER_FEE_PAYER_KEY ${payerKey}`]);
  for (const { input } of [prover, payer]) expect(printed.join()).not.toContain(input!);
});

test('every run generates new values', async () => {
  const runs = [fixture(), fixture()];
  for (const { ports } of runs) await registerSecrets(['ECVRF_PROVER_SEED'], ports);
  expect(runs[0].calls[1].input).toMatch(/^[0-9a-f]{64}$/);
  expect(runs[0].calls[1].input).not.toBe(runs[1].calls[1].input);
});

test('a stored secret stops the run before anything is written', async () => {
  const { calls, printed, ports } = fixture({ stored: ['ECVRF_PROVER_SEED'] });
  await expect(registerSecrets(['SETTLER_FEE_PAYER_KEY', 'ECVRF_PROVER_SEED'], ports)).rejects.toThrow(
    'Already stored, nothing was changed: ECVRF_PROVER_SEED',
  );
  expect(calls).toHaveLength(1);
  expect(printed).toEqual([]);
});

test('an unreadable list of secrets stops the run', async () => {
  for (const output of ['', 'You are not logged in', '[{}]']) {
    const { ports, printed } = fixture();
    const wrangler = async () => ({ code: 0, output });
    await expect(registerSecrets(['ECVRF_PROVER_SEED'], { ...ports, wrangler })).rejects.toThrow(
      'could not list',
    );
    expect(printed).toEqual([]);
  }
});

test('another cluster or an unknown name stops before Wrangler runs', async () => {
  const { calls, ports } = fixture();
  await expect(
    registerSecrets(['ECVRF_PROVER_SEED'], { ...ports, genesisHash: async () => 'mainnet' }),
  ).rejects.toThrow('not Devnet');
  for (const names of [[], ['OTHER'], ['ECVRF_PROVER_SEED', 'ECVRF_PROVER_SEED']])
    await expect(registerSecrets(names, ports)).rejects.toThrow('Name one or more');
  expect(calls).toEqual([]);
});

test('a failure names the secret and not its value or the output of Wrangler', async () => {
  const { calls, printed, ports } = fixture({ failing: 'SETTLER_FEE_PAYER_KEY' });
  const error = await registerSecrets(['ECVRF_PROVER_SEED', 'SETTLER_FEE_PAYER_KEY'], ports).catch(
    (error) => error,
  );
  expect(Bun.inspect(error)).toContain('did not confirm SETTLER_FEE_PAYER_KEY');
  expect(Bun.inspect(error)).not.toContain(calls[2].input!);
  // The first secret is stored, so its public key must not be lost.
  expect(printed).toHaveLength(1);
});

const host = 'made-up-name.solana-devnet.quiknode.pro';
const key = 'f4k3aaaa0000bbbb1111cccc';
const web = { RPC_URL: `https://${host}`, QUICKNODE_API_KEY: key };

function rpcFixture(options: Parameters<typeof fixture>[0] = {}, answer = clusters.devnet.genesisHash) {
  const made = fixture(options);
  const tried: RpcEndpoint[] = [];
  const ports = {
    ...made.ports,
    async genesisHash(endpoint: RpcEndpoint) {
      tried.push(endpoint);
      if (answer === 'throws') throw new Error(`failed to fetch https://${host}/${key}/`);
      return answer;
    },
  };
  return { ...made, ports, tried };
}

test('the QuickNode URL is tried with its key in a header and then stored through standard input', async () => {
  const { calls, printed, ports, tried } = rpcFixture();
  await registerRpcUrl(web, ports);
  expect(tried).toEqual([{ url: `https://${host}/`, headers: { 'x-token': key } }]);
  expect(calls).toEqual([
    { args: ['secret', 'list', '--format', 'json'], input: undefined },
    { args: ['secret', 'put', 'SOLANA_RPC_URLS'], input: `https://${host}/${key}/` },
  ]);
  expect(printed).toEqual(['Devnet genesis hash: yes', 'SOLANA_RPC_URLS stored']);
});

test('another cluster, a failed request and a stored value leave everything unchanged', async () => {
  for (const [options, answer, message, lines] of [
    [{}, 'mainnet', 'Nothing was stored', ['Devnet genesis hash: no']],
    [{}, 'throws', 'Nothing was stored', ['Devnet genesis hash: no']],
    [{ stored: ['SOLANA_RPC_URLS'] }, undefined, 'Already stored', []],
  ] as const) {
    const { calls, printed, ports } = rpcFixture({ ...options, stored: [...(options.stored ?? [])] }, answer);
    const error = await registerRpcUrl(web, ports).catch((error) => error);
    expect(error.message).toContain(message);
    expect(calls.filter(({ args }) => args[1] === 'put')).toEqual([]);
    expect(printed).toEqual([...lines]);
    for (const hidden of [host, key]) expect(Bun.inspect(error)).not.toContain(hidden);
  }
});

test('verbose requests and a login with several accounts stop with a reason', async () => {
  const verbose = rpcFixture();
  await expect(registerRpcUrl({ ...web, BUN_CONFIG_VERBOSE_FETCH: 'curl' }, verbose.ports)).rejects.toThrow(
    'Unset BUN_CONFIG_VERBOSE_FETCH',
  );
  expect([verbose.calls, verbose.tried]).toEqual([[], []]);
  const { ports, tried } = rpcFixture();
  const errors = 'More than one account available but unable to select one in non-interactive mode.';
  const wrangler = async () => ({ code: 1, output: '', errors });
  await expect(registerRpcUrl(web, { ...ports, wrangler })).rejects.toThrow('CLOUDFLARE_ACCOUNT_ID');
  expect(tried).toEqual([]);
});

test('missing values and any other form of URL stop before Wrangler runs', async () => {
  for (const changes of [
    { RPC_URL: undefined },
    { QUICKNODE_API_KEY: ' ' },
    { RPC_URL: `https://${host}/${key}` },
    { RPC_URL: `https://${host}/?key=${key}` },
    { RPC_URL: `http://${host}` },
    { RPC_URL: 'https://api.devnet.solana.com' },
    { RPC_URL: 'https://quiknode.pro.example' },
    { RPC_URL: 'not a url' },
    { QUICKNODE_API_KEY: `${key}/extra` },
    { QUICKNODE_API_KEY: 'short' },
  ]) {
    const { calls, ports, tried } = rpcFixture();
    const error = await registerRpcUrl({ ...web, ...changes }, ports).catch((error) => error);
    expect(error).toBeInstanceOf(Error);
    for (const hidden of [host, key]) expect(Bun.inspect(error)).not.toContain(hidden);
    expect([calls, tried]).toEqual([[], []]);
  }
});

test('a run in another directory reads its .env and shows neither value to Wrangler or the screen', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'settler-secrets-'));
  const seen = join(directory, 'seen.txt');
  const module = join(import.meta.dirname, 'settler-secrets.ts');
  writeFileSync(
    join(directory, '.env'),
    `RPC_URL=https://${host}\nQUICKNODE_API_KEY=${key}\nOTHER_SECRET=x\n`,
  );
  // A stand-in for Wrangler that records its arguments and variables, and echoes its input.
  writeFileSync(
    join(directory, 'wrangler'),
    `#!/bin/sh\n{ echo "args $*"; env; } >> '${seen}'\nif [ "$2" = list ]; then echo '[]'; else cat; fi\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(directory, 'run.ts'),
    `import { readGenesisHash, registerRpcUrl, wranglerRunner } from '${module}';
globalThis.fetch = async (url, init) => {
  if (String(url) !== 'https://${host}/' || new Headers(init.headers).get('x-token') !== '${key}') throw new Error();
  return Response.json({ result: '${clusters.devnet.genesisHash}' });
};
await registerRpcUrl(process.env, {
  genesisHash: readGenesisHash,
  wrangler: wranglerRunner('${join(directory, 'wrangler')}'),
  print: (line) => console.log(line),
});`,
  );
  const child = Bun.spawn([process.execPath, 'run.ts'], { cwd: directory, stdout: 'pipe', stderr: 'pipe' });
  const [out, err] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(await child.exited).toBe(0);
  expect(out).toBe('Devnet genesis hash: yes\nSOLANA_RPC_URLS stored\n');
  const passed = readFileSync(seen, 'utf8');
  rmSync(directory, { recursive: true });
  expect(passed).toContain('args secret put SOLANA_RPC_URLS');
  expect(passed).toContain('WRANGLER_WRITE_LOGS=false');
  for (const hidden of [host, key, 'QUICKNODE_API_KEY', 'RPC_URL=', 'OTHER_SECRET'])
    for (const text of [out, err, passed]) expect(text).not.toContain(hidden);
});
