import { PublicKey, Transaction, type Connection } from '@solana/web3.js';
import bs58 from 'bs58';
import { readEcvrfAdmissionState, settleEcvrfInstruction } from '../client/gacha.mjs';
import type { Draw, Snapshot } from '../indexer/model';
import { proveEcvrfAdmission } from './ecvrf-prover';
import { createEcvrfSettlement, type FinalizedTicket, type SettlementResult } from './ecvrf-settlement';

type RelayerOptions = {
  connection: Connection;
  pool: PublicKey;
  deployment: string;
  readDraw(receipt: string): Promise<Snapshot<Draw> | null>;
  proverSeed: Uint8Array;
  feePayer: {
    publicKey: PublicKey;
    signTransaction(transaction: Transaction): Promise<Transaction>;
  };
};

/** Bind trusted first-party configuration once. The returned operation accepts a ticket PDA only. */
export function createEcvrfRelayer(options: RelayerOptions) {
  const { connection, pool, deployment, proverSeed, feePayer } = options;
  const payer = feePayer.publicKey;
  const process = createEcvrfSettlement(
    { pool: pool.toBase58(), deployment },
    {
      readDraw: (receipt) => options.readDraw(receipt),
      async readFinalizedTicket(admission): Promise<FinalizedTicket> {
        const { ticket, record } = await readEcvrfAdmissionState(connection, admission);
        const state = ticket.state;
        const status =
          'won' in state
            ? 'settled'
            : 'boughtBack' in state
              ? 'boughtBack'
              : 'refunded' in state
                ? 'refunded'
                : 'pending';
        return {
          pool: ticket.pool.toBase58(),
          buyer: ticket.buyer.toBase58(),
          deadlineSlot: ticket.deadlineSlot.toString(),
          status,
          asset: record.settlement ? ticket.asset.toBase58() : null,
        };
      },
      confirmedSlot: () => connection.getSlot('confirmed'),
      finalizedBlockHeight: () => connection.getBlockHeight('finalized'),
      async prepare(admission) {
        const proof = await proveEcvrfAdmission(connection, admission, proverSeed);
        const instruction = await settleEcvrfInstruction(
          connection,
          payer,
          new PublicKey(admission.ticket),
          proof,
        );
        if (!instruction) return null;

        const latest = await connection.getLatestBlockhashAndContext('finalized');
        const transaction = new Transaction({ feePayer: payer, ...latest.value }).add(instruction);
        const message = transaction.serializeMessage();
        const signed = await feePayer.signTransaction(transaction);
        if (!signed.signature || !signed.serializeMessage().equals(message))
          throw new Error('Fee payer did not sign the prepared settlement message');
        const signature = bs58.encode(signed.signature);
        const raw = signed.serialize();
        return {
          signature,
          lastValidBlockHeight: latest.value.lastValidBlockHeight,
          async send() {
            const submitted = await connection.sendRawTransaction(raw, {
              maxRetries: 0,
              preflightCommitment: 'confirmed',
              minContextSlot: latest.context.slot,
            });
            if (submitted !== signature) throw new Error('RPC returned a different settlement signature');
          },
        };
      },
    },
  );

  return async (receipt: string): Promise<SettlementResult> => {
    try {
      if (new PublicKey(receipt).toBase58() !== receipt) return { status: 'unverified' };
    } catch {
      return { status: 'unverified' };
    }
    return process(receipt);
  };
}
