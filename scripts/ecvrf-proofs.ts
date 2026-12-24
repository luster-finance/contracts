// Every read of a finished draw goes through this file, so a change of the SDK's readers stays in one place.
import { PublicKey, type Connection, type VersionedTransactionResponse } from '@solana/web3.js';
import {
  EcvrfReadError,
  gachaProgram,
  readEcvrfDraw,
  readEcvrfProof,
  restoreEcvrfProof,
  verifyEcvrfProof,
  type EcvrfProof,
  type FixedEcvrfDraw,
} from '../client/gacha.mjs';

/** A verified proof with the exact bytes of its public file. */
export type SavedProof = {
  /** Signature of the purchase. It is part of the file's name. */
  purchase: string;
  body: string;
  /** A finalized slot at which the outcome was visible. */
  slot: number;
};

/** What earlier passes saved about a draw. Each signature saves a search of the history. */
export type KnownSignatures = { purchase?: string; settlement?: string; refund?: string };

/** Requests of one search for the transactions of an old draw. Anyone can add transactions to a ticket. */
export const HISTORY_REQUESTS = 20;

/** The search used up its requests. The next one skips `skip`, so it gets further. */
export class HistorySearchPaused extends Error {
  readonly skip: string[];
  constructor(skip: string[]) {
    super('The search for the history reached its limit');
    this.skip = skip;
  }
}

/** The proof disagrees with its own transactions. This never repairs itself, so nothing is published. */
export class ProofMismatch extends Error {}

export const proofKey = (genesisHash: string, ticket: string, purchase: string) =>
  `ecvrf-proofs/${genesisHash}/${gachaProgram.toBase58()}/${ticket}/${purchase}.json`;

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .toSorted(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, field]) => [name, sorted(field)]),
  );
}

/** The same draw always gives the same bytes, however it was read. A restored proof can then be compared. */
export const proofBody = (proof: EcvrfProof) => JSON.stringify(sorted(proof));

/** Remember the transactions that a read fetches, so the check after it needs no request. */
function recorder(connection: Connection, { limit = Infinity, skip = [] as readonly string[] } = {}) {
  const transactions = new Map<string, VersionedTransactionResponse | null>();
  const skipped = new Set(skip);
  let slot = 0;
  let requests = 0;
  function count() {
    if (requests++ >= limit) throw new Error('No request is left');
  }
  const recorded: Connection = Object.create(connection, {
    getTransaction: {
      async value(signature: string, options: Parameters<Connection['getTransaction']>[1]) {
        count();
        const transaction = (await connection.getTransaction(
          signature,
          options as never,
        )) as VersionedTransactionResponse | null;
        transactions.set(signature, transaction);
        // No program can call Gacha without its address, so this transaction is no part of the draw.
        if (transaction && !namesGacha(transaction)) skipped.add(signature);
        return transaction;
      },
    },
    getSignaturesForAddress: {
      async value(...options: Parameters<Connection['getSignaturesForAddress']>) {
        count();
        const page = await connection.getSignaturesForAddress(...options);
        // The SDK reads no failed transaction. The entry stays, because the page's length ends the search.
        return page.map((entry) => (skipped.has(entry.signature) ? { ...entry, err: 'skipped' } : entry));
      },
    },
    getSlot: {
      async value(commitment: Parameters<Connection['getSlot']>[0]) {
        count();
        return (slot = await connection.getSlot(commitment));
      },
    },
  });

  /**
   * Verify with the SDK's own check, which reads no account. It is what buyers run on the public file. The
   * ticket and a saved signature of the purchase come from the caller, not from the proof.
   */
  async function save(
    proof: EcvrfProof,
    { ticket, purchase = proof.admission.signature }: { ticket: string; purchase?: string },
    seenAt = slot,
  ): Promise<SavedProof> {
    const replayed = {
      getSlot: async () => seenAt,
      getTransaction: async (signature: string) => transactions.get(signature) ?? null,
    } as unknown as Connection;
    const body = proofBody(proof);
    const { status } = await verifyEcvrfProof(replayed, JSON.parse(body) as EcvrfProof, {
      ticket: new PublicKey(ticket),
      purchaseSignature: purchase,
    });
    if (status === 'mismatch') throw new ProofMismatch('The proof differs from its transactions');
    if (status !== 'verified')
      throw new EcvrfReadError('historyUnavailable', 'The history does not support the proof');
    return { purchase, body, slot: seenAt };
  }
  return { recorded, save, paused: () => (requests > limit ? new HistorySearchPaused([...skipped]) : null) };
}

const namesGacha = ({ transaction: { message }, meta }: VersionedTransactionResponse) =>
  [
    ...message.staticAccountKeys,
    ...(meta?.loadedAddresses?.readonly ?? []),
    ...(meta?.loadedAddresses?.writable ?? []),
  ].some((key) => new PublicKey(key).equals(gachaProgram));

function proofOf({ status, signature, updatedSlot: slot, ecvrf }: FixedEcvrfDraw): EcvrfProof | null {
  const { admission, candidates, settlement } = ecvrf;
  const proof = { format: 'ecvrf-proof-1', admission, candidates } as const;
  if (status === 'refunded') return { ...proof, outcome: { status, signature, slot, settlement: null } };
  return settlement ? { ...proof, outcome: { status: 'settled', signature, slot, settlement } } : null;
}

export const readDraw = async (connection: Connection, ticket: string) =>
  (await readEcvrfDraw(connection, { ticket: new PublicKey(ticket) })).data;

/** One read of the draw, with the proof made from the same answers. Without a proof the draw still counts. */
export async function readDrawWithProof(connection: Connection, ticket: string, purchase?: string) {
  const { recorded, save } = recorder(connection);
  const { finalized, data } = await readEcvrfDraw(recorded, { ticket: new PublicKey(ticket) });
  const proof = proofOf(data);
  return {
    data,
    proof: proof && (await save(proof, { ticket, purchase }, finalized.slot).catch(() => null)),
  };
}

export type ReadProofOptions = {
  /** Read the terms from the close instead of the logs. */
  closed: boolean;
  /** Transactions that an earlier search has ruled out. */
  skip: readonly string[];
};

/** Make the proof of an earlier draw within `HISTORY_REQUESTS`, or throw `HistorySearchPaused`. */
export async function readProof(
  connection: Connection,
  ticket: string,
  { purchase, settlement, refund }: KnownSignatures,
  { closed, skip }: ReadProofOptions,
): Promise<SavedProof> {
  const { recorded, save, paused } = recorder(connection, { limit: HISTORY_REQUESTS, skip });
  const read = closed ? restoreEcvrfProof : readEcvrfProof;
  try {
    return await save(
      await read(recorded, {
        ticket: new PublicKey(ticket),
        purchaseSignature: purchase,
        settlementSignature: settlement,
        refundSignature: refund,
      }),
      { ticket, purchase },
    );
  } catch (error) {
    throw paused() ?? error;
  }
}

/** Whether the RPC answered, but the finalized history lacks what a closed draw needs. */
export const isMissingHistory = (error: unknown) =>
  error instanceof EcvrfReadError && ['historyUnavailable', 'ticketNotFound'].includes(error.code);
