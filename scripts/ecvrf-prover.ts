import { setTimeout as sleep } from 'node:timers/promises';
import { proveVRF, publicKeyFromSeed, verifyVRF } from '@collectorcrypt/ecvrf';
import type { Connection } from '@solana/web3.js';
import { ecvrfInput, readEcvrfProverState, type EcvrfAdmission } from '../client/gacha.mjs';

const RETRY_MS = 200;

/**
 * Reference boundary for a dedicated prover. Call with a finalized admission and a dedicated seed.
 * Waits while the hash of the admission slot is not final yet, up to the ticket's deadline.
 */
export async function proveEcvrfAdmission(
  connection: Connection,
  admitted: EcvrfAdmission,
  proverSeed: Uint8Array,
) {
  const key = Buffer.from(publicKeyFromSeed(proverSeed));
  for (;;) {
    const { ticket, record, slotHash } = await readEcvrfProverState(connection, admitted);
    const slot = await connection.getSlot('confirmed');
    if (
      record.settlement ||
      !('pending' in ticket.state) ||
      BigInt(slot) >= BigInt(admitted.deadlineSlot) ||
      !key.equals(Buffer.from(record.publicKey))
    )
      throw new Error('Prover key mismatch or admission is no longer pending');
    if (slotHash.status === 'found') {
      const input = ecvrfInput(admitted.seed, slotHash.slotHash);
      const { proof } = proveVRF(proverSeed, input);
      if (!verifyVRF(key, input, proof)) throw new Error('Prover generated an invalid proof');
      return proof;
    }
    if (slotHash.status !== 'pending') throw new Error(`Admission slot hash is ${slotHash.status}`);
    await sleep(RETRY_MS);
  }
}
