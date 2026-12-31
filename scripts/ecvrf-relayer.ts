import { Program } from '@anchor-lang/core';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  ComputeBudgetProgram,
  Connection,
  PACKET_DATA_SIZE,
  PublicKey,
  SendTransactionError,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_SLOT_HASHES_PUBKEY,
  Transaction,
  type AccountInfo,
  type TransactionInstruction,
} from '@solana/web3.js';
import { publicKeyFromSeed } from '@collectorcrypt/ecvrf';
import bs58 from 'bs58';
import {
  claimTicketInstruction,
  closeEcvrfTicketInstruction,
  ecvrfConfigAddress,
  ecvrfRecordAddress,
  EcvrfReadError,
  gachaProgram,
  isNewerTransaction,
  poolAddress,
  readTransaction,
  refundEcvrfInstruction,
  settleEcvrfInstruction,
  verifyEcvrfAdmission,
  type EcvrfAdmission,
  type FixedEcvrfDraw,
} from '../client/gacha.mjs';
import idl from '../client/idl/gacha.json';
import paymentsIdl from '../client/idl/payments.json';
import { nativeMint, programId as paymentsProgram, readPaidConfig } from '../client/payments.mjs';
import type { Gacha } from '../client/types/gacha';
import type { CheckChain, DrawOutcome, OutcomeState, ProgramChange } from './ecvrf-check';
import { proveEcvrfAdmission } from './ecvrf-prover';
import {
  HistorySearchPaused,
  ProofReadPending,
  instructionsOf,
  isAnswer,
  isMissingHistory,
  isNewerHistory,
  ProofMismatch,
  readDraw,
  readDrawByProof,
  readDrawWithProof,
  readProof,
} from './ecvrf-proofs';
import type { ReturnChain } from './ecvrf-returner';
import { CLOSE_GRACE_SLOTS, type Purchase, type Purpose } from './ecvrf-settlement';
import { BuildFailure, RpcFailure, type SendResult, type SettlementChain } from './ecvrf-settler';

export type PriorityFee = {
  /** Micro-lamports per compute unit. Zero by default. */
  unitPrice?: number;
  /** Compute units requested by each transaction. Used only when `unitPrice` is not zero. */
  unitLimit: number;
  /** The most that one transaction may pay on top of its base fee. */
  maxLamports: number;
  /** Take a fee from a wider budget. When it refuses, the transaction is sent without a priority fee. */
  spend?(lamports: number): boolean;
};

type Options = {
  /** The first source settles. The others only check the slot hash, or replace one that proved unusable. */
  sources: readonly { name: string; connection: Connection }[];
  genesisHash: string;
  /** Null while the setting is missing. Settlements are then impossible. */
  deployment: string | null;
  proverSeed: Uint8Array | null;
  feePayer: {
    publicKey: PublicKey;
    signTransaction(transaction: Transaction): Promise<Transaction>;
  };
  priorityFee: PriorityFee;
  mayReadProofStatus?: () => boolean;
};

const LIMITED_MS = 3_000;
const LIMITED_GAP_MS = 1_000;

/**
 * An RPC connection that fails within `timeoutMs`, so one silent request cannot use up the deadline.
 * `onRequest` runs before every request, also before one that fails.
 * It adds `headers` to every request and fails on a redirect, which would carry them to another host.
 * For three seconds after a 429 it sends at most one request a second. `limited` tells callers that would
 * rather fail than wait.
 */
export function connectRpc(
  { url, headers = {} }: { url: string; headers?: Record<string, string> },
  { timeoutMs, onRequest }: { timeoutMs: number; onRequest?: () => void },
) {
  let limitedUntil = 0;
  let nextAt = 0;
  async function timed(input: Parameters<typeof fetch>[0], init?: RequestInit) {
    if (Date.now() < limitedUntil) {
      const at = Math.max(Date.now(), nextAt);
      nextAt = at + LIMITED_GAP_MS;
      await sleep(at - Date.now());
    }
    onRequest?.();
    const sent = new Headers(init?.headers);
    for (const [name, value] of Object.entries(headers)) sent.set(name, value);
    const response = await fetch(input, {
      ...init,
      headers: sent,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 429) {
      limitedUntil = Date.now() + LIMITED_MS;
      nextAt = Math.max(nextAt, Date.now() + LIMITED_GAP_MS);
    }
    return response;
  }
  const connection = new Connection(url, {
    commitment: 'confirmed',
    disableRetryOnRateLimit: true,
    fetch: timed as typeof fetch,
  });
  return { connection, limited: () => Date.now() < limitedUntil };
}

const programErrors = new Map([...paymentsIdl.errors, ...idl.errors].map(({ code, name }) => [code, name]));
const customError = (code: number) => programErrors.get(code) ?? `Custom${code}`;

/** Name a landed failure with the runtime's or the program's error name. */
export function landedReason(error: unknown): string {
  if (typeof error === 'string') return /^\w{1,64}$/.test(error) ? error : 'TransactionFailed';
  if (!error || typeof error !== 'object') return 'TransactionFailed';
  if ('InstructionError' in error && Array.isArray(error.InstructionError))
    return landedReason(error.InstructionError[1]);
  if ('Custom' in error && typeof error.Custom === 'number') return customError(error.Custom);
  return landedReason(Object.keys(error)[0]);
}

/**
 * Classify a failed send. Only an explicit simulation failure shows that this send went nowhere. The
 * result uses fixed words, because the message of an RPC or `fetch` error can contain the RPC URL.
 */
export function classifySendError(error: unknown): SendResult {
  if (!(error instanceof SendTransactionError)) return { status: 'unknown', reason: rpcReason(error) };
  const { message } = error.transactionError;
  if (/already been processed/i.test(message)) return { status: 'duplicate' };
  if (!/^Transaction simulation failed\b/.test(message)) return { status: 'unknown', reason: 'transport' };
  const custom = /custom program error: 0x([0-9a-f]{1,8})\b/.exec(message);
  if (custom) return { status: 'rejected', reason: customError(Number.parseInt(custom[1], 16)) };
  if (/blockhash not found/i.test(message)) return { status: 'rejected', reason: 'BlockhashNotFound' };
  if (/insufficient funds for rent/i.test(message)) {
    const account = /account \((\d{1,3})\) with insufficient funds for rent/i.exec(message)?.[1];
    return {
      status: 'rejected',
      reason: 'InsufficientFundsForRent',
      ...(account && { rentAccountIndex: Number(account) }),
    };
  }
  if (/insufficient|no record of a prior credit/i.test(message))
    return { status: 'rejected', reason: 'InsufficientFunds' };
  return { status: 'rejected', reason: 'PreflightFailure' };
}

function rpcReason(error: unknown): RpcFailure['reason'] {
  if (error instanceof RpcFailure) return error.reason;
  const { code, message, name } = (error ?? {}) as { code?: unknown; message?: unknown; name?: unknown };
  if (code === 429 || code === 'rateLimited' || String(message).startsWith('429 ')) return 'rateLimit';
  if (isMissingHistory(error)) return 'history';
  if (isNewerHistory(error) || isNewerTransaction(error)) return 'version';
  return name === 'StructError' || code === 'invalidAccount' ? 'format' : 'transport';
}

/** Drop the original error, which can name the RPC URL. */
async function rpc<T>(read: Promise<T>): Promise<T> {
  try {
    return await read;
  } catch (error) {
    throw new RpcFailure(rpcReason(error));
  }
}

/** Failures of the prover and the SDK builder that another identical read would repeat. */
function buildFailure(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  const slotHash = /slot hash is (missing|expired|malformed)$/.exec(message)?.[1];
  if (slotHash) return new BuildFailure(`SlotHash${slotHash[0].toUpperCase()}${slotHash.slice(1)}`);
  if (message === 'Invalid RFC 9381 proof') return new BuildFailure('InvalidProof');
  if (error instanceof BuildFailure) return error;
  if (message.startsWith('Prover key mismatch')) return new BuildFailure('ProverRejected');
  return new RpcFailure(rpcReason(error));
}

const ticketState = (state: object) =>
  'pending' in state ? 'pending' : 'refunded' in state ? 'refunded' : 'settled';

/** Both accounts of a closed ticket are gone. Anyone can send lamports there, which leaves an empty account. */
const isGone = (account: AccountInfo<Buffer> | null) =>
  !account || (account.owner.equals(SystemProgram.programId) && account.data.length === 0);

const isNewerFailure = (error: unknown) => error instanceof RpcFailure && error.reason === 'version';

function outcomeOf({ status, signature, updatedSlot: slot, ecvrf }: FixedEcvrfDraw): DrawOutcome {
  if (status === 'refunded') return { status, signature, slot };
  if (status !== 'settled' || !ecvrf.settlement) throw new RpcFailure('format');
  return { status, signature, slot, slotHash: ecvrf.settlement.slotHash };
}

const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const programData = [gachaProgram, paymentsProgram].map(
  (program) => PublicKey.findProgramAddressSync([program.toBuffer()], loader)[0],
);

function programState(account: AccountInfo<Buffer> | null) {
  // Loader state 3: u32 tag, u64 slot of the last deployment, optional authority.
  if (!account?.owner.equals(loader) || account.data.length < 45 || account.data.readUInt32LE(0) !== 3)
    throw new RpcFailure('format');
  return {
    deployedSlot: Number(account.data.readBigUInt64LE(4)),
    upgradeAuthority: account.data[12] === 1 ? new PublicKey(account.data.subarray(13, 45)).toBase58() : null,
  };
}

export type RelayerChain = Omit<SettlementChain, 'readOutcome'> &
  CheckChain &
  ReturnChain & {
    /** Whether the settling RPC serves the configured cluster. */
    rightCluster(): Promise<boolean>;
    /** Whether the pool registered the configured deployment ID and the prover's public key. */
    rightPool(): Promise<boolean>;
    /** Whether the settling RPC serves transactions. A purchase whose transaction is unreadable cannot be settled. */
    servesHistory(): Promise<boolean>;
    feePayerBalance(): Promise<number>;
    /** Finalized fixed-pool SOL wins whose proceeds are still in escrow. */
    unclaimedWins(): Promise<string[]>;
    readOutcome(ticket: string): Promise<{ outcome: OutcomeState }>;
  };

/** Variants of the upgradeable loader's instruction, by their u32 tag. */
const loaderInstructions: Record<number, ProgramChange['kind']> = {
  2: 'deploy',
  3: 'upgrade',
  4: 'set-authority',
  5: 'close',
  6: 'extend',
  7: 'set-authority',
  9: 'extend',
};

async function programChanges(
  connection: Connection,
  address: PublicKey,
  program: ProgramChange['program'],
  slot: number,
): Promise<ProgramChange[] | null> {
  const page = await rpc(connection.getSignaturesForAddress(address, {}, 'finalized'));
  // A full page that does not reach the slot leaves older changes unread.
  if (page.length >= 1_000 && page.at(-1)!.slot > slot) return null;
  const changes: ProgramChange[] = [];
  for (const { signature, slot: at, err } of page) {
    if (err !== null || at <= slot) continue;
    const tx = await rpc(readTransaction(connection, signature));
    if (!tx?.meta) return null;
    for (const { program: called, accounts, data } of instructionsOf(tx)) {
      // A transaction can also name the account without changing it.
      if (!called?.equals(loader) || data.length < 4) continue;
      if (!accounts.some((account) => account?.equals(address))) continue;
      changes.push({
        program,
        signature,
        slot: at,
        kind: loaderInstructions[data.readUInt32LE(0)] ?? 'other',
      });
    }
  }
  return changes;
}

/** Connect the settler and the checker to RPC, the SDK, the prover and the fee payer, for the fixed pool. */
export function connectEcvrfChain(options: Options): RelayerChain {
  const { sources, genesisHash, deployment, proverSeed, feePayer, priorityFee } = options;
  const { unitPrice = 0, unitLimit, maxLamports } = priorityFee;
  if (![unitPrice, unitLimit, maxLamports].every((n) => Number.isSafeInteger(n) && n >= 0) || !sources.length)
    throw new RangeError('Invalid relayer configuration');
  const priorityLamports = Math.ceil((unitPrice * unitLimit) / 1_000_000);
  if (priorityLamports > maxLamports)
    throw new RangeError('The priority fee exceeds its limit for one transaction');
  const { connection } = sources[0];
  const program = new Program<Gacha>(idl as Gacha, { connection });
  const { accounts: coder } = program.coder;

  let cluster: string | null = null;
  async function rightCluster() {
    cluster ??= await rpc(connection.getGenesisHash());
    return cluster === genesisHash;
  }

  async function instruction(
    purpose: Purpose,
    { ticket: address }: Purchase,
    admission: EcvrfAdmission | null,
    alternate: number,
  ) {
    const ticket = new PublicKey(address);
    if (purpose === 'refund') return refundEcvrfInstruction(connection, poolAddress, ticket);
    if (purpose === 'claim') return claimTicketInstruction(connection, ticket);
    if (!admission || !proverSeed) throw new BuildFailure('ProverUnavailable');
    const reader = sources[alternate % sources.length].connection;
    const proof = await proveEcvrfAdmission(reader, admission, proverSeed);
    return settleEcvrfInstruction(reader, feePayer.publicKey, ticket, proof);
  }

  const claimSol = ({ ticket, pool, buyer }: Purchase, recipient: string) =>
    program.methods
      .claimPayment()
      .accountsStrict({
        pool: new PublicKey(pool),
        receipt: new PublicKey(ticket),
        buyer: new PublicKey(buyer),
        recipient: new PublicKey(recipient),
        paymentMint: null,
        escrowToken: null,
        recipientToken: null,
        tokenProgram: null,
      })
      .instruction();

  /** Sign with the newest finalized blockhash of a node that has reached `fromSlot`. */
  async function sign(instructions: TransactionInstruction[], fromSlot: number) {
    const { context, value } = await rpc(
      connection.getLatestBlockhashAndContext({ commitment: 'finalized', minContextSlot: fromSlot }),
    );
    const transaction = new Transaction({ feePayer: feePayer.publicKey, ...value });
    if (unitPrice && (priorityFee.spend?.(priorityLamports) ?? true))
      transaction.add(
        ComputeBudgetProgram.setComputeUnitLimit({ units: unitLimit }),
        ComputeBudgetProgram.setComputeUnitPrice({ microLamports: unitPrice }),
      );
    const message = transaction.add(...instructions).serializeMessage();
    // One byte for the number of signatures, and the only one.
    if (message.length + 65 > PACKET_DATA_SIZE) throw new BuildFailure('TransactionTooLarge');
    const signed = await feePayer.signTransaction(transaction);
    if (!signed.signature || !signed.serializeMessage().equals(message))
      throw new BuildFailure('FeePayerRejected');
    return {
      signed,
      signature: bs58.encode(signed.signature),
      transaction: signed.serialize().toString('base64'),
      lastValidBlockHeight: value.lastValidBlockHeight,
      minContextSlot: context.slot,
    };
  }

  /** `claimed`, and optionally the discriminant of the state that follows it. */
  async function fixedTickets(claimed: number[], solOnly = true) {
    const filters = [
      { memcmp: { ...coder.memcmp('ticket', poolAddress.toBuffer()) } },
      { memcmp: { offset: claimedOffset, bytes: bs58.encode(claimed) } },
    ];
    if (solOnly) filters.push({ memcmp: { offset: paymentMintOffset, bytes: nativeMint.toBase58() } });
    const accounts = await rpc(
      connection.getProgramAccounts(gachaProgram, {
        commitment: 'finalized',
        dataSlice: { offset: 0, length: 0 },
        filters,
      }),
    );
    return accounts.map(({ pubkey }) => pubkey.toBase58());
  }

  return {
    rightCluster,
    feePayerBalance: () => rpc(connection.getBalance(feePayer.publicKey, 'confirmed')),

    async rightPool() {
      const account = await rpc(connection.getAccountInfo(ecvrfConfigAddress(poolAddress), 'finalized'));
      if (!account?.owner.equals(gachaProgram) || !proverSeed) return false;
      const config = coder.decode('ecvrfConfig', account.data);
      return (
        Buffer.from(config.deployment).toString('hex') === deployment &&
        Buffer.from(config.publicKey).equals(Buffer.from(publicKeyFromSeed(proverSeed)))
      );
    },

    async servesHistory() {
      const [newest] = await rpc(connection.getSignaturesForAddress(poolAddress, { limit: 1 }, 'finalized'));
      if (!newest) return false;
      const read = readTransaction(connection, newest.signature).catch(async (error) => {
        if (!isNewerTransaction(error)) throw error;
        // The RPC has the transaction and names only its version. The status in the history has its slot.
        const { value } = await connection.getSignatureStatuses([newest.signature], {
          searchTransactionHistory: true,
        });
        return value[0];
      });
      return (await rpc(read))?.slot === newest.slot;
    },

    async readPurchase(address) {
      const ticketKey = new PublicKey(address);
      const {
        context,
        value: [ticketAccount, recordAccount],
      } = await rpc(
        connection.getMultipleAccountsInfoAndContext([ticketKey, ecvrfRecordAddress(ticketKey)], 'finalized'),
      );
      if (isGone(ticketAccount)) return { state: 'closed', slot: context.slot };
      if (!ticketAccount?.owner.equals(gachaProgram)) throw new RpcFailure('format');
      const ticket = coder.decode('ticket', ticketAccount.data);
      const state = ticketState(ticket.state);
      if (!ticket.pool.equals(poolAddress) || !recordAccount?.owner.equals(gachaProgram))
        return { state, unsupported: 'not-fixed-ecvrf', acceptedSlot: null };
      const acceptedSlot = coder.decode('ecvrfRecord', recordAccount.data).acceptedSlot.toNumber();
      if (!ticket.paymentMint.equals(nativeMint))
        return { state, unsupported: 'not-sol-payment', acceptedSlot };
      return {
        state,
        purchase: {
          ticket: address,
          pool: ticket.pool.toBase58(),
          buyer: ticket.buyer.toBase58(),
          acceptedSlot,
          deadlineSlot: ticket.deadlineSlot.toNumber(),
        },
      };
    },

    async readAdmission(ticket) {
      const { admission } = (await rpc(readDraw(connection, ticket))).ecvrf;
      if (admission.deployment !== deployment) return { admission, withheld: 'other-deployment' };
      try {
        verifyEcvrfAdmission(admission);
      } catch {
        return { admission, withheld: 'invalid-admission' };
      }
      return { admission, withheld: null };
    },

    async readTicket(purchase) {
      const { context, value } = await rpc(
        connection.getAccountInfoAndContext(new PublicKey(purchase.ticket), 'finalized'),
      );
      if (isGone(value)) {
        // An RPC that has not seen the purchase yet also returns nothing. Only this slot rules it out.
        if (context.slot <= purchase.deadlineSlot + CLOSE_GRACE_SLOTS) throw new RpcFailure('format');
        return { state: 'closed', slot: context.slot };
      }
      if (!value?.owner.equals(gachaProgram)) throw new RpcFailure('format');
      const ticket = coder.decode('ticket', value.data);
      if (
        ticket.pool.toBase58() !== purchase.pool ||
        ticket.buyer.toBase58() !== purchase.buyer ||
        ticket.deadlineSlot.toNumber() !== purchase.deadlineSlot
      )
        throw new RpcFailure('format');
      return {
        slot: context.slot,
        state: ticketState(ticket.state),
        claimed: ticket.claimed,
        ...(ticket.paymentMint.equals(nativeMint) && { treasury: ticket.treasury.toBase58() }),
      };
    },

    async readStatuses(signatures) {
      const { value } = await rpc(
        connection.getSignatureStatuses(signatures, { searchTransactionHistory: true }),
      );
      return new Map(
        signatures.flatMap((signature, i) => {
          const status = value[i];
          if (!status) return [];
          const { err, slot } = status;
          const error = err === null ? null : landedReason(err);
          const rent = (err as { InsufficientFundsForRent?: { account_index?: unknown } } | null)
            ?.InsufficientFundsForRent?.account_index;
          return [
            [signature, { slot, error, ...(Number.isInteger(rent) && { rentAccountIndex: rent as number }) }],
          ];
        }),
      );
    },

    confirmedSlot: () => rpc(connection.getSlot('confirmed')),
    finalizedSlot: () => rpc(connection.getSlot('finalized')),
    finalizedBlockHeight: () => rpc(connection.getBlockHeight('finalized')),

    async queueHead(onFinalizedRead) {
      const { context, value: account } = await rpc(
        connection.getAccountInfoAndContext(poolAddress, 'finalized'),
      );
      if (!account?.owner.equals(gachaProgram)) throw new RpcFailure('format');
      const pool = coder.decode('pool', account.data);
      const head = pool.queue[pool.settled]?.toBase58() ?? null;
      onFinalizedRead?.(context.slot);
      return head;
    },

    unclaimedWins: () => fixedTickets([0, 1]),
    unclaimedRefunds: () => fixedTickets([0, 2], false),

    async build(purpose, purchase, { fromSlot, alternate, admission, winner }) {
      if (!(await rightCluster())) throw new BuildFailure('WrongCluster');
      let built;
      try {
        if (purpose === 'claim' && winner?.state === 'settled' && winner.treasury) {
          built = await claimSol(purchase, winner.treasury);
        } else {
          built = await instruction(purpose, purchase, admission, alternate);
        }
      } catch (error) {
        throw buildFailure(error);
      }
      if (!built) return null;
      const { signed, ...sent } = await sign([built], fromSlot);
      const buyerIndex =
        purpose === 'claim'
          ? signed.compileMessage().accountKeys.findIndex((key) => key.toBase58() === purchase.buyer)
          : -1;
      return {
        ...sent,
        // A node behind the slot after the admission cannot read the slot hash in preflight.
        minContextSlot:
          purpose === 'settle'
            ? Math.max(sent.minContextSlot, purchase.acceptedSlot + 1)
            : sent.minContextSlot,
        ...(buyerIndex > 0 && { buyerIndex }),
      };
    },

    async readDeposits(tickets) {
      const keys = tickets.flatMap(({ ticket }) => {
        const key = new PublicKey(ticket);
        return [key, ecvrfRecordAddress(key)];
      });
      const {
        context: { slot },
        value: [clockAccount, ...accounts],
      } = await rpc(
        connection.getMultipleAccountsInfoAndContext([SYSVAR_CLOCK_PUBKEY, ...keys], 'finalized'),
      );
      if (!clockAccount || clockAccount.data.length < 40) throw new RpcFailure('format');
      const clock = {
        slot: Number(clockAccount.data.readBigUInt64LE(0)),
        time: Number(clockAccount.data.readBigInt64LE(32)),
      };
      const deposits = tickets.map(({ buyer, deadlineSlot }, i) => {
        const [ticketAccount, recordAccount] = accounts.slice(2 * i, 2 * i + 2);
        const closableAfter = deadlineSlot + CLOSE_GRACE_SLOTS;
        if (isGone(ticketAccount) && isGone(recordAccount)) {
          if (slot <= closableAfter) throw new RpcFailure('format');
          return { state: 'closed' as const };
        }
        if (!ticketAccount?.owner.equals(gachaProgram) || !recordAccount?.owner.equals(gachaProgram))
          throw new RpcFailure('format');
        const ticket = coder.decode('ticket', ticketAccount.data);
        if (ticket.buyer.toBase58() !== buyer || ticket.deadlineSlot.toNumber() !== deadlineSlot)
          throw new RpcFailure('format');
        return {
          state: 'open' as const,
          claimed: ticket.claimed,
          recipient: ('refunded' in ticket.state ? ticket.buyer : ticket.treasury).toBase58(),
          closableAfter,
          expiry: Buffer.from(ticket.requestId).readBigInt64LE(0),
        };
      });
      return { slot, clock, deposits };
    },

    async buildReturn(items, fromSlot) {
      if (!(await rightCluster())) throw new BuildFailure('WrongCluster');
      const instructions = await Promise.all(
        items.flatMap(({ purchase, claimTo }) => {
          const receipt = new PublicKey(purchase.ticket);
          const buyer = new PublicKey(purchase.buyer);
          const close = closeEcvrfTicketInstruction(connection, receipt, buyer);
          return claimTo ? [claimSol(purchase, claimTo), close] : [close];
        }),
      );
      const { signed: _, ...sent } = await sign(instructions, fromSlot);
      return sent;
    },

    /** Fixed SOL tickets that were paid out and still hold their deposit. */
    unreturned: () => fixedTickets([1]),

    async send({ signature, transaction, minContextSlot }, { skipPreflight }) {
      try {
        const sent = await connection.sendRawTransaction(Buffer.from(transaction, 'base64'), {
          // The settler repeats the transaction itself, so the RPC does not continue past the deadline.
          maxRetries: 0,
          preflightCommitment: 'confirmed',
          skipPreflight,
          minContextSlot,
        });
        return sent === signature ? { status: 'accepted' } : { status: 'unknown', reason: 'format' };
      } catch (error) {
        return classifySendError(error);
      }
    },

    sources: sources.map(({ name, connection }) => ({
      name,
      async read() {
        const { context, value } = await rpc(
          connection.getAccountInfoAndContext(SYSVAR_SLOT_HASHES_PUBKEY, 'finalized'),
        );
        if (value?.owner.toBase58() !== 'Sysvar1111111111111111111111111111111111111')
          throw new RpcFailure('format');
        return { contextSlot: context.slot, data: value.data };
      },
    })),

    async readOutcome(address) {
      try {
        return { outcome: outcomeOf(await rpc(readDraw(connection, address))) };
      } catch (error) {
        if (!isNewerFailure(error)) throw error;
        // The finalized accounts hold the state and the slot of the outcome too. Only its signature is missing.
        const receipt = new PublicKey(address);
        const [ticketAccount, recordAccount] = await rpc(
          connection.getMultipleAccountsInfo([receipt, ecvrfRecordAddress(receipt)], 'finalized'),
        );
        if (!ticketAccount?.owner.equals(gachaProgram) || !recordAccount?.owner.equals(gachaProgram))
          throw error;
        const status = ticketState(coder.decode('ticket', ticketAccount.data).state);
        if (status === 'refunded') return { outcome: { status } };
        const { settlement } = coder.decode('ecvrfRecord', recordAccount.data);
        if (status !== 'settled' || !settlement) throw error;
        return { outcome: { status, slot: settlement.slot.toNumber() } };
      }
    },

    async readRecord(ticket, purchase) {
      try {
        const { data, proof } = await rpc(readDrawWithProof(connection, ticket, purchase));
        return { admission: data.ecvrf.admission, outcome: outcomeOf(data), proof };
      } catch (error) {
        if (!isNewerFailure(error)) throw error;
        const read = readDrawByProof(connection, ticket, purchase, options.mayReadProofStatus).catch(
          (failure) => {
            // Only a request that failed can succeed soon. The rest needs an SDK that reads the version.
            throw failure instanceof EcvrfReadError && !isAnswer(failure) ? failure : error;
          },
        );
        const { admission, outcome, proof } = await rpc(read);
        const { status, signature, slot, settlement } = outcome;
        if (status === 'refunded') return { admission, outcome: { status, signature, slot }, proof };
        return { admission, outcome: { status, signature, slot, slotHash: settlement.slotHash }, proof };
      }
    },

    async readProof(ticket, known, options) {
      try {
        return await readProof(connection, ticket, known, options);
      } catch (error) {
        if (error instanceof HistorySearchPaused || error instanceof ProofReadPending) throw error;
        const reason = error instanceof ProofMismatch ? 'format' : rpcReason(error);
        // The outcome was finalized earlier, so any other answer about its transactions is missing history.
        throw new RpcFailure(isAnswer(error) ? 'history' : reason);
      }
    },

    async readAdmissionBlock(slot) {
      const [time, leaders] = await Promise.all([
        connection.getBlockTime(slot).catch(() => null),
        connection.getSlotLeaders(slot, 1).catch(() => []),
      ]);
      return { time, leader: leaders[0]?.toBase58() ?? null };
    },

    async readPrograms() {
      const [{ context, value }, config] = await Promise.all([
        rpc(
          connection.getMultipleAccountsInfoAndContext(programData, {
            commitment: 'finalized',
            dataSlice: { offset: 0, length: 45 },
          }),
        ),
        rpc(readPaidConfig(connection)),
      ]);
      if (!config) throw new RpcFailure('format');
      const [gacha, payments] = value.map(programState);
      return {
        contextSlot: context.slot,
        gacha,
        payments,
        quoteSigner: config.quoteSigner.toBase58(),
        treasury: config.treasury.toBase58(),
      };
    },

    async readProgramHistory(slot) {
      const histories = await Promise.all(
        programData.map((address, i) => programChanges(connection, address, i ? 'payments' : 'gacha', slot)),
      );
      return histories.some((changes) => changes === null)
        ? null
        : histories.flatMap((changes) => changes!).toSorted((a, b) => a.slot - b.slot);
    },
  };
}

/** Fixed fields of the Ticket account. `claimed` is followed by the TicketState discriminant. */
const paymentMintOffset = 8 + 32 + 32 + 16 + 1 + 8 + 32 + 32 + 8;
const claimedOffset = paymentMintOffset + 32 + 8 + 32;
