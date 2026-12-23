import { expect, test } from 'bun:test';
import {
  Connection,
  Keypair,
  SystemProgram,
  Transaction,
  type TransactionInstruction,
} from '@solana/web3.js';
import { configureEcvrfInstruction, poolAddress } from '../client/gacha.mjs';
import { checkEnrollment, checkEnrollmentTransaction } from './enroll-ecvrf.ts';

// The settlement worker's createProverCheck returned this proof for the public RFC 8032 test 1 seed.
const enrollment = {
  deployment: '11'.repeat(32),
  publicKey: 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
  checkNumber: '7',
  proof:
    '873851c3e88d055d3001088cc788870a5cb3e138c69f26f01c17aa41c77ff579a33c4defd28f2648b4d7aa2051ceeb88' +
    'b608531c7777ae4ec053710ce053039d19fef52415837a32a3283a9bb20be409',
};
const otherKey = '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c';
const settings = ({ deployment, publicKey } = enrollment) => ({
  ECVRF_DEPLOYMENT_ID: deployment,
  ECVRF_PUBLIC_KEY: publicKey,
});
const check = (change: Partial<typeof enrollment>) => () => {
  const changed = { ...enrollment, ...change };
  checkEnrollment(changed, settings(changed));
};

test('an enrollment needs a worker proof for the same public key and number', () => {
  check({})();
  expect(check({ publicKey: otherKey })).toThrow('does not belong');
  expect(check({ checkNumber: '8' })).toThrow('does not belong');
  expect(check({ proof: enrollment.proof.replace(/9$/, '8') })).toThrow('does not belong');
  expect(check({ proof: 'ff'.repeat(80) })).toThrow('does not belong');
  expect(check({ proof: enrollment.proof.slice(2) })).toThrow('80 bytes');
  expect(check({ deployment: '00'.repeat(32) })).toThrow('deployment ID');
});

test('an enrollment needs the settings of the deployed worker', () => {
  expect(() => checkEnrollment(enrollment, {})).toThrow('another deployment ID');
  const other = settings({ ...enrollment, deployment: '22'.repeat(32) });
  expect(() => checkEnrollment(enrollment, other)).toThrow('another deployment ID');
  const key = settings({ ...enrollment, publicKey: otherKey });
  expect(() => checkEnrollment(enrollment, key)).toThrow('another public key');
});

test('the signed enrollment registers only these values for the fixed pool', async () => {
  const [admin, other] = [Keypair.generate(), Keypair.generate()];
  const connection = new Connection('http://127.0.0.1:1');
  const instruction = (publicKey = enrollment.publicKey, signer = admin, pool = poolAddress) =>
    configureEcvrfInstruction(connection, signer.publicKey, pool, enrollment.deployment, publicKey);
  const signed = (signer: Keypair, ...instructions: TransactionInstruction[]) => {
    const blockhash = other.publicKey.toBase58();
    const transaction = new Transaction({ feePayer: signer.publicKey, blockhash, lastValidBlockHeight: 1 });
    transaction.add(...instructions);
    transaction.sign(signer);
    return () => checkEnrollmentTransaction(transaction.serialize(), admin.publicKey, enrollment);
  };
  signed(admin, await instruction())();
  expect(signed(admin, await instruction(otherKey))).toThrow('other values');
  expect(signed(other, await instruction(undefined, other))).toThrow('another account');
  const machine = await instruction(undefined, admin, other.publicKey);
  expect(signed(admin, machine)).toThrow('another account');
  const transfer = SystemProgram.transfer({
    fromPubkey: admin.publicKey,
    toPubkey: other.publicKey,
    lamports: 1,
  });
  expect(signed(admin, await instruction(), transfer)).toThrow('one instruction');
  expect(signed(admin, transfer)).toThrow('another program');
});
