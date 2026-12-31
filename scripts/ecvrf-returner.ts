import {
  HistorySearchPaused,
  ProofReadPending,
  type HistorySearch,
  type KnownSignatures,
  type ReadProofOptions,
  type SavedProof,
} from './ecvrf-proofs';
import type { Purchase, SignatureView, SignedTransaction } from './ecvrf-settlement';
import { BuildFailure, type Clock, type PurchaseView, type SendResult } from './ecvrf-settler';

/** Claims and closes of this many tickets fit into one transaction with two treasuries, whoever the buyers are. */
export const RETURNS_PER_TRANSACTION = 7;
/** The program closes a ticket whose ID expires later than this many seconds from now. Those IDs are random. */
const RANDOM_ID_SECONDS = 3_153_600_000n;
/** Slightly longer than a slot on Devnet, so that one look at the chain is usually enough. */
const SLOT_MS = 260;
/** Until the result of a sent transaction is read. It is final by then. */
const CONFIRM_MS = 15_000;
const RETRY_MS = 60_000;
const LONGEST_RETRY_MS = 6 * 3_600_000;
const DAY_MS = 86_400_000;
const TOO_LARGE = 'TransactionTooLarge';

/** The next midnight UTC, when the requests of the day start again. */
const nextDay = (at: number) => (Math.floor(at / DAY_MS) + 1) * DAY_MS;
/** Failed claims in the transaction of a return, after which the claim is sent by itself. */
const COMBINED_FAILURES = 2;
/** Closes in a row that were too early and are repeated soon. */
const EARLY_CLOSES = 2;
/** Reads without the history of a draw, half of them through its close, after which there is no proof. */
const HISTORY_READS = 4;

/** One ticket whose storage deposit is still on chain, as the store knows it. */
export type Deposit = {
  purchase: Purchase;
  /** Send this ticket without others, because a shared transaction failed. */
  alone: boolean;
  failures: number;
};

export type ReturnAttempt = SignedTransaction & {
  /** Tickets that the transaction also claims. */
  claims: string[];
  sentAt: number;
};

export type DepositView =
  | { state: 'closed' }
  | {
      state: 'open';
      claimed: boolean;
      /** The buyer of a refund, or the treasury that the ticket saved. */
      recipient: string;
      /** The program closes the ticket only in a later slot. */
      closableAfter: number;
      /** Unix seconds in the ticket's ID. The program refuses to close before them, unless the ID is random. */
      expiry: bigint;
    };

/** What a return needs from RPC, the SDK and the signer. Reads throw `RpcFailure`. */
export interface ReturnChain {
  /** The clock and both accounts of every ticket, from one finalized read. */
  readDeposits(tickets: Purchase[]): Promise<{
    slot: number;
    clock: { slot: number; time: number };
    deposits: DepositView[];
  }>;
  feePayerBalance(): Promise<number>;
  /** One transaction that closes every ticket, and first claims those with `claimTo`. */
  buildReturn(
    items: { purchase: Purchase; claimTo: string | null }[],
    fromSlot: number,
  ): Promise<SignedTransaction>;
  send(attempt: SignedTransaction, options: { skipPreflight: boolean }): Promise<SendResult>;
  finalizedBlockHeight(): Promise<number>;
  readStatuses(signatures: string[]): Promise<ReadonlyMap<string, SignatureView>>;
  readProof(ticket: string, known: KnownSignatures, options: ReadProofOptions): Promise<SavedProof>;
  readPurchase(ticket: string): Promise<PurchaseView>;
  /** Claimed fixed-pool SOL tickets that are still open. */
  unreturned(): Promise<string[]>;
}

export interface ReturnStore {
  /** The transaction in flight with its tickets, or null. There is at most one. */
  inFlight(): { attempt: ReturnAttempt; deposits: Deposit[] } | null;
  /** Tickets that may be closed now, the oldest first. Each has a public proof that was read back. */
  due(now: number): Deposit[];
  /** Durably save the transaction for its tickets. False if another transaction is in flight. */
  saveAttempt(tickets: string[], attempt: ReturnAttempt, at: number): Promise<boolean>;
  /** Forget the transaction in flight, and look at its tickets again at `at`. */
  dropAttempt(at: number, options?: { alone?: boolean }): void;
  postpone(ticket: string, at: number): void;
  /** Count a transaction that failed for one ticket. Returns the number so far. */
  countFailure(ticket: string): number;
  /** Count a transaction that never landed or came too early. Returns how many in a row. */
  countLoss(ticket: string): number;
  /** Leave the claim of this ticket to the winners' claims. The return then waits for it. */
  claimAlone(ticket: string): void;
  /** Both accounts are closed, so the ticket is also claimed. */
  finish(ticket: string): void;

  /** A finished draw without a proof that is due, or undefined. `reads` counts those without its history. */
  missingProof(now: number):
    | {
        ticket: string;
        known: KnownSignatures;
        reads: number;
        failures: number;
        search: HistorySearch;
      }
    | undefined;
  saveProof(ticket: string, proof: SavedProof, now: number): Promise<void>;
  /** Count a read that got no answer. The next one goes on at `at` where this one began. */
  delayProof(ticket: string, at: number): void;
  /** Count a read without the history. The next one searches all of it at `at`. Returns how many there were. */
  countMissingHistory(ticket: string, at: number): number;
  /** Go on at `at` from `search`. Returns how often this ticket has paused. */
  pauseProof(ticket: string, at: number, search: HistorySearch): number;
  /** No proof can be made, so this ticket is never closed. */
  loseHistory(ticket: string): void;
  knows(ticket: string): boolean;
  /** Save a claimed ticket that only the chain knows. */
  recover(purchase: Purchase, outcome: 'settled' | 'refunded'): Promise<void>;
}

export type ReturnEvent =
  /**
   * Both accounts are closed, so the deposit is back with its buyer. `sent` is the worker's transaction, or
   * null. Even with one, somebody else can have closed the ticket first.
   */
  | { code: 'returned'; ticket: string; sent: string | null }
  | { code: 'return-failed'; ticket: string; reason: string; signature: string | null; claiming: boolean }
  /** docs/SETTLER.md says how to claim by hand. */
  | { code: 'return-claims-alone'; ticket: string; reason: string }
  | { code: 'return-split'; tickets: number; reason: string; signature: string | null }
  | { code: 'history-unavailable'; ticket: string }
  /** The history of the ticket is too long for one day, for the `days`th day. The search goes on tomorrow. */
  | { code: 'history-search-paused'; ticket: string; days: number };

/** Milliseconds until the program closes a ticket, or 0. The slots and the time are those of the chain. */
export function waitToClose(
  clock: { slot: number; time: number },
  { closableAfter, expiry }: { closableAfter: number; expiry: bigint },
) {
  const slots = Math.max(0, closableAfter + 1 - clock.slot);
  const seconds = expiry - BigInt(clock.time);
  const random = seconds > RANDOM_ID_SECONDS;
  // The random ID of an old purchase can look like a time decades ahead. Look again once a day.
  const time = random || seconds < 0n ? 0 : Math.min(Number(seconds + 1n) * 1_000, DAY_MS);
  return Math.max(slots * SLOT_MS, time);
}

type Ports = {
  chain: ReturnChain;
  store: ReturnStore;
  clock: Clock;
  /** Whether the balance still covers everything promised to purchases and refunds after this fee. */
  maySpend(balance: number): boolean;
  /** Called around every send, because the saved balance is then too high. */
  onSpend(): void;
  report(event: ReturnEvent): void;
};

/** Return the storage deposits of finished purchases. It never settles, refunds or stops anything. */
export function createEcvrfReturner({ chain, store, clock, maySpend, onSpend, report }: Ports) {
  const backOff = (failures: number) =>
    clock.now() + Math.min(RETRY_MS * 2 ** (failures - 1), LONGEST_RETRY_MS);
  /** For what is no fault of the tickets, so each day starts with the oldest ones again. */
  const waitForDay = (times: number, sentAt: number) => Math.min(backOff(times), nextDay(sentAt));

  /** The next midnight UTC, or later if that is less than six hours away. */
  const muchLater = () => Math.max(nextDay(clock.now()), clock.now() + LONGEST_RETRY_MS);

  type Flight = NonNullable<ReturnType<ReturnStore['inFlight']>>;

  /** A shared transaction fails as a whole, so its tickets are tried one by one. */
  function fail(flight: Flight, reason: string) {
    const { attempt, deposits } = flight;
    const { signature, claims } = attempt;
    if (reason === 'CloseNotReady' && tooEarly(flight)) return;
    if (deposits.length > 1) {
      report({ code: 'return-split', tickets: deposits.length, reason, signature });
      return store.dropAttempt(clock.now(), { alone: true });
    }
    const [{ purchase }] = deposits;
    failOne(purchase.ticket, reason, signature, claims.length > 0);
  }

  /**
   * It says only that the look at the chain was early, so the same tickets are sent again soon. The third time
   * in a row, shared ones are split, because one of them can hold back the others. One ticket for which it
   * lasts must not use up the requests of the day, so it then waits like a lost send. False means split.
   */
  function tooEarly({ attempt, deposits }: Flight) {
    const losses = deposits.map(({ purchase }) => store.countLoss(purchase.ticket));
    const longer = Math.max(...losses) - EARLY_CLOSES;
    if (longer > 0 && deposits.length > 1) return false;
    store.dropAttempt(longer > 0 ? waitForDay(longer, attempt.sentAt) : clock.now() + CONFIRM_MS);
    return true;
  }

  function failOne(ticket: string, reason: string, signature: string | null, claiming: boolean) {
    const failures = store.countFailure(ticket);
    if (signature) store.dropAttempt(backOff(failures));
    else store.postpone(ticket, backOff(failures));
    report({ code: 'return-failed', ticket, reason, signature, claiming });
    if (!claiming || failures < COMBINED_FAILURES) return;
    store.claimAlone(ticket);
    report({ code: 'return-claims-alone', ticket, reason });
  }

  /** `balance` is compared once more right before the send, because a reservation can come in between. */
  async function send(flight: Flight, balance: number) {
    const { attempt } = flight;
    if (!maySpend(balance)) return;
    onSpend();
    // A repeat of one that landed is a duplicate in preflight, so it costs nothing.
    const result = await chain.send(attempt, { skipPreflight: false }).finally(onSpend);
    if (result.status === 'rejected') fail(flight, result.reason);
  }

  /** Read the tickets of the transaction in flight. Only a transaction that is not final yet costs more. */
  async function follow(flight: Flight) {
    const { attempt, deposits } = flight;
    const { signature } = attempt;
    const view = await chain.readDeposits(deposits.map(({ purchase }) => purchase));
    const open = deposits.filter((_, i) => view.deposits[i].state === 'open');
    if (!open.length) {
      for (const { purchase } of deposits) {
        store.finish(purchase.ticket);
        report({ code: 'returned', ticket: purchase.ticket, sent: signature });
      }
      return;
    }
    // A height read before the status proves that a missing signature has expired.
    const height = await chain.finalizedBlockHeight();
    const status = (await chain.readStatuses([signature])).get(signature);
    const later = () =>
      deposits.forEach(({ purchase }) => store.postpone(purchase.ticket, clock.now() + CONFIRM_MS));
    // The finalized accounts must already reflect the slot of the result.
    if (status && (status.error === null || view.slot < status.slot)) return later();
    if (status) return fail(flight, status.error!);
    if (height > attempt.lastValidBlockHeight) {
      const losses = deposits.map(({ purchase }) => store.countLoss(purchase.ticket));
      return store.dropAttempt(waitForDay(Math.max(...losses), attempt.sentAt));
    }
    later();
    await send(flight, await chain.feePayerBalance());
  }

  async function start(due: Deposit[]) {
    const batch = due[0].alone ? due.slice(0, 1) : due.filter(({ alone }) => !alone);
    const deposits = batch.slice(0, RETURNS_PER_TRANSACTION);
    const {
      slot,
      clock: chainClock,
      deposits: views,
    } = await chain.readDeposits(deposits.map(({ purchase }) => purchase));
    const ready: { deposit: Deposit; claimTo: string | null }[] = [];
    deposits.forEach((deposit, i) => {
      const view = views[i];
      const { ticket } = deposit.purchase;
      if (view.state === 'closed') {
        store.finish(ticket);
        return report({ code: 'returned', ticket, sent: null });
      }
      const wait = waitToClose(chainClock, view);
      // Slots can be slower than expected and the clock of the chain late, and each look is a request.
      if (wait) return store.postpone(ticket, clock.now() + Math.max(wait, CONFIRM_MS));
      ready.push({ deposit, claimTo: view.claimed ? null : view.recipient });
    });
    if (!ready.length) return;
    const balance = await chain.feePayerBalance();
    if (!maySpend(balance)) return;

    let signed: SignedTransaction | null = null;
    while (!signed) {
      try {
        signed = await chain.buildReturn(
          ready.map(({ deposit, claimTo }) => ({ purchase: deposit.purchase, claimTo })),
          slot,
        );
      } catch (error) {
        if (!(error instanceof BuildFailure)) throw error;
        // Different treasuries need more room. The other half stays due, and follows in the next pass.
        if (error.reason === TOO_LARGE && ready.length > 1) {
          ready.length = Math.ceil(ready.length / 2);
          continue;
        }
        for (const { deposit, claimTo } of ready)
          failOne(deposit.purchase.ticket, error.reason, null, claimTo !== null);
        return;
      }
    }
    const claims = ready.filter(({ claimTo }) => claimTo).map(({ deposit }) => deposit.purchase.ticket);
    const attempt = { ...signed, claims, sentAt: clock.now() };
    const tickets = ready.map(({ deposit }) => deposit.purchase.ticket);
    // Saved before the send, so a restarted worker follows the same transaction.
    if (!(await store.saveAttempt(tickets, attempt, clock.now() + CONFIRM_MS))) return;
    await send({ attempt, deposits: ready.map(({ deposit }) => deposit) }, balance);
  }

  /** Make the proof of a draw that finished before the worker saved proofs, or whose first read failed. */
  async function prove() {
    const missing = store.missingProof(clock.now());
    if (!missing) return false;
    const { ticket, known, reads, failures, search } = missing;
    try {
      // The logs of an open ticket and the close of a closed one hold the same terms.
      const proof = await chain.readProof(ticket, known, { closed: reads % 2 === 1, search });
      await store.saveProof(ticket, proof, clock.now());
    } catch (error) {
      if (error instanceof HistorySearchPaused) {
        const days = store.pauseProof(ticket, nextDay(clock.now()), error.search);
        if (days > 1) report({ code: 'history-search-paused', ticket, days });
        return true;
      }
      const { reason } = error as { reason?: string };
      // A limit of the search says nothing about the history, but these answers do.
      const missing = reason === 'history' || reason === 'format';
      if (!missing) {
        store.delayProof(ticket, backOff(failures + 1));
        if (error instanceof ProofReadPending) return true;
        throw error;
      }
      // One outage must not answer all of these reads, so only the second one follows soon.
      const missed = store.countMissingHistory(ticket, reads ? muchLater() : backOff(1));
      if (missed < HISTORY_READS) return true;
      store.loseHistory(ticket);
      report({ code: 'history-unavailable', ticket });
    }
    return true;
  }

  return {
    /**
     * Follow the transaction in flight, or else make one missing proof or start the next transaction. The
     * proofs go first, because several old tickets then share a transaction.
     */
    async advance() {
      const flight = store.inFlight();
      if (flight) return follow(flight);
      const due = store.due(clock.now());
      if (due.length < RETURNS_PER_TRANSACTION && (await prove())) return;
      if (due.length) await start(due);
    },
    async prove() {
      await prove();
    },

    /** Find claimed tickets that no saved state knows, after lost storage. */
    async recover() {
      for (const ticket of await chain.unreturned()) {
        if (store.knows(ticket)) continue;
        const found = await chain.readPurchase(ticket);
        if ('purchase' in found && found.state !== 'pending')
          await store.recover(found.purchase, found.state);
      }
    },
  };
}
