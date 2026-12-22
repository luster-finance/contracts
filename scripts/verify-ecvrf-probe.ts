import assert from 'node:assert/strict';
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';
import { z } from 'zod';
import tickets from '../tests/fixtures/ecvrf-contract.json';
import vectors from '../tests/fixtures/ecvrf-probe/rfc9381-appendix-b3.json';

const [payerPath, programAddress] = z.tuple([z.string().min(1), z.string().min(1)]).parse(Bun.argv.slice(2));
const url = new URL(process.env.ANCHOR_PROVIDER_URL ?? 'http://127.0.0.1:24609');
if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) {
  throw new Error('Use the local validator RPC');
}
const secret = z
  .array(z.number().int().min(0).max(255))
  .length(64)
  .parse(await Bun.file(payerPath).json());
const payer = Keypair.fromSecretKey(Uint8Array.from(secret));
const program = new PublicKey(programAddress);
const connection = new Connection(url.origin, 'confirmed');
const cases = [
  ...vectors,
  ...tickets.map((ticket) => ({
    label: ticket.kind,
    pk: ticket.publicKey,
    alpha: ticket.input,
    proof: ticket.proof,
    beta: ticket.output,
  })),
];

for (const { label, pk, alpha, proof, beta } of cases) {
  const valid = Buffer.from(pk + proof + beta + alpha, 'hex');
  const mutated = (offset: number) => {
    const bytes = Buffer.from(valid);
    bytes[offset] ^= 1;
    return bytes;
  };
  const { blockhash } = await connection.getLatestBlockhash();
  for (const [name, data] of [
    ['valid', valid],
    ['invalid-proof', mutated(66)],
    ['invalid-output', mutated(112)],
    ['invalid-key', mutated(0)],
    ['invalid-input', Buffer.concat([valid, Buffer.from([1])])],
  ] as const) {
    const tx = new Transaction({ recentBlockhash: blockhash, feePayer: payer.publicKey }).add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
      new TransactionInstruction({ programId: program, keys: [], data }),
    );
    tx.sign(payer);
    const { context, value } = await connection.simulateTransaction(tx);
    assert.deepEqual(
      value.err,
      name === 'valid' ? null : { InstructionError: [1, 'InvalidInstructionData'] },
      `${label} ${name}`,
    );
    console.log(
      JSON.stringify({
        vector: label,
        test: name,
        slot: context.slot,
        units: value.unitsConsumed,
        error: value.err,
      }),
    );
  }
}
