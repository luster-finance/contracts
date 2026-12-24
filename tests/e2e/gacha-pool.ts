// Local validator check that no pool transaction precedes the handover. scripts/test-deploy.sh starts it.
import { Connection, Keypair, sendAndConfirmTransaction, Transaction } from '@solana/web3.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { collectionAddress, gachaProgram, poolAddress, readPool } from '../../client/gacha.mjs';
import { type Approval, handoverInstruction, readProgram } from '../../scripts/deploy-gacha.ts';
import { devnetPayer } from '../../scripts/devnet-payer.ts';
import { createPool, inventoryHash, poolCost, type PoolPlan, seedCoins } from '../../scripts/gacha-pool.ts';

const { DEPLOY_TEST_RPC: rpc, POOL_TEST_AUTHORITY: authorityPath } = process.env;
assert.ok(rpc && authorityPath, 'Run scripts/test-deploy.sh');
assert.equal(new URL(rpc).hostname, '127.0.0.1');
const started = performance.now();
const payer = devnetPayer();
const interim = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(authorityPath, 'utf8'))));
const connection = new Connection(rpc, 'confirmed');
const approvalFor = (binary: string): Omit<Approval, 'genesisHash'> => ({
  rpc,
  admin: payer.publicKey,
  binary,
  sha256: createHash('sha256').update(readFileSync(binary)).digest('hex'),
});
const genesisHash = await connection.getGenesisHash();
const approval = { ...approvalFor('target/deploy/gacha.so'), genesisHash };
const otherBuild = { ...approvalFor('target/deploy/payments.so'), genesisHash };

const base = 'https://testnet.luster.finance/inventory/';
const coins: PoolPlan['coins'] = Array.from({ length: 7 }, (_, i) => ({
  serial: i + 1,
  name: `Throwaway coin ${'ABCDEFG'[i]}`,
  uri: `${base}0${i + 1}.json`,
  metadataSha256: createHash('sha256').update(String(i)).digest('hex'),
}));
const plan: PoolPlan = {
  collection: { name: 'Luster Coin Pack', uri: `${base}collection.json` },
  coins,
  inventoryHash: inventoryHash(coins),
};
const transactions = async () =>
  (await connection.getSignaturesForAddress(poolAddress)).length +
  (await connection.getSignaturesForAddress(collectionAddress)).length;
/** The validator gives the payer 500 million SOL, which a JavaScript number holds only in steps of 64 lamports. */
async function exactBalance() {
  const body = { jsonrpc: '2.0', id: 1, method: 'getBalance' };
  const params = [payer.publicKey.toBase58(), { commitment: 'confirmed' }];
  const response = await fetch(rpc!, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, params }),
  });
  const value = /"value":(\d+)/.exec(await response.text())?.[1];
  assert.ok(value, 'The balance is unreadable');
  return BigInt(value);
}
const both = async (target: Approval, reason: RegExp) => {
  await assert.rejects(createPool(target, payer, plan), reason);
  await assert.rejects(
    seedCoins(target, payer, plan, () => assert.fail('A coin was minted')),
    reason,
  );
};

// 1. Before the handover, and for other program bytes, neither command sends a transaction.
await both(approval, /not the upgrade authority/);
const handover = handoverInstruction(gachaProgram, payer.publicKey);
// The preloaded program has a separate interim authority, not the program key.
handover.keys[1].pubkey = interim.publicKey;
await sendAndConfirmTransaction(connection, new Transaction().add(handover), [payer, interim], {
  commitment: 'finalized',
});
assert.ok((await readProgram(connection, gachaProgram))?.authority?.equals(payer.publicKey));
await both(otherBuild, /deployed program is not the approved build/);
await both({ ...approval, sha256: '00'.repeat(32) }, /local gacha.so is not the approved build/);
await assert.rejects(createPool(approval, interim, plan), /not the approved admin/);
await assert.rejects(
  seedCoins(approval, payer, plan, () => assert.fail('A coin was minted')),
  /Run initialize first/,
);
assert.equal(await transactions(), 0);
console.log(JSON.stringify({ case: 'pool: refused without a transaction' }));

// 2. After both checks the pool and the coins cost what the plan says, and a repeat costs nothing.
const [empty, byte] = await Promise.all(
  [0, 1].map((bytes) => connection.getMinimumBalanceForRentExemption(bytes)),
);
const { total } = poolCost(plan, null, (bytes) => empty + bytes * (byte - empty));
const before = await exactBalance();
assert.ok(await createPool(approval, payer, plan));
const minted: number[] = [];
await seedCoins(approval, payer, plan, (serials) => minted.push(...serials));
assert.deepEqual(minted, [1, 2, 3, 4, 5, 6, 7]);
const pool = await readPool(connection);
assert.equal(pool?.seeded, 7);
assert.equal(Buffer.from(pool.root).toString('hex'), plan.inventoryHash, 'The program computed another root');
const spent = Number(before - (await exactBalance()));
assert.equal(spent, total);
assert.equal(await createPool(approval, payer, plan), null);
await seedCoins(approval, payer, plan, () => assert.fail('A coin was minted twice'));
assert.equal(await exactBalance(), before - BigInt(spent));
console.log(JSON.stringify({ case: 'pool: created after the checks', spent }));

const finalized = new Connection(rpc, 'finalized');
for (let i = 0; i < 60 && (await readPool(finalized))?.seeded !== 7; i++) await Bun.sleep(1000);
assert.equal((await readPool(finalized))?.seeded, 7, 'The coins are not finalized after 60 seconds');
console.log(`E2E PASS gacha-pool: ${((performance.now() - started) / 1000).toFixed(0)} seconds`);
