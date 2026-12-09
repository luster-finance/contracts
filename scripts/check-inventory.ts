import type { TransactionInstruction } from '@solana/web3.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionMessage,
  VersionedTransaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import clusters from '../client/clusters.json' with { type: 'json' };
import {
  INVENTORY_SIZE,
  decodeInventory,
  drawInstruction,
  initializeInstruction,
  inventoryAddress,
} from '../client/gacha.mjs';

// Exhaust only the throwaway validator started by scripts/test-validator.sh.
const connection = new Connection(
  `http://127.0.0.1:${Number(process.env.DEMO_LOCAL_PORT ?? 18899)}`,
  'confirmed',
);
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(await readFile(process.argv[2], 'utf8'))));
const program = new PublicKey(clusters.devnet.programId);
const send = (...ix: TransactionInstruction[]) =>
  sendAndConfirmTransaction(connection, new Transaction().add(...ix), [payer], { commitment: 'confirmed' });
const draw = (count: number) => drawInstruction(program, payer.publicKey, count);
const inventory = async () =>
  decodeInventory(program, await connection.getAccountInfo(inventoryAddress(program)));
async function rejectedInstruction(ix: TransactionInstruction) {
  // A distinct message reaches the program even when the validator is still on the original blockhash.
  const { blockhash } = await connection.getLatestBlockhash('confirmed');
  const message = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: blockhash,
    instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }), ix],
  });
  const tx = new VersionedTransaction(message.compileToLegacyMessage());
  tx.sign([payer]);
  return (await connection.simulateTransaction(tx, { sigVerify: true, commitment: 'confirmed' })).value.err;
}
const before = await inventory();
assert.equal(before.count, 1);
assert.deepEqual(await rejectedInstruction(draw(0)), { InstructionError: [1, { Custom: 2 }] });
assert.deepEqual(await rejectedInstruction(initializeInstruction(program, payer.publicKey)), {
  InstructionError: [1, 'AccountAlreadyInitialized'],
});
assert.deepEqual(await inventory(), before);
for (let count = 1; count < INVENTORY_SIZE; count += 6) {
  await send(...Array.from({ length: Math.min(6, INVENTORY_SIZE - count) }, (_, i) => draw(count + i)));
}
const end = await inventory();
assert.equal(end.remaining, 0);
assert.equal(new Set(end.assignments.map((row) => row.draw)).size, INVENTORY_SIZE);
assert.equal(new Set(end.assignments.map((row) => row.coin)).size, INVENTORY_SIZE);
assert.deepEqual(await rejectedInstruction(draw(0)), { InstructionError: [1, { Custom: 1 }] });
assert.deepEqual(await inventory(), end);
console.log(
  '32 distinct whole-coin assignments. Stale draw, repeated initialization and sold-out draw rejected.',
);
