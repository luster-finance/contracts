import { proveVRF, publicKeyFromSeed, verifyVRF } from '@collectorcrypt/ecvrf';
import type { Connection } from '@solana/web3.js';
import { readEcvrfAdmissionState, type EcvrfAdmission } from '../client/gacha.mjs';

/** Reference boundary for a dedicated prover. Call with a finalized admission and a dedicated seed. */
export async function proveEcvrfAdmission(
  connection: Connection,
  admitted: EcvrfAdmission,
  seed: Uint8Array,
) {
  const { input, ticket, record } = await readEcvrfAdmissionState(connection, admitted);
  const slot = await connection.getSlot('confirmed');
  const key = Buffer.from(publicKeyFromSeed(seed));
  if (
    record.settlement ||
    !('pending' in ticket.state) ||
    BigInt(slot) >= BigInt(admitted.deadlineSlot) ||
    !key.equals(Buffer.from(record.publicKey))
  )
    throw new Error('Prover key mismatch or admission is no longer pending');
  const { proof } = proveVRF(seed, input);
  if (!verifyVRF(key, input, proof)) throw new Error('Prover generated an invalid proof');
  return proof;
}
