import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Connection, Keypair, PublicKey, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import clusters from '../client/clusters.json' with { type: 'json' };
import { INVENTORY_SIZE, decodeInventory, drawInstruction, initializeInstruction, inventoryAddress } from '../client/gacha.mjs';

// Exhaust only the throwaway validator started by scripts/test-validator.sh.
const connection = new Connection('http://127.0.0.1:18899', 'confirmed');
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(await readFile(process.argv[2], 'utf8'))));
const program = new PublicKey(clusters.devnet.programId);
const send = (...ix) => sendAndConfirmTransaction(connection, new Transaction().add(...ix), [payer], { commitment: 'confirmed' });
const draw = count => drawInstruction(program, payer.publicKey, count);
const inventory = async () => decodeInventory(program, await connection.getAccountInfo(inventoryAddress(program)));
const before = await inventory();
assert.equal(before.count, 1);
assert.equal((await connection.simulateTransaction(new Transaction().add(draw(0)), [payer])).value.err.InstructionError[1].Custom, 2);
assert.ok((await connection.simulateTransaction(new Transaction().add(initializeInstruction(program, payer.publicKey)), [payer])).value.err);
assert.deepEqual(await inventory(), before);
for (let count = 1; count < INVENTORY_SIZE; count += 6) {
  await send(...Array.from({ length: Math.min(6, INVENTORY_SIZE - count) }, (_, i) => draw(count + i)));
}
const end = await inventory();
assert.equal(end.remaining, 0);
assert.equal(new Set(end.assignments.map(row => row.draw)).size, INVENTORY_SIZE);
assert.equal(new Set(end.assignments.map(row => row.coin)).size, INVENTORY_SIZE);
assert.equal((await connection.simulateTransaction(new Transaction().add(draw(0)), [payer])).value.err.InstructionError[1].Custom, 1);
assert.deepEqual(await inventory(), end);
console.log('32 distinct whole-coin assignments. Stale draw, repeated initialization and sold-out draw rejected.');
