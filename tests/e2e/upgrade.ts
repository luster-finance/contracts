import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Connection, PublicKey } from '@solana/web3.js';
import { inventoryProgram, poolAddress, readPool } from '../../client/inventory-draw.mjs';

export async function upgradeInventory(c: Connection, weighted: PublicKey[]) {
  assert.equal(new URL(c.rpcEndpoint).hostname, '127.0.0.1');
  const pool = await readPool(c);
  assert.ok(pool && pool.settled === 0 && pool.queue.length === 2);
  const keys = [poolAddress, ...pool.queue, ...weighted];
  const before = await c.getMultipleAccountsInfo(keys);
  assert.ok(before.every((x) => x !== null));
  const payer = process.env.ANCHOR_WALLET!;
  const dir = dirname(payer),
    buffer = join(dir, 'upgrade-buffer.json');
  execFileSync('solana-keygen', ['new', '--no-bip39-passphrase', '--silent', '-o', buffer]);
  const cli = ['-u', c.rpcEndpoint, '-k', payer, '--commitment', 'confirmed', 'program'];
  function checkImage(path: string, name: string) {
    const file = join(dir, name);
    execFileSync('solana', [...cli, 'dump', inventoryProgram.toBase58(), file]);
    const got = readFileSync(file),
      want = readFileSync(path);
    assert.ok(got.subarray(0, want.length).equals(want) && got.subarray(want.length).every((x) => x === 0));
  }
  checkImage('.demo/vrf/pr18/inventory_draw.so', 'before.so');
  const head = 'target/deploy/inventory_draw.so';
  const deployed = execFileSync(
    'solana',
    [
      ...cli,
      'deploy',
      head,
      '--program-id',
      inventoryProgram.toBase58(),
      '--buffer',
      buffer,
      '--upgrade-authority',
      payer,
      '--use-rpc',
    ],
    { encoding: 'utf8' },
  );
  const signature = /Signature: (\w+)/.exec(deployed)?.[1];
  assert.ok(signature);
  assert.equal((await c.confirmTransaction(signature, 'finalized')).value.err, null);
  checkImage(head, 'after.so');
  const after = await c.getMultipleAccountsInfo(keys, 'finalized');
  assert.deepEqual(
    after.map((x) => x?.data),
    before.map((x) => x?.data),
  );
  console.log(
    'PR #18 pending accounts preserved',
    signature,
    keys.map((k) => k.toBase58()),
  );
}
