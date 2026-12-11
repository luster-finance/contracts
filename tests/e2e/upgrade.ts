import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type Connection, PublicKey } from '@solana/web3.js';
import { gachaProgram, poolAddress, readPool } from '../../client/gacha.mjs';

export async function upgradeGacha(c: Connection, weighted: PublicKey[]) {
  assert.equal(new URL(c.rpcEndpoint).hostname, '127.0.0.1');
  const pool = await readPool(c);
  assert.ok(pool && pool.settled === 0 && pool.queue.length === 2);
  const keys = [gachaProgram, poolAddress, ...pool.queue, ...weighted];
  const before = await c.getMultipleAccountsInfo(keys);
  assert.ok(before.every((x) => x !== null));
  const payer = process.env.ANCHOR_WALLET!;
  const dir = dirname(payer),
    buffer = join(dir, 'upgrade-buffer.json');
  execFileSync('solana-keygen', ['new', '--no-bip39-passphrase', '--silent', '-o', buffer]);
  const cli = ['-u', c.rpcEndpoint, '-k', payer, '--commitment', 'confirmed', 'program'];
  const address = gachaProgram.toBase58();
  const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
  const [programData] = PublicKey.findProgramAddressSync([gachaProgram.toBytes()], loader);
  const authority = execFileSync('solana-keygen', ['pubkey', payer], { encoding: 'utf8' }).trim();

  function checkAuthority() {
    const info = JSON.parse(
      execFileSync('solana', [...cli, 'show', address, '--output', 'json'], { encoding: 'utf8' }),
    );
    assert.equal(info.programdataAddress, programData.toBase58());
    assert.equal(info.authority, authority);
  }

  function checkImage(path: string, name: string) {
    const file = join(dir, name);
    execFileSync('solana', [...cli, 'dump', address, file]);
    const got = readFileSync(file),
      want = readFileSync(path);
    assert.ok(got.subarray(0, want.length).equals(want) && got.subarray(want.length).every((x) => x === 0));
  }
  checkAuthority();
  checkImage('.demo/vrf/pr18/inventory_draw.so', 'before.so');
  const head = 'target/deploy/gacha.so';
  const deployed = execFileSync(
    'solana',
    [
      ...cli,
      'deploy',
      head,
      '--program-id',
      address,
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
  checkAuthority();
  checkImage(head, 'after.so');
  const after = await c.getMultipleAccountsInfo(keys, 'finalized');
  assert.ok(after.every((x) => x !== null));
  const state = ({ data, executable, lamports, owner }: NonNullable<(typeof before)[number]>) => ({
    data,
    executable,
    lamports,
    owner: owner.toBase58(),
  });
  assert.deepEqual(after.map(state), before.map(state));
  console.log(
    'PR #18 → Gacha upgrade preserved program data address, authority and pending accounts',
    signature,
    keys.map((k) => k.toBase58()),
  );
}
