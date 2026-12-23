// Local validator check of scripts/enroll-ecvrf.ts with throwaway keys. scripts/test-deploy.sh starts it.
import { proveVRF, publicKeyFromSeed } from '@collectorcrypt/ecvrf';
import { Connection, sendAndConfirmTransaction, Transaction } from '@solana/web3.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  configureEcvrfInstruction,
  ecvrfConfigAddress,
  initializeInventory,
  poolAddress,
  readFixedEcvrfAdmission,
  readPool,
} from '../../client/gacha.mjs';
import { devnetPayer } from '../../scripts/devnet-payer.ts';
import { enroll, type Enrollment, readEnrollment } from '../../scripts/enroll-ecvrf.ts';

const rpc = process.env.DEPLOY_TEST_RPC;
assert.ok(rpc, 'Run scripts/test-deploy.sh');
assert.equal(new URL(rpc).hostname, '127.0.0.1');
const started = performance.now();
const payer = devnetPayer();
const connection = new Connection(rpc, 'confirmed');
const finalized = new Connection(rpc, 'finalized');
const genesisHash = await connection.getGenesisHash();
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

function enrollment(deployment = hex(randomBytes(32)), checkNumber = '1'): Enrollment {
  const seed = randomBytes(32);
  const message = Buffer.from(`luster/gacha/ecvrf/settler-prover-check/1:${checkNumber}`);
  const { proof } = proveVRF(seed, message);
  return { deployment, publicKey: hex(publicKeyFromSeed(seed)), checkNumber, proof: hex(proof) };
}
const register = (values: Enrollment, worker = values) =>
  enroll(
    {
      rpc,
      genesisHash,
      admin: payer.publicKey,
      worker: { ECVRF_DEPLOYMENT_ID: worker.deployment, ECVRF_PUBLIC_KEY: worker.publicKey },
    },
    payer,
    values,
  );
const registrations = async () => {
  const history = await connection.getSignaturesForAddress(ecvrfConfigAddress(poolAddress));
  return history.filter(({ err }) => !err).length;
};
const passed = (step: string) => console.log(JSON.stringify({ case: `enroll: ${step}` }));

const good = enrollment();
await assert.rejects(register(good), /pool does not exist/);
const initialize = await initializeInventory(connection, payer.publicKey);
await sendAndConfirmTransaction(connection, new Transaction().add(initialize), [payer]);
for (let i = 0; i < 60 && !(await readPool(finalized)); i++) await Bun.sleep(1000);

// 1. A wrong key, a broken proof and another worker setting stop before a transaction.
const other = enrollment(good.deployment);
await assert.rejects(register({ ...good, publicKey: other.publicKey }), /does not belong/);
const broken = good.proof.slice(0, -2) + (good.proof.endsWith('00') ? '01' : '00');
await assert.rejects(register({ ...good, proof: broken }), /does not belong/);
await assert.rejects(register(good, other), /another public key/);
assert.equal(await readEnrollment(connection), null);
assert.equal(await registrations(), 0);
assert.deepEqual(await readFixedEcvrfAdmission(connection), { open: false, reason: 'unconfigured' });
passed('refused without a transaction');

// 2. The correct values are registered once.
await register(good);
assert.deepEqual(await readEnrollment(connection), {
  deployment: good.deployment,
  publicKey: good.publicKey,
});
assert.equal(await registrations(), 1);
passed('registered');

// 3. A repeat with the same values sends nothing. Other values stop, and the program refuses them too.
await register(good);
await assert.rejects(register(other), /registered with other values/);
assert.equal(await registrations(), 1);
const second = await configureEcvrfInstruction(
  connection,
  payer.publicKey,
  poolAddress,
  other.deployment,
  other.publicKey,
);
await assert.rejects(
  sendAndConfirmTransaction(connection, new Transaction().add(second), [payer]),
  /already in use/,
);
assert.equal((await readEnrollment(connection))?.publicKey, good.publicKey);
passed('second registration refused');
console.log(`E2E PASS enroll-ecvrf: ${((performance.now() - started) / 1000).toFixed(0)} seconds`);
