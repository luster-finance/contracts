import { verifyProverCheck } from '../settler/prover-check';

// Compare the `prover-check` log line of the worker with the public key that the pool will register.
const [publicKey = '', number = '', proof = '', ...rest] = Bun.argv.slice(2);
if (rest.length || !proof) {
  console.error('Use bun scripts/verify-prover-check.ts <public key> <number> <proof>');
  process.exitCode = 2;
} else if (verifyProverCheck(publicKey, number, proof)) {
  console.log(`The stored seed belongs to ${publicKey}`);
} else {
  console.error('The proof does not belong to this public key and number');
  process.exitCode = 1;
}
