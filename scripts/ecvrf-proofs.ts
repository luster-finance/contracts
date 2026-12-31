// Every read of a finished draw goes through this file, so a change of the SDK's readers stays in one place.
import { PublicKey, type Connection, type VersionedTransactionResponse } from '@solana/web3.js';
import bs58 from 'bs58';
import {
  EcvrfReadError,
  gachaProgram,
  isNewerTransaction,
  readEcvrfDraw,
  readEcvrfProof,
  restoreEcvrfProof,
  verifyEcvrfProof,
  type EcvrfProof,
  type FixedEcvrfDraw,
} from '../client/gacha.mjs';
import idl from '../client/idl/gacha.json' with { type: 'json' };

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

/**
 * How far the searches of a history have come, from the newest transaction to older ones. `before` is the last
 * one that was read, and the others are the draw's own transactions among those already passed.
 */
export type HistorySearch = KnownSignatures & {
  close?: string;
  before?: string;
  slots?: Record<string, number>;
};

/** The search used up its requests, or has to start again. The next one goes on from `search`. */
export class HistorySearchPaused extends Error {
  readonly search: HistorySearch;
  constructor(search: HistorySearch) {
    super('The search for the history reached its limit');
    this.search = search;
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

/** Every instruction of a transaction, also those that programs called. */
export function instructionsOf({ transaction: { message }, meta }: VersionedTransactionResponse) {
  const keys = message.getAccountKeys({ accountKeysFromLookups: meta?.loadedAddresses });
  return [
    ...message.compiledInstructions.map(({ programIdIndex, accountKeyIndexes, data }) => ({
      program: keys.get(programIdIndex),
      accounts: accountKeyIndexes.map((index) => keys.get(index)),
      data: Buffer.from(data),
    })),
    ...(meta?.innerInstructions ?? []).flatMap(({ instructions }) =>
      instructions.map(({ programIdIndex, accounts, data }) => ({
        program: keys.get(programIdIndex),
        accounts: accounts.map((index) => keys.get(index)),
        data: Buffer.from(bs58.decode(data)),
      })),
    ),
  ];
}

const ownInstruction = (name: string) => {
  const { discriminator, accounts } = idl.instructions.find((instruction) => instruction.name === name)!;
  return { tag: Buffer.from(discriminator), ticketAt: accounts.findIndex(({ name }) => name === 'receipt') };
};
/** Each of them succeeds once for a ticket, so nobody can add another one. */
const ownInstructions = {
  purchase: ownInstruction('request_ecvrf'),
  settlement: ownInstruction('settle_ecvrf'),
  refund: ownInstruction('refund_ecvrf'),
  close: ownInstruction('close_ecvrf_ticket'),
};

/** What a successful transaction did to the ticket. One can do several things. */
function ownKinds(transaction: VersionedTransactionResponse, ticket: string) {
  let calls: ReturnType<typeof instructionsOf>;
  try {
    calls = instructionsOf(transaction);
  } catch {
    // The SDK passes over a transaction that it cannot decode, too.
    return [];
  }
  const kinds = Object.keys(ownInstructions) as (keyof typeof ownInstructions)[];
  return kinds.filter((kind) => {
    const { tag, ticketAt } = ownInstructions[kind];
    return calls.some(
      ({ program, accounts, data }) =>
        program?.equals(gachaProgram) &&
        data.subarray(0, tag.length).equals(tag) &&
        accounts[ticketAt]?.toBase58() === ticket,
    );
  });
}

/** Remember the transactions that a read fetches, so the check after it needs no request. */
function recorder(
  connection: Connection,
  ticket: string,
  { limit = Infinity, search }: { limit?: number; search?: HistorySearch } = {},
) {
  const transactions = new Map<string, VersionedTransactionResponse | null>();
  const { before: start, slots, ...given } = search ?? {};
  const positions = search && new Map(Object.entries(slots ?? {}));
  const direct = new Set<string>();
  const reached: Omit<HistorySearch, 'slots'> = start ? { before: start } : {};
  let firstPage: Awaited<ReturnType<Connection['getSignaturesForAddress']>> | undefined;
  let slot: number | undefined;
  let requests = 0;
  function count() {
    if (requests++ >= limit) throw new Error('No request is left');
  }
  const recorded: Connection = Object.create(connection, {
    getTransaction: {
      async value(signature: string, options: Parameters<Connection['getTransaction']>[1]) {
        count();
        // The SDK reads the listed transactions in order, and each of them once.
        if (!direct.has(signature)) reached.before = signature;
        const transaction = (await connection.getTransaction(
          signature,
          options as never,
        )) as VersionedTransactionResponse | null;
        if (
          positions &&
          transaction &&
          (transaction.slot !== positions.get(signature) || transaction.slot > (slot ?? 0))
        )
          throw new Error('Inconsistent finalized history');
        transactions.set(signature, transaction);
        if (transaction?.meta?.err === null)
          for (const kind of ownKinds(transaction, ticket)) reached[kind] = signature;
        return transaction;
      },
    },
    getSignaturesForAddress: {
      async value(...[address, options, commitment]: Parameters<Connection['getSignaturesForAddress']>) {
        // The SDK asks for older ones only behind everything it has listed. The last ones can have failed.
        const before = options?.before;
        if (!before && firstPage) return firstPage;
        if (before) reached.before = before;
        count();
        const page = await connection.getSignaturesForAddress(
          address,
          { ...options, before: before ?? start },
          commitment,
        );
        if (positions) {
          for (const entry of page) if (entry.err === null) positions.set(entry.signature, entry.slot);
          if (!before) firstPage = page;
        }
        return page;
      },
    },
    getSlot: {
      async value(commitment: Parameters<Connection['getSlot']>[0]) {
        if (slot !== undefined) return slot;
        count();
        return (slot = await connection.getSlot(commitment));
      },
    },
  });

  async function hints(receipt: PublicKey) {
    if (Object.values(given).some((signature) => !positions?.has(signature))) {
      try {
        const finalized = await recorded.getSlot('finalized');
        await recorded.getSignaturesForAddress(receipt, { minContextSlot: finalized }, 'finalized');
      } catch (cause) {
        const code = (cause as { code?: unknown } | null)?.code;
        const limited = code === 429 || (cause instanceof Error && /^429\b/.test(cause.message));
        throw new EcvrfReadError(limited ? 'rateLimited' : 'rpcError', 'Finalized ECVRF RPC read failed', {
          cause,
        });
      }
    }
    for (const [kind, signature] of Object.entries(given)) {
      if (!positions?.has(signature)) continue;
      direct.add(signature);
      reached[kind as keyof typeof given] = signature;
    }
    return reached;
  }

  /**
   * Verify with the SDK's own check, which reads no account. It is what buyers run on the public file. The
   * ticket and a saved signature of the purchase come from the caller, not from the proof.
   */
  async function save(
    proof: EcvrfProof,
    purchase = proof.admission.signature,
    seenAt = slot ?? 0,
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
  /**
   * How the search goes on, or null if `error` is its result. An RPC can list a transaction and fail to return
   * it once. A search that then paused behind it does not read it again, so its end proves nothing, and the
   * next search starts over. Something is missing only if one pass read the whole history, or if the purchase
   * and the outcome were found and are not enough.
   */
  function paused(error: unknown) {
    if (requests > limit) {
      const { before: _before, ...found } = reached;
      const slots: Record<string, number> = {};
      for (const signature of Object.values(found)) {
        const position = positions?.get(signature);
        if (position !== undefined) slots[signature] = position;
      }
      return new HistorySearchPaused(Object.keys(slots).length ? { ...reached, slots } : reached);
    }
    if (!start) return null;
    if (isUnknownStart(error)) return new HistorySearchPaused({});
    if (!isAnswer(error)) return null;
    const complete = reached.purchase && (reached.settlement || reached.refund);
    return complete && error.code !== 'transactionNotFound' ? null : new HistorySearchPaused({});
  }
  return { recorded, hints, save, paused };
}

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
  const { recorded, save } = recorder(connection, ticket);
  const { finalized, data } = await readEcvrfDraw(recorded, { ticket: new PublicKey(ticket) });
  const proof = proofOf(data);
  return {
    data,
    proof: proof && (await save(proof, purchase, finalized.slot).catch(() => null)),
  };
}

/** The admission and the outcome of a finished open draw from its proof, which does without the claim. */
export async function readDrawByProof(connection: Connection, ticket: string, purchase?: string) {
  const proof = await readProof(connection, ticket, { purchase }, { closed: false, search: {} });
  const { admission, outcome } = JSON.parse(proof.body) as EcvrfProof;
  return { admission, outcome, proof };
}

export type ReadProofOptions = {
  /** Read the terms from the close instead of the logs. */
  closed: boolean;
  /** Where the earlier searches paused. */
  search: HistorySearch;
};

/** Make the proof of an earlier draw within `HISTORY_REQUESTS`, or throw `HistorySearchPaused`. */
export async function readProof(
  connection: Connection,
  ticket: string,
  known: KnownSignatures,
  { closed, search }: ReadProofOptions,
): Promise<SavedProof> {
  const saved = Object.fromEntries(Object.entries(known).filter(([, signature]) => signature));
  const { before, slots, ...found } = search;
  const resume = Object.values(found).every((signature) => slots && Object.hasOwn(slots, signature));
  const from: HistorySearch = { slots, ...found, ...saved, before: resume ? before : undefined };
  const { recorded, hints, save, paused } = recorder(connection, ticket, {
    limit: HISTORY_REQUESTS,
    search: from,
  });
  const read = closed ? restoreEcvrfProof : readEcvrfProof;
  try {
    const receipt = new PublicKey(ticket);
    const { purchase, settlement, refund, close } = await hints(receipt);
    return await save(
      await read(recorded, {
        ticket: receipt,
        purchaseSignature: purchase,
        settlementSignature: settlement,
        refundSignature: refund,
        closeSignature: close,
      }),
      known.purchase,
    );
  } catch (error) {
    throw paused(error) ?? error;
  }
}

/** Agave's FilterTransactionNotFound: the RPC does not know the transaction in `before`. */
const UNKNOWN_START = -32020;
const isUnknownStart = (error: unknown) =>
  error instanceof EcvrfReadError && (error.cause as { code?: unknown } | undefined)?.code === UNKNOWN_START;

/** Whether the RPC answered, so that the error is about the history itself. */
export const isAnswer = (error: unknown): error is EcvrfReadError =>
  error instanceof EcvrfReadError && !['rpcError', 'rateLimited'].includes(error.code);

/** Whether a step of the draw is missing, and the history has transactions in a version that the SDK does not read. */
export const isNewerHistory = (error: unknown) =>
  error instanceof EcvrfReadError && error.code === 'transactionNotFound' && isNewerTransaction(error.cause);

/** Whether the RPC answered, but the finalized history lacks what a closed draw needs. */
export const isMissingHistory = (error: unknown) =>
  error instanceof EcvrfReadError && ['historyUnavailable', 'ticketNotFound'].includes(error.code);
