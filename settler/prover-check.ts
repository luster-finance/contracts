import { proveVRF, publicKeyFromSeed, verifyVRF } from '@collectorcrypt/ecvrf';

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

/**
 * The message proved for one check. A draw always proves a 32-byte hash. This message is longer, so its
 * proof says nothing about any draw, and no draw input can be proved through a check.
 */
export function proverCheckMessage(number: string) {
  if (!/^[1-9][0-9]{0,15}$/.test(number)) throw new RangeError('Invalid prover check number');
  return Buffer.from(`luster/gacha/ecvrf/settler-prover-check/1:${number}`);
}

/** Prove the check message, to show which public key the stored seed belongs to. */
export function createProverCheck(seed: Uint8Array, number: string) {
  const { proof } = proveVRF(seed, proverCheckMessage(number));
  return { number, publicKey: hex(publicKeyFromSeed(seed)), proof: hex(proof) };
}

export function verifyProverCheck(publicKey: string, number: string, proof: string) {
  if (!/^[0-9a-f]{64}$/.test(publicKey) || !/^[0-9a-f]{160}$/.test(proof)) return false;
  try {
    return verifyVRF(Buffer.from(publicKey, 'hex'), proverCheckMessage(number), Buffer.from(proof, 'hex'));
  } catch {
    return false;
  }
}
