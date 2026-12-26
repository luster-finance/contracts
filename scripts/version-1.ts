// Writes transactions in version 1 (SIMD-0385) for tests on a local validator. web3.js only reads them.
import { ed25519 } from '@noble/curves/ed25519';
import type { Keypair, Message, Transaction } from '@solana/web3.js';
import bs58 from 'bs58';

/** The limits that earlier versions take from instructions. The runtime ignores those instructions here. */
export type Version1Config = {
  priorityFee: number | null;
  computeUnitLimit: number | null;
  loadedAccountsDataSizeLimit: number | null;
  heapSize: number | null;
};
const generous: Version1Config = {
  priorityFee: null,
  computeUnitLimit: 1_400_000,
  loadedAccountsDataSizeLimit: 64 * 1024 * 1024,
  heapSize: null,
};

function numbers(bytes: number, ...values: (number | null)[]) {
  const out = Buffer.alloc(bytes * values.length);
  values.forEach((value, i) => out.writeUIntLE(value ?? 0, i * bytes, Math.min(bytes, 6)));
  return out;
}

/** The bytes that the signers sign. The signatures follow them, without a count. */
export function encodeVersion1(
  {
    header,
    accountKeys,
    recentBlockhash,
    instructions,
  }: Pick<Message, 'header' | 'accountKeys' | 'recentBlockhash' | 'instructions'>,
  config = generous,
) {
  const { priorityFee, computeUnitLimit, loadedAccountsDataSizeLimit, heapSize } = config;
  const small = [computeUnitLimit, loadedAccountsDataSizeLimit, heapSize];
  // The priority fee takes the first two bits, because it has eight bytes.
  const mask = small.reduce<number>(
    (bits, value, i) => bits | (value === null ? 0 : 4 << i),
    priorityFee === null ? 0 : 3,
  );
  const calls = instructions.map(({ programIdIndex, accounts, data }) => {
    const input = bs58.decode(data);
    return {
      head: Buffer.concat([Buffer.from([programIdIndex, accounts.length]), numbers(2, input.length)]),
      body: Buffer.concat([Buffer.from(accounts), input]),
    };
  });
  return Buffer.concat([
    Buffer.from([0x81, header.numRequiredSignatures]),
    Buffer.from([header.numReadonlySignedAccounts, header.numReadonlyUnsignedAccounts]),
    numbers(4, mask),
    bs58.decode(recentBlockhash),
    Buffer.from([instructions.length, accountKeys.length]),
    ...accountKeys.map((key) => key.toBuffer()),
    priorityFee === null ? Buffer.alloc(0) : numbers(8, priorityFee),
    numbers(4, ...small.filter((value) => value !== null)),
    ...calls.map(({ head }) => head),
    ...calls.map(({ body }) => body),
  ]);
}

/** Sign the same instructions in version 1. The fee payer is the only signer. */
export function signVersion1(transaction: Transaction, signer: Keypair) {
  const message = encodeVersion1(transaction.compileMessage());
  const signature = ed25519.sign(message, signer.secretKey.subarray(0, 32));
  return { signature: bs58.encode(signature), serialized: Buffer.concat([message, signature]) };
}
