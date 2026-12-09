import type { TransactionInstruction } from '@solana/web3.js';
import { Program } from '@anchor-lang/core';
import issuerIdl from '../client/idl/coin_nft.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ComputeBudgetProgram, Connection, Keypair, SystemProgram, Transaction } from '@solana/web3.js';
import {
  inventoryAddress,
  nftIssuer,
  coreProgram,
  drawAddresses,
  drawInstruction,
  initializeInstruction,
  readDraw,
  readInventory,
} from '../client/coin-nft.mjs';

const rpc = process.env.ANCHOR_PROVIDER_URL;
assert.ok(rpc);
assert.equal(new URL(rpc).hostname, '127.0.0.1', 'Tests exhaust only isolated local inventory');
const connection = new Connection(rpc, 'confirmed');
const payer = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(process.env.ANCHOR_WALLET!, 'utf8'))),
);
let sequence = 0;
async function execute(signer: Keypair, instruction: TransactionInstruction) {
  const block = await connection.getLatestBlockhash();
  const tx = new Transaction({ feePayer: signer.publicKey, ...block }).add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 250000 + ++sequence }),
    instruction,
  );
  tx.sign(signer);
  const signature = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  const result = await connection.confirmTransaction({ signature, ...block }, 'confirmed');
  return { signature, err: result.value.err };
}
async function draw(signer: Keypair, id: Uint8Array, issuance?: 'nft-program') {
  return execute(signer, await drawInstruction(connection, signer.publicKey, id, issuance));
}
const request = () => crypto.getRandomValues(new Uint8Array(16));
const remaining = async () => (await readInventory(connection))?.remaining;

assert.equal((await execute(payer, await initializeInstruction(connection, payer.publicKey))).err, null);
assert.equal(await remaining(), 32);

// A wallet signature for the asset cannot authorize a V2 issuance.
const directIssue = await new Program(issuerIdl, { connection }).methods
  .issue({ free: {} }, 1, Array.from(request()))
  .accountsStrict({
    recipient: payer.publicKey,
    asset: payer.publicKey,
    inventory: inventoryAddress,
    coreProgram,
    systemProgram: SystemProgram.programId,
  })
  .instruction();
const denied = await execute(payer, directIssue);
assert.ok(denied.err);
const deniedTx = await connection.getTransaction(denied.signature, { maxSupportedTransactionVersion: 0 });
assert.ok(deniedTx?.meta?.logMessages?.some((line) => line.includes('RequireKeysEqViolated')));

// The receipt has enough rent, but the Core CPI cannot finish funding the asset.
const low = Keypair.generate();
const receiptRent = await connection.getMinimumBalanceForRentExemption(89);
assert.equal(
  (
    await execute(
      payer,
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: low.publicKey,
        lamports: receiptRent + 10000,
      }),
    )
  ).err,
  null,
);
const unpaid = request();
const failed = await draw(low, unpaid, 'nft-program');
assert.ok(failed.err);
const details = await connection.getTransaction(failed.signature, { maxSupportedTransactionVersion: 0 });
assert.ok(details?.meta?.logMessages?.some((line) => line.includes('Program ' + coreProgram + ' invoke')));
assert.equal(await readDraw(connection, low.publicKey, unpaid), null);
assert.equal(await remaining(), 32);

const duplicate = request();
const race = await Promise.all([draw(payer, duplicate), draw(payer, duplicate)]);
assert.equal(race.filter((tx) => tx.err === null).length, 1);
const first = await readDraw(connection, payer.publicKey, duplicate);
assert.ok(first);
assert.equal(first.owner, payer.publicKey.toBase58());
assert.equal(first.metadata.category, 'image');
assert.ok(new URL(first.metadata.image).pathname.endsWith('.png'));
assert.equal(first.metadata.attributes.find((a) => a.trait_type === 'Serial')?.value, first.serial);
assert.equal(await remaining(), 31);
assert.ok((await draw(payer, duplicate)).err);
assert.deepEqual(await readDraw(connection, payer.publicKey, duplicate), first);
assert.equal(await remaining(), 31);

// A second funded wallet can deliberately reuse the bytes under its own signature.
assert.equal(
  (
    await execute(
      payer,
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: low.publicKey,
        lamports: 100000000,
      }),
    )
  ).err,
  null,
);
const issued = await draw(low, duplicate, 'nft-program');
assert.equal(issued.err, null);
const issuance = await connection.getTransaction(issued.signature, { maxSupportedTransactionVersion: 0 });
assert.ok(issuance?.meta?.logMessages?.includes(`Program ${nftIssuer} invoke [2]`));
assert.ok(issuance?.meta?.logMessages?.includes(`Program ${coreProgram} invoke [3]`));
const second = await readDraw(connection, low.publicKey, duplicate);
assert.ok(second);
assert.equal(second.owner, low.publicKey.toBase58());
assert.notEqual(first.asset, second.asset);

const coins = [first, second];
while (coins.length < 31) {
  const ids = Array.from({ length: Math.min(6, 31 - coins.length) }, request);
  const submissions = await Promise.all(ids.map((id) => draw(payer, id)));
  assert.ok(
    submissions.every((tx) => !tx.err),
    JSON.stringify(submissions),
  );
  for (const coin of await Promise.all(ids.map((id) => readDraw(connection, payer.publicKey, id)))) {
    assert.ok(coin);
    coins.push(coin);
  }
}
assert.equal(await remaining(), 1);
const last = [request(), request()];
const final = await Promise.all(last.map((id) => draw(payer, id)));
assert.equal(final.filter((tx) => !tx.err).length, 1);
const winner = final.findIndex((tx) => !tx.err);
const lastCoin = await readDraw(connection, payer.publicKey, last[winner]);
assert.ok(lastCoin);
coins.push(lastCoin);
const soldOut = final[1 - winner];
assert.deepEqual(soldOut.err, { InstructionError: [1, { Custom: 6000 }] });
assert.equal(await readDraw(connection, payer.publicKey, last[1 - winner]), null);
assert.equal(await remaining(), 0);
assert.equal(new Set(coins.map((c) => c.asset)).size, 32);
assert.deepEqual(
  coins.map((c) => c.serial).sort((a, b) => a - b),
  Array.from({ length: 32 }, (_, i) => i + 1),
);
const addresses = drawAddresses(payer.publicKey, duplicate);
assert.equal(addresses.asset.toBase58(), first.asset);
console.log(
  '32 unique Core assets and serials verified; duplicate and last-coin races, retry, owner, metadata, sold-out and CPI rollback passed.',
);
