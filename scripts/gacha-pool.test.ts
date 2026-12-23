import { expect, test } from 'bun:test';
import { Keypair } from '@solana/web3.js';
import { devnetApproval } from './deploy-gacha.ts';
import { createPool, inventoryHash, type PoolPlan, seedCoins } from './gacha-pool.ts';

const admin = Keypair.generate();
// Nothing listens on this port, so a check that passes ends in a connection error.
const approval = { ...devnetApproval('ab'.repeat(32)), admin: admin.publicKey, rpc: 'http://127.0.0.1:9' };
const coins: PoolPlan['coins'] = Array.from({ length: 3 }, (_, i) => ({
  serial: i + 1,
  name: 'Coin ' + 'ABC'[i],
  uri: `https://example.org/${i + 1}.json`,
  metadataSha256: String(i + 1).repeat(64),
}));
const plan: PoolPlan = {
  collection: { name: 'Coins', uri: 'https://example.org/collection.json' },
  coins,
  inventoryHash: inventoryHash(coins),
};
const minted = () => {
  throw new Error('A coin was minted');
};

test.each([
  ['a changed coin', { coins: coins.with(2, { ...coins[2], metadataSha256: 'f'.repeat(64) }) }],
  ['a missing coin', { coins: coins.slice(0, 2) }],
  ['another approved hash', { inventoryHash: '0'.repeat(64) }],
])('refuses %s before the network is used', async (_, change) => {
  const other = { ...plan, ...change };
  await expect(createPool(approval, admin, other)).rejects.toThrow('not the approved inventory');
  await expect(seedCoins(approval, admin, other, minted)).rejects.toThrow('not the approved inventory');
});

test('the approved coins pass this check', async () => {
  await expect(createPool(approval, admin, plan)).rejects.not.toThrow('not the approved inventory');
});

test.each(['initialize', 'seed'])('%s needs both approved hashes', (command) => {
  const run = (...hashes: string[]) =>
    Bun.spawnSync(['bun', '--env-file=/dev/null', 'scripts/gacha-devnet.ts', command, ...hashes]);
  expect(run().stderr.toString()).toContain('Pass the approved SHA-256');
  expect(run('ab'.repeat(32)).stderr.toString()).toContain('Pass the approved inventory hash');
  expect(run('ab'.repeat(32), 'cd'.repeat(32), 'extra').stderr.toString()).toContain('Too many arguments');
});
