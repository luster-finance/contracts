import type { TransactionInstruction } from '@solana/web3.js';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  decodeInventory,
  drawInstruction,
  initializeInstruction,
  inventoryAddress,
} from '../client/gacha.mjs';
import clusters from '../client/clusters.json' with { type: 'json' };

const [cluster = 'devnet', explicitKeyFile] = process.argv.slice(2);
const keyFile = explicitKeyFile ?? (cluster === 'testnet' ? undefined : process.env.DEMO_PAYER);
const localPort = Number(process.env.DEMO_LOCAL_PORT ?? 18899);
if (cluster !== 'local' && cluster !== 'devnet' && cluster !== 'testnet') throw new Error('Unknown cluster');
const config =
  cluster === 'local'
    ? { rpc: `http://127.0.0.1:${localPort}`, programId: clusters.devnet.programId }
    : clusters[cluster];
if (!keyFile) {
  throw new Error(
    'Set DEMO_PAYER in .env or pass a dedicated keypair: bun scripts/draw.ts [cluster] [keypair]',
  );
}
const connection = new Connection(config.rpc, 'confirmed');
if (cluster !== 'local') assert.equal(await connection.getGenesisHash(), clusters[cluster].genesisHash);
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(await readFile(keyFile, 'utf8'))));
const program = new PublicKey(config.programId);
const inventory = inventoryAddress(program);
assert.ok((await connection.getAccountInfo(program))?.executable, 'Program is not deployed');
const submit = (...instructions: TransactionInstruction[]) =>
  sendAndConfirmTransaction(connection, new Transaction().add(...instructions), [payer], {
    commitment: 'confirmed',
    preflightCommitment: 'confirmed',
  });
const read = () => connection.getAccountInfo(inventory);
let initializeSignature = null;
const existing = await read();
if (!existing || (existing.owner.equals(SystemProgram.programId) && existing.data.length === 0)) {
  initializeSignature = await submit(initializeInstruction(program, payer.publicKey));
  console.error('Initialized inventory', initializeSignature);
}
const { count } = decodeInventory(program, await read());
const drawSignature = await submit(drawInstruction(program, payer.publicKey, count));
console.error('Confirmed draw', drawSignature);
const result = decodeInventory(program, await read());
const assignment = result.assignments.find((row) => row.draw === count + 1);
assert.equal(assignment?.recipient, payer.publicKey.toBase58());
console.log(
  JSON.stringify(
    {
      cluster,
      programId: program.toBase58(),
      inventory: inventory.toBase58(),
      initializeSignature,
      drawSignature,
      ...assignment,
      remainingAtRead: result.remaining,
    },
    null,
    2,
  ),
);
