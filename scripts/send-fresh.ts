import { setTimeout as sleep } from 'node:timers/promises';
import { type Connection, type Keypair, SendTransactionError, type Transaction } from '@solana/web3.js';
import bs58 from 'bs58';
import { signVersion1 } from './version-1';

/** Longer than any blockhash is valid. */
const OUTCOME_TIMEOUT_MS = 120_000;

/** The transaction has no effect: its preflight failed, it landed with an error, or it expired. */
export class NotAccepted extends Error {}

function sign(transaction: Transaction, signer: Keypair) {
  transaction.sign(signer);
  return { signature: bs58.encode(transaction.signature!), serialized: transaction.serialize() };
}

/**
 * Send once with a blockhash of its own. web3.js reuses one for 30 seconds, and with short slots that is
 * longer than its 150 blocks. After a lost reply the transaction can still land, so this reads on until it
 * has landed or expired. Any other error than `NotAccepted` means that the outcome is unknown.
 */
export async function sendFresh(
  connection: Connection,
  transaction: Transaction,
  signer: Keypair,
  { timeoutMs = OUTCOME_TIMEOUT_MS, delayMs = 100, version1 = false } = {},
) {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed').catch(() => {
    throw new NotAccepted('No blockhash was available');
  });
  transaction.recentBlockhash = blockhash;
  transaction.lastValidBlockHeight = lastValidBlockHeight;
  transaction.feePayer = signer.publicKey;
  const { signature, serialized } = version1 ? signVersion1(transaction, signer) : sign(transaction, signer);
  try {
    await connection.sendRawTransaction(serialized, { preflightCommitment: 'confirmed' });
  } catch (error) {
    const message = error instanceof SendTransactionError ? error.transactionError.message : '';
    if (message.startsWith('Transaction simulation failed')) throw new NotAccepted(message);
  }
  for (const until = Date.now() + timeoutMs; Date.now() < until; await sleep(delayMs)) {
    try {
      // The height is read first, so a missing status after it is final.
      const height = await connection.getBlockHeight('confirmed');
      const { value } = await connection.getSignatureStatus(signature);
      if (value?.err) throw new NotAccepted(`Transaction failed: ${JSON.stringify(value.err)}`);
      if (value && value.confirmationStatus !== 'processed') return value.slot;
      if (!value && height > lastValidBlockHeight) throw new NotAccepted('Transaction expired');
    } catch (error) {
      if (error instanceof NotAccepted) throw error;
    }
  }
  throw new Error('The outcome of the transaction is unknown');
}
