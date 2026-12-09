import type { TransactionInstruction } from '@solana/web3.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Connection, Keypair, Transaction, sendAndConfirmTransaction } from '@solana/web3.js';
import {
  coreProgram,
  programId,
  readInventory,
  readDraw,
  initializeInstruction,
  drawInstruction,
} from '../client/coin-nft.mjs';
import clusters from '../client/clusters.json' with { type: 'json' };

const hex = process.argv[2];
assert.match(hex ?? '', /^[0-9a-f]{32}$/i, 'Supply a 32-hex-digit request ID. Reuse it on retries.');
const requestId = new Uint8Array(Buffer.from(hex, 'hex'));
const conn = new Connection(clusters.devnet.rpc, 'finalized');
assert.equal(await conn.getGenesisHash(), clusters.devnet.genesisHash);
for (const id of [programId, coreProgram]) {
  assert.ok((await conn.getAccountInfo(id))?.executable, 'Missing Devnet executable ' + id);
}
const payer = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(process.env.DEMO_PAYER!, 'utf8'))),
);
const recipient = payer.publicKey;
const send = (instruction: TransactionInstruction) =>
  sendAndConfirmTransaction(conn, new Transaction().add(instruction), [payer], {
    commitment: 'finalized',
    preflightCommitment: 'confirmed',
  });
let initializeSignature, drawSignature;
if (!(await readInventory(conn))) {
  try {
    initializeSignature = await send(await initializeInstruction(conn, recipient));
  } catch (err) {
    if (!(await readInventory(conn))) throw err;
  }
}
let coin = await readDraw(conn, recipient, requestId);
if (!coin) {
  try {
    drawSignature = await send(await drawInstruction(conn, recipient, requestId));
  } catch (err) {
    if (!(await readDraw(conn, recipient, requestId))) throw err;
  }
  coin = await readDraw(conn, recipient, requestId);
}
assert.ok(coin, 'Finalized draw receipt is unavailable');
console.log(
  JSON.stringify({ programId, requestId: hex, initializeSignature, drawSignature, ...coin }, null, 2),
);
