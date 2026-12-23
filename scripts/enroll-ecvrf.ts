import { verifyVRF } from '@collectorcrypt/ecvrf';
import { Connection, type Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import clusters from '../client/clusters.json' with { type: 'json' };
import { configureEcvrfInstruction, gachaProgram, poolAddress, readPool } from '../client/gacha.mjs';
import idl from '../client/idl/gacha.json' with { type: 'json' };
import { DEVNET_ADMIN, DEVNET_PROGRAM, sol } from './deploy-gacha.ts';
import { devnetPayer } from './devnet-payer.ts';

const WORKER_SETTINGS = 'settler/wrangler.jsonc';
const ACCOUNT_BYTES = 72;
const TRANSACTION_FEE = 5_000;

const configAddress = PublicKey.findProgramAddressSync(
  [Buffer.from('ecvrf-config'), poolAddress.toBuffer()],
  gachaProgram,
)[0];
const discriminator = (entries: { name: string; discriminator: number[] }[], name: string) =>
  Buffer.from(entries.find((entry) => entry.name === name)!.discriminator);

export interface Enrollment {
  deployment: string;
  publicKey: string;
  /** Number and proof from the `prover-check` log line of the settlement worker. */
  checkNumber: string;
  proof: string;
}
export interface EnrollmentTarget {
  rpc: string;
  genesisHash: string;
  admin: PublicKey;
  /** The settings that the settlement worker is deployed with. */
  worker: { ECVRF_DEPLOYMENT_ID?: string; ECVRF_PUBLIC_KEY?: string };
}

/** Check the values and prove that the worker holds the seed of this public key. It needs no network. */
export function checkEnrollment(enrollment: Enrollment, worker: EnrollmentTarget['worker']) {
  const { deployment, publicKey, checkNumber, proof } = enrollment;
  assert.match(deployment, /^(?!0{64})[0-9a-f]{64}$/, 'The deployment ID must be 32 bytes in lowercase hex');
  assert.match(publicKey, /^[0-9a-f]{64}$/, 'The public key must be 32 bytes in lowercase hex');
  assert.match(checkNumber, /^[1-9][0-9]{0,15}$/, 'Invalid prover check number');
  assert.match(proof, /^[0-9a-f]{160}$/, 'The proof must be 80 bytes in lowercase hex');
  assert.equal(worker.ECVRF_DEPLOYMENT_ID, deployment, 'The worker has another deployment ID');
  assert.equal(worker.ECVRF_PUBLIC_KEY, publicKey, 'The worker has another public key');
  // The same message as the prover check of the settlement worker. No draw can have it as its input.
  const message = Buffer.from(`luster/gacha/ecvrf/settler-prover-check/1:${checkNumber}`);
  let valid = false;
  try {
    valid = verifyVRF(Buffer.from(publicKey, 'hex'), message, Buffer.from(proof, 'hex'));
  } catch {
    // The verifier throws on a malformed point.
  }
  assert.ok(valid, 'The proof does not belong to this public key and number');
}

/** Read a signed enrollment back from its bytes. It must only register these values for the fixed pool. */
export function checkEnrollmentTransaction(raw: Uint8Array, admin: PublicKey, enrollment: Enrollment) {
  const transaction = Transaction.from(raw);
  assert.equal(transaction.instructions.length, 1, 'The enrollment must have one instruction');
  const [{ programId, data, keys }] = transaction.instructions;
  assert.ok(programId.equals(gachaProgram), 'The enrollment calls another program');
  const values = Buffer.from(enrollment.deployment + enrollment.publicKey, 'hex');
  const expected = Buffer.concat([discriminator(idl.instructions, 'configure_ecvrf'), values]);
  assert.ok(data.equals(expected), 'The enrollment has other values');
  // Anchor encodes the absent weighted machine as the program ID.
  assert.deepEqual(
    keys.map(({ pubkey }) => pubkey.toBase58()),
    [admin, configAddress, poolAddress, poolAddress, gachaProgram, SystemProgram.programId].map((key) =>
      key.toBase58(),
    ),
    'The enrollment names another account',
  );
  assert.ok(transaction.feePayer?.equals(admin), 'The enrollment has another fee payer');
  assert.ok(transaction.verifySignatures(), 'The enrollment has an invalid signature');
}

export async function readEnrollment(connection: Connection) {
  const account = await connection.getAccountInfo(configAddress, 'finalized');
  if (!account) return null;
  assert.ok(account.owner.equals(gachaProgram), 'The enrollment account has another owner');
  assert.equal(account.data.length, ACCOUNT_BYTES, 'The enrollment account has another size');
  assert.ok(account.data.subarray(0, 8).equals(discriminator(idl.accounts, 'EcvrfConfig')));
  return {
    deployment: account.data.subarray(8, 40).toString('hex'),
    publicKey: account.data.subarray(40).toString('hex'),
  };
}

/** Register the public key of the fixed pool once. An equal registration succeeds without a transaction. */
export async function enroll(target: EnrollmentTarget, payer: Keypair, enrollment: Enrollment) {
  assert.ok(gachaProgram.equals(DEVNET_PROGRAM), 'The client IDL names another program');
  checkEnrollment(enrollment, target.worker);
  assert.ok(payer.publicKey.equals(target.admin), 'The payer is not the approved admin');
  const connection = new Connection(target.rpc, 'finalized');
  assert.equal(await connection.getGenesisHash(), target.genesisHash, 'The RPC serves another cluster');
  const pool = await readPool(connection);
  assert.ok(pool, 'The fixed pool does not exist');
  assert.ok(pool.admin.equals(target.admin), 'The fixed pool has another admin');

  const { deployment, publicKey } = enrollment;
  const matches = (found: Awaited<ReturnType<typeof readEnrollment>>) => {
    if (!found) return false;
    assert.deepEqual(found, { deployment, publicKey }, 'The pool is registered with other values');
    return true;
  };
  console.log('Program', gachaProgram.toBase58(), 'pool', poolAddress.toBase58());
  console.log('Deployment ID', deployment);
  console.log('Public key', publicKey);
  if (matches(await readEnrollment(connection))) {
    console.log('Already registered at finalized. Nothing was sent');
    return;
  }

  const [rent, balance] = await Promise.all([
    connection.getMinimumBalanceForRentExemption(ACCOUNT_BYTES),
    connection.getBalance(target.admin),
  ]);
  const cost = rent + TRANSACTION_FEE;
  console.log('Expected cost', sol(cost), 'and the payer holds', sol(balance));
  assert.ok(balance > cost, 'The payer cannot cover the registration. Nothing was sent');

  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
  const transaction = new Transaction({ feePayer: target.admin, blockhash, lastValidBlockHeight });
  transaction.add(
    await configureEcvrfInstruction(connection, target.admin, poolAddress, deployment, publicKey),
  );
  transaction.sign(payer);
  const raw = transaction.serialize();
  checkEnrollmentTransaction(raw, target.admin, enrollment);
  const signature = await connection.sendRawTransaction(raw, { preflightCommitment: 'confirmed' });
  console.log('Registration', signature);
  for (let i = 0; i < 90; i++) {
    if (matches(await readEnrollment(connection))) {
      console.log('Registered and verified at finalized');
      return;
    }
    await Bun.sleep(1000);
  }
  throw new Error('The registration is not finalized. Run the same command again');
}

if (import.meta.main) {
  const [deployment = '', publicKey = '', checkNumber = '', proof = '', ...rest] = Bun.argv.slice(2);
  assert.ok(proof && !rest.length, 'Use <deployment ID> <public key> <prover check number> <proof>');
  const { vars } = Bun.JSONC.parse(readFileSync(WORKER_SETTINGS, 'utf8')) as {
    vars: EnrollmentTarget['worker'];
  };
  await enroll(
    {
      rpc: clusters.devnet.rpc,
      genesisHash: clusters.devnet.genesisHash,
      admin: DEVNET_ADMIN,
      worker: vars,
    },
    devnetPayer(),
    { deployment, publicKey, checkNumber, proof },
  );
}
