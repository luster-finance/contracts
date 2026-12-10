import type { TransactionInstruction } from '@solana/web3.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import { TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotentInstruction } from '@solana/spl-token';
import {
  associatedTokenAddress,
  initializePaidInstruction,
  paidConfigAddress,
  programId,
  readPaidConfig,
  updatePaidConfigInstruction,
} from '../client/payments.mjs';
import clusters from '../client/clusters.json' with { type: 'json' };

export const devnetUsdc = new PublicKey('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');
const readKey = (path: string | undefined) => {
  assert.ok(path, 'Provide the signing key path');
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8'))));
};
const conn = new Connection(clusters.devnet.rpc, 'confirmed');
assert.equal(await conn.getGenesisHash(), clusters.devnet.genesisHash);
assert.ok((await conn.getAccountInfo(programId))?.executable, 'Missing Devnet executable ' + programId);
const payer = readKey(process.env.DEMO_PAYER);
const send = (...instructions: TransactionInstruction[]) =>
  sendAndConfirmTransaction(conn, new Transaction().add(...instructions), [payer], {
    commitment: 'finalized',
    preflightCommitment: 'confirmed',
  });
const [command, ...args] = process.argv.slice(2);

if (command === 'setup') {
  const quoteSigner = new PublicKey(args[0]);
  const treasury = new PublicKey(args[1]);
  const out: Record<string, string> = {
    programId: programId.toBase58(),
    config: paidConfigAddress.toBase58(),
    quoteSigner: quoteSigner.toBase58(),
    treasury: treasury.toBase58(),
  };
  const floor = 50_000_000;
  const balance = await conn.getBalance(treasury);
  if (balance < floor) {
    out.fundSignature = await send(
      SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: treasury,
        lamports: floor - balance,
      }),
    );
  }
  const ata = associatedTokenAddress(treasury, devnetUsdc, TOKEN_PROGRAM_ID);
  out.treasuryUsdc = ata.toBase58();
  if (!(await conn.getAccountInfo(ata))) {
    out.ataSignature = await send(
      createAssociatedTokenAccountIdempotentInstruction(
        payer.publicKey,
        ata,
        treasury,
        devnetUsdc,
        TOKEN_PROGRAM_ID,
      ),
    );
  }
  const config = await readPaidConfig(conn);
  if (!config) {
    out.initializeSignature = await send(
      await initializePaidInstruction(conn, payer.publicKey, quoteSigner, treasury),
    );
  } else if (!config.quoteSigner.equals(quoteSigner) || !config.treasury.equals(treasury)) {
    out.updateSignature = await send(
      await updatePaidConfigInstruction(conn, payer.publicKey, quoteSigner, treasury),
    );
  }
  const final = await readPaidConfig(conn);
  assert.ok(final && final.quoteSigner.equals(quoteSigner) && final.treasury.equals(treasury));
  out.admin = final.admin.toBase58();
  console.log(JSON.stringify(out, null, 2));
} else {
  throw new Error('Usage: paid-devnet.ts setup <quoteSigner> <treasury>');
}
