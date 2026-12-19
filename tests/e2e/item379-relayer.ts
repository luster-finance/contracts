import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { Connection, Keypair, PublicKey } from '@solana/web3.js';
import { readEcvrfAdmissionState, settleEcvrfInstruction } from '../../client/gacha.mjs';
import type { Draw, Snapshot } from '../../indexer/model';
import { createEcvrfRelayer } from '../../scripts/ecvrf-relayer';

const [, , pool, receipt, mode] = process.argv;

function loopback(name: string) {
  const url = new URL(process.env[name]!);
  assert.equal(url.protocol, 'http:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.ok(url.port);
  return url.origin;
}

const connection = new Connection(loopback('ANCHOR_PROVIDER_URL'), 'confirmed');
const indexer = loopback('INDEXER_TEST_URL');
const payer = Keypair.fromSecretKey(Uint8Array.from(await Bun.file(process.env.ANCHOR_WALLET!).json()));

async function readDraw(id: string): Promise<Snapshot<Draw>> {
  const response = await fetch(`${indexer}/draws/${id}`, { redirect: 'error' });
  assert.equal(response.status, 200);
  return response.json();
}

let signed = 0;
const settle = createEcvrfRelayer({
  connection,
  pool: new PublicKey(pool),
  deployment: Buffer.alloc(32, 97).toString('hex'),
  readDraw,
  proverSeed: Buffer.alloc(32, 79),
  feePayer: {
    publicKey: payer.publicKey,
    async signTransaction(transaction) {
      signed++;
      transaction.sign(payer);
      return transaction;
    },
  },
});

async function run() {
  const result = await settle(receipt);
  if (mode !== 'settle') {
    assert.ok(mode === 'expired' || mode === 'refunded');
    assert.deepEqual(result, { status: mode });
    assert.equal(signed, 0);
    return { ...result, signed };
  }

  assert.equal(result.status, 'submitted');
  const { signature } = result;
  for (let attempt = 0; attempt < 180; attempt++) {
    const tx = await connection.getTransaction(signature, {
      commitment: 'finalized',
      maxSupportedTransactionVersion: 0,
    });
    if (tx === null) {
      await Bun.sleep(250);
      continue;
    }
    assert.equal(tx.meta?.err, null);
    appendFileSync(
      process.env.ITEM379_FINALIZED!,
      JSON.stringify({ case: 'finalized settle and delivery', signature, slot: tx.slot, receipt }) + '\n',
    );
    const [retried, concurrent] = await Promise.all([settle(receipt), settle(receipt)]);
    assert.deepEqual(concurrent, retried);
    assert.equal(retried.status, 'settled');
    assert.equal(signed, 1);

    const { data } = await readDraw(receipt);
    assert.ok(data.ecvrf);
    const { record } = await readEcvrfAdmissionState(connection, data.ecvrf.admission);
    assert.ok(record.settlement);
    const retry = await settleEcvrfInstruction(
      connection,
      payer.publicKey,
      new PublicKey(receipt),
      Uint8Array.from(record.settlement.proof),
    );
    assert.equal(retry, null);
    return { ...retried, signature, slot: tx.slot, signed, sdkRetryInstruction: null };
  }
  throw new Error(`Finalized settlement unavailable for ${signature}`);
}

console.log(JSON.stringify(await run()));
