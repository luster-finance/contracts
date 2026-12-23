import { expect, test } from 'bun:test';
import { publicKeyFromSeed } from '@collectorcrypt/ecvrf';
import { Keypair } from '@solana/web3.js';
import bs58 from 'bs58';
import clusters from '../client/clusters.json';
import { registerSecrets } from './settler-secrets';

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
