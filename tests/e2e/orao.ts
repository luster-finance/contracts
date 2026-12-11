import { createPrivateKey, sign } from 'node:crypto';
import {
  Keypair,
  PublicKey,
  Ed25519Program,
  TransactionInstruction,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
} from '@solana/web3.js';
import { digest, oracleNetwork, oraoProgram } from '../../client/inventory-draw.mjs';
export const signBytes = (key: Keypair, data: Uint8Array) =>
  sign(
    null,
    data,
    createPrivateKey({
      format: 'der',
      type: 'pkcs8',
      key: Buffer.concat([
        Buffer.from('302e020100300506032b657004220420', 'hex'),
        key.secretKey.subarray(0, 32),
      ]),
    }),
  );
const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({
  pubkey,
  isWritable,
  isSigner,
});
const oracleIx = (name: string, keys: ReturnType<typeof meta>[], args = Buffer.alloc(0)) =>
  new TransactionInstruction({
    programId: oraoProgram,
    keys,
    data: Buffer.concat([digest('global:' + name).subarray(0, 8), args]),
  });
export async function startOrao(
  admin: Keypair,
  oracle: Keypair,
  buyer: PublicKey,
  treasury: PublicKey,
  send: (payer: Keypair, ...ix: TransactionInstruction[]) => Promise<string>,
) {
  const args = Buffer.alloc(77);
  args.writeBigUInt64LE(300000n);
  admin.publicKey.toBuffer().copy(args, 8);
  args.writeUInt32LE(1, 40);
  oracle.publicKey.toBuffer().copy(args, 44);
  await send(
    admin,
    oracleIx(
      'init_network',
      [
        meta(admin.publicKey, true, true),
        meta(oracleNetwork, true),
        meta(treasury),
        meta(SystemProgram.programId),
      ],
      args,
    ),
  );
  return async function fulfillOracle(seed: Uint8Array, randomness: PublicKey) {
    const sig = signBytes(oracle, Buffer.from(seed));
    await send(
      admin,
      Ed25519Program.createInstructionWithPublicKey({
        publicKey: oracle.publicKey.toBytes(),
        message: Uint8Array.from(seed),
        signature: sig,
      }),
      oracleIx('fulfill_v2', [
        meta(admin.publicKey, true, true),
        meta(SYSVAR_INSTRUCTIONS_PUBKEY),
        meta(oracleNetwork, true),
        meta(randomness, true),
        meta(buyer, true),
        meta(SystemProgram.programId),
      ]),
    );
    return sig;
  };
}
