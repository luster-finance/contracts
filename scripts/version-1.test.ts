import { expect, test } from 'bun:test';
import { ed25519 } from '@noble/curves/ed25519';
import { Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import bs58 from 'bs58';
import devnet from '../tests/fixtures/devnet-version-1.json';
import { encodeVersion1, signVersion1 } from './version-1';

test('a transaction of Devnet is written with the same bytes', () => {
  const { message, signatures } = devnet.json.transaction;
  const { transactionConfig, accountKeys, ...rest } = message;
  const encoded = encodeVersion1(
    { ...rest, accountKeys: accountKeys.map((key) => new PublicKey(key)) },
    transactionConfig,
  );
  const signature = bs58.decode(signatures[0]);
  expect(Buffer.concat([encoded, signature]).toString('base64')).toBe(devnet.base64);
  expect(ed25519.verify(signature, encoded, new PublicKey(accountKeys[0]).toBytes())).toBe(true);
});

test('the fee payer signs the message', () => {
  const signer = Keypair.generate();
  const { publicKey } = signer;
  const transaction = new Transaction({
    feePayer: publicKey,
    blockhash: PublicKey.default.toBase58(),
    lastValidBlockHeight: 1,
  }).add(SystemProgram.transfer({ fromPubkey: publicKey, toPubkey: PublicKey.default, lamports: 1 }));
  const { signature, serialized } = signVersion1(transaction, signer);
  expect(serialized.subarray(-64)).toEqual(Buffer.from(bs58.decode(signature)));
  expect(ed25519.verify(serialized.subarray(-64), serialized.subarray(0, -64), publicKey.toBytes())).toBe(
    true,
  );
});
