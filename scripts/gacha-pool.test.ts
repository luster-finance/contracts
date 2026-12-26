import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@solana/web3.js';
import { devnetApproval } from './deploy-gacha.ts';
import { createPool, inventoryHash, openMintJournal, type PoolPlan, seedCoins } from './gacha-pool.ts';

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

const folder = mkdtempSync(join(tmpdir(), 'luster-journal-'));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

test('the signatures of another deployment are never read', () => {
  const [program, another] = [Keypair.generate().publicKey, Keypair.generate().publicKey];
  const records = join(folder, 'inventory-mints');
  const other = JSON.stringify({ initialize: 'other pool', 1: 'other coin' });
  const foreign = [
    // The single file from before each deployment had its own.
    join(folder, 'inventory-mints.json'),
    join(records, `genesis-${another.toBase58()}.json`),
    join(records, `another-${program.toBase58()}.json`),
  ];
  mkdirSync(records, { recursive: true });
  for (const path of foreign) writeFileSync(path, other);

  const journal = openMintJournal(folder, 'genesis', program);
  expect(journal.signatures).toEqual({});
  journal.signatures[1] = 'own coin';
  journal.save();

  expect(openMintJournal(folder, 'genesis', program).signatures).toEqual({ 1: 'own coin' });
  expect(openMintJournal(folder, 'genesis', another).signatures).toEqual(JSON.parse(other));
  for (const path of foreign) expect(readFileSync(path, 'utf8')).toBe(other);
  expect(readdirSync(records)).toHaveLength(3);
});

// If this breaks, a second command removes the signatures that another one saved, or is about to save.
test('opening a journal changes no file and leaves none', () => {
  const program = Keypair.generate().publicKey;
  const directory = join(folder, 'opened');
  const records = join(directory, 'inventory-mints');
  openMintJournal(directory, 'genesis', program);
  expect(readdirSync(records)).toEqual([]);

  const name = `genesis-${program.toBase58()}.json`;
  const before = { [name]: '{"1":"own coin"}', [name + '.tmp']: '{"1":"own coin","2":"next coin"}' };
  for (const [file, contents] of Object.entries(before)) writeFileSync(join(records, file), contents);
  expect(openMintJournal(directory, 'genesis', program).signatures).toEqual({ 1: 'own coin' });
  const after = readdirSync(records).map((file) => [file, readFileSync(join(records, file), 'utf8')]);
  expect(Object.fromEntries(after)).toEqual(before);
});

// If this breaks, the operator pays for coins whose signatures are lost, or loses the damaged file that still has some.
test.each(['{"1": "own co', 'null', '[]', '"text"'])(
  'a journal of %s stops the command and stays',
  (contents) => {
    const program = Keypair.generate().publicKey;
    const path = join(folder, 'inventory-mints', `genesis-${program.toBase58()}.json`);
    mkdirSync(join(folder, 'inventory-mints'), { recursive: true });
    writeFileSync(path, contents);
    expect(() => openMintJournal(folder, 'genesis', program)).toThrow(
      new RegExp(`${RegExp.escape(path)}.*Nothing was sent\\. Move this file`),
    );
    expect(readFileSync(path, 'utf8')).toBe(contents);
  },
);
