import { Program } from '@anchor-lang/core';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  SendTransactionError,
  SYSVAR_SLOT_HASHES_PUBKEY,
  Transaction,
  type AccountInfo,
} from '@solana/web3.js';
import { publicKeyFromSeed } from '@collectorcrypt/ecvrf';
import bs58 from 'bs58';
import {
  claimTicketInstruction,
  ecvrfConfigAddress,
  ecvrfRecordAddress,
  gachaProgram,
  poolAddress,
  readEcvrfDraw,
  refundEcvrfInstruction,
  settleEcvrfInstruction,
  verifyEcvrfAdmission,
  type EcvrfAdmission,
} from '../client/gacha.mjs';
import idl from '../client/idl/gacha.json';
import paymentsIdl from '../client/idl/payments.json';
import { nativeMint, programId as paymentsProgram, readPaidConfig } from '../client/payments.mjs';
import type { Gacha } from '../client/types/gacha';
import type { CheckChain, ProgramChange } from './ecvrf-check';
import { proveEcvrfAdmission } from './ecvrf-prover';
import type { Purchase, Purpose } from './ecvrf-settlement';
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

export type RelayerChain = SettlementChain &
  CheckChain & {
    /** Whether the settling RPC serves the configured cluster. */
    rightCluster(): Promise<boolean>;
    /** Whether the pool registered the configured deployment ID and the prover's public key. */
    rightPool(): Promise<boolean>;
    /** Whether the settling RPC serves transactions. A purchase whose transaction is unreadable cannot be settled. */
    servesHistory(): Promise<boolean>;
    feePayerBalance(): Promise<number>;
    /** Finalized fixed-pool SOL wins whose proceeds are still in escrow. */
    unclaimedWins(): Promise<string[]>;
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
    const tx = await rpc(
      connection.getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 }),
    );
    if (!tx?.meta) return null;
    const { message } = tx.transaction;
    const keys = message.getAccountKeys({ accountKeysFromLookups: tx.meta.loadedAddresses });
    const calls = [
      ...message.compiledInstructions.map(({ programIdIndex, accountKeyIndexes, data }) => ({
        programIdIndex,
        accounts: accountKeyIndexes,
        data: Buffer.from(data),
      })),
      ...(tx.meta.innerInstructions ?? []).flatMap(({ instructions }) =>
        instructions.map(({ programIdIndex, accounts, data }) => ({
          programIdIndex,
          accounts,
          data: Buffer.from(bs58.decode(data)),
        })),
      ),
    ];
    for (const { programIdIndex, accounts, data } of calls) {
      // A transaction can also name the account without changing it.
      if (!keys.get(programIdIndex)?.equals(loader) || data.length < 4) continue;
      if (!accounts.some((index) => keys.get(index)?.equals(address))) continue;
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

  async function unclaimed(state: 'Won' | 'Refunded') {
    const filters = [
      { memcmp: { ...coder.memcmp('ticket', poolAddress.toBuffer()) } },
      { memcmp: { offset: claimedOffset, bytes: bs58.encode([0, state === 'Won' ? 1 : 2]) } },
    ];
    if (state === 'Won')
      filters.push({ memcmp: { offset: paymentMintOffset, bytes: nativeMint.toBase58() } });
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
      const transaction = await rpc(
        connection.getTransaction(newest.signature, {
          commitment: 'finalized',
          maxSupportedTransactionVersion: 0,
        }),
      );
      return transaction?.slot === newest.slot;
    },

    async readPurchase(address) {
      const ticketKey = new PublicKey(address);
      const {
        value: [ticketAccount, recordAccount],
      } = await rpc(
        connection.getMultipleAccountsInfoAndContext([ticketKey, ecvrfRecordAddress(ticketKey)], 'finalized'),
      );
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
      const { data } = await rpc(readEcvrfDraw(connection, { ticket: new PublicKey(ticket) }));
      const { admission } = data.ecvrf;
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

    async queueHead() {
      const account = await rpc(connection.getAccountInfo(poolAddress, 'finalized'));
      if (!account?.owner.equals(gachaProgram)) throw new RpcFailure('format');
      const pool = coder.decode('pool', account.data);
      return pool.queue[pool.settled]?.toBase58() ?? null;
    },

    unclaimedWins: () => unclaimed('Won'),
    unclaimedRefunds: () => unclaimed('Refunded'),

    async build(purpose, purchase, { fromSlot, alternate, admission, winner }) {
      if (!(await rightCluster())) throw new BuildFailure('WrongCluster');
      let built;
      try {
        if (purpose === 'claim' && winner?.state === 'settled' && winner.treasury) {
          built = await program.methods
            .claimPayment()
            .accountsStrict({
              pool: new PublicKey(purchase.pool),
              receipt: new PublicKey(purchase.ticket),
              buyer: new PublicKey(purchase.buyer),
              recipient: new PublicKey(winner.treasury),
              paymentMint: null,
              escrowToken: null,
              recipientToken: null,
              tokenProgram: null,
            })
            .instruction();
        } else {
          built = await instruction(purpose, purchase, admission, alternate);
        }
      } catch (error) {
        throw buildFailure(error);
      }
      if (!built) return null;
      const { context, value } = await rpc(
        connection.getLatestBlockhashAndContext({ commitment: 'finalized', minContextSlot: fromSlot }),
      );
      const transaction = new Transaction({ feePayer: feePayer.publicKey, ...value });
      if (unitPrice && (priorityFee.spend?.(priorityLamports) ?? true))
        transaction.add(
          ComputeBudgetProgram.setComputeUnitLimit({ units: unitLimit }),
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: unitPrice }),
        );
      const message = transaction.add(built).serializeMessage();
      const signed = await feePayer.signTransaction(transaction);
      if (!signed.signature || !signed.serializeMessage().equals(message))
        throw new BuildFailure('FeePayerRejected');
      const buyerIndex =
        purpose === 'claim'
          ? signed.compileMessage().accountKeys.findIndex((key) => key.toBase58() === purchase.buyer)
          : -1;
      return {
        signature: bs58.encode(signed.signature),
        transaction: signed.serialize().toString('base64'),
        lastValidBlockHeight: value.lastValidBlockHeight,
        // A node behind the slot after the admission cannot read the slot hash in preflight.
        minContextSlot:
          purpose === 'settle' ? Math.max(context.slot, purchase.acceptedSlot + 1) : context.slot,
        ...(buyerIndex > 0 && { buyerIndex }),
      };
    },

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

    async readOutcome(ticket) {
      const { data } = await rpc(readEcvrfDraw(connection, { ticket: new PublicKey(ticket) }));
      const { status, signature, updatedSlot: slot } = data;
      const { admission } = data.ecvrf;
      if (status === 'refunded') return { admission, outcome: { status, signature, slot } };
      if (status !== 'settled' || !data.ecvrf.settlement) throw new RpcFailure('format');
      const { slotHash } = data.ecvrf.settlement;
      return { admission, outcome: { status, signature, slot, slotHash } };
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
