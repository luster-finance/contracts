import { expect, test } from 'bun:test';
import { Keypair, SystemProgram, Transaction, type TransactionInstruction } from '@solana/web3.js';
import { checkHandover, deployFees, handoverInstruction } from './deploy-gacha.ts';

const [admin, program, other] = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
const blockhash = Keypair.generate().publicKey.toBase58();

function signed(instructions: TransactionInstruction[], signers: Keypair[], feePayer = signers[0]) {
  const transaction = new Transaction({ feePayer: feePayer.publicKey, blockhash, lastValidBlockHeight: 1 });
  transaction.add(...instructions);
  transaction.sign(...signers);
  return transaction.serialize({ requireAllSignatures: false });
}
const check = (raw: Uint8Array) => () => checkHandover(raw, program.publicKey, admin.publicKey);
const handover = handoverInstruction(program.publicKey, admin.publicKey);

test('the handover is accepted only when it gives this program to the admin', () => {
  check(signed([handover], [admin, program]))();

  const toOther = handoverInstruction(program.publicKey, other.publicKey);
  expect(check(signed([toOther], [admin, program, other]))).toThrow('new authority');
  const fromOther = handoverInstruction(other.publicKey, admin.publicKey);
  expect(check(signed([fromOther], [admin, other]))).toThrow('current authority');
  expect(check(signed([handover], [other, program, admin]))).toThrow('another fee payer');
});

test('the handover rejects another instruction, opcode or program', () => {
  const transfer = SystemProgram.transfer({
    fromPubkey: admin.publicKey,
    toPubkey: other.publicKey,
    lamports: 1,
  });
  expect(check(signed([handover, transfer], [admin, program]))).toThrow('one instruction');
  expect(check(signed([transfer], [admin]))).toThrow('another program');
  // SetAuthority accepts a new authority that did not sign.
  handover.data = Buffer.from([4, 0, 0, 0]);
  expect(check(signed([handover], [admin, program]))).toThrow('not SetAuthorityChecked');
  handover.data = Buffer.from([7, 0, 0, 0]);
});

test('the handover rejects a missing signature', () => {
  const transaction = new Transaction({ feePayer: admin.publicKey, blockhash, lastValidBlockHeight: 1 });
  transaction.add(handover);
  transaction.partialSign(admin);
  expect(check(transaction.serialize({ requireAllSignatures: false }))).toThrow('invalid signature');
});

test('the fee estimate counts missing writes and the writes that already landed', () => {
  const binary = Buffer.alloc(864 * 3 + 1, 1);
  const none = deployFees(binary, null, 0);
  const half = Buffer.alloc(binary.length);
  binary.copy(half, 0, 0, 864 * 2);
  const write = deployFees(binary, null, 1) - none;
  expect(none - deployFees(binary, binary, 0)).toBe(4 * write);
  expect(deployFees(binary, half, 2)).toBe(none);
});
