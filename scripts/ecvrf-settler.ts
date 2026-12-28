import type { EcvrfAdmission } from '../client/gacha.mjs';
import {
  countFailure,
  endClosed,
  newJob,
  planSettlement,
  type Action,
  type Attempt,
  type ChainView,
  type ClosedTicket,
  type Purchase,
  type Purpose,
  type SettlementEvent,
  type SettlementJob,
  type SettlementLimits,
  type SignatureView,
  type SignedTransaction,
  type TicketView,
} from './ecvrf-settlement';

/** An RPC read that did not answer. `reason` is a fixed word, because an RPC error can contain its URL. */
export class RpcFailure extends Error {
  /**
   * `history` means that the RPC answered, but no longer has the transactions of a closed ticket. `version`
   * means that the transaction may exist, in a version that the SDK does not read.
   */
  readonly reason: 'rateLimit' | 'transport' | 'format' | 'history' | 'version';
  constructor(reason: RpcFailure['reason']) {
    super(`RPC read failed: ${reason}`);
    this.reason = reason;
  }
}

/** A transaction that cannot be built from what the RPC returned. It counts toward the failure limits. */
export class BuildFailure extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`Transaction was not built: ${reason}`);
    this.reason = reason;
  }
}

export type SendResult =
  | { status: 'accepted' }
  /** The RPC says that this transaction was already processed. */
  | { status: 'duplicate' }
  /** Preflight failed, so this send did not leave the RPC. */
  | { status: 'rejected'; reason: string; rentAccountIndex?: number }
  /** Anything else, including a timeout. The transaction may have been sent. */
  | { status: 'unknown'; reason: string };

export type PurchaseView =
  | ({ state: TicketView['state'] } & (
      | { purchase: Purchase }
      /** No transaction of the settler fits this ticket. */
      | { unsupported: string; acceptedSlot: number | null }
    ))
  | ClosedTicket;

/** What the settler needs from RPC, the SDK and the signer. Reads throw `RpcFailure`. */
export interface SettlementChain {
  /** Read the ticket and its record account. No transaction history is needed. */
  readPurchase(ticket: string): Promise<PurchaseView>;
  /** Read and verify the purchase transaction, which a proof depends on. */
  readAdmission(ticket: string): Promise<{ admission: EcvrfAdmission; withheld: string | null }>;
  readTicket(purchase: Purchase): Promise<TicketView | ClosedTicket>;
  /** Read a final draw, also after its accounts were closed. */
  readOutcome(ticket: string): Promise<{ outcome: { status: 'settled' | 'refunded' } }>;
  readStatuses(signatures: string[]): Promise<ReadonlyMap<string, SignatureView>>;
  confirmedSlot(): Promise<number>;
  finalizedBlockHeight(): Promise<number>;
  /** The oldest unsettled ticket of the finalized fixed pool. */
  queueHead(onFinalizedRead?: (slot: number) => void): Promise<string | null>;
  /** Refunded tickets whose principal is still in escrow. A refund removes its ticket from the queue. */
  unclaimedRefunds(): Promise<string[]>;
  /** Null when the finalized ticket no longer needs the transaction. */
  build(
    purpose: Purpose,
    purchase: Purchase,
    /** `admission` is set for a settlement. */
    options: { fromSlot: number; alternate: number; admission: EcvrfAdmission | null; winner?: TicketView },
  ): Promise<SignedTransaction | null>;
  send(attempt: Attempt, options: { skipPreflight: boolean }): Promise<SendResult>;
}

export interface SettlementStore {
  load(ticket: string): Promise<SettlementJob | null>;
  /**
   * Durably replace the job if the stored revision is `next.revision - 1`, or if nothing is stored and
   * `next.revision` is 1. Returns false otherwise. A transaction is sent only after this returns true.
   */
  save(next: SettlementJob, options?: { recovered?: boolean }): Promise<boolean>;
  /** Tickets whose job is not `finished`. */
  unfinished(): Promise<string[]>;
}

export type Clock = { now(): number };

/** `unread` marks a claim whose saved transaction was sent again because the chain could not be read. */
export type SettlementProgress = { unread?: true } & (
  | { status: 'settled' | 'refunded' }
  | { status: 'sent' | 'unconfirmed'; purpose: Purpose; signature: string }
  | { status: 'rejected'; purpose: Purpose; signature: string; reason: string }
  | { status: 'waiting'; for: Extract<Action, { do: 'wait' }>['for'] }
  | { status: 'stopped'; purpose: Purpose; reason: string }
  | { status: 'unavailable'; reason: string }
  | { status: 'unsupported'; reason: string; acceptedSlot: number | null }
  /** Another worker saved this ticket first. */
  | { status: 'contended' }
);

export type { SettlementEvent };

type Ports = {
  store: SettlementStore;
  chain: SettlementChain;
  clock: Clock;
  limits: SettlementLimits;
  report(event: SettlementEvent): void;
  /** The refund drill that a new purchase belongs to. The store marks it used when it saves the job. */
  drill?(purchase: Purchase): number | null;
  /** False while a setting is wrong. Tickets are then refunded and not settled. */
  canSettle?: boolean;
  /** The same primary RPC with a request cap for winner claims only. */
  winnerChain?: SettlementChain;
};

export const failureReason = (error: unknown) => (error instanceof RpcFailure ? error.reason : 'unexpected');

export function createEcvrfSettler({
  store,
  chain,
  clock,
  limits,
  report,
  drill,
  canSettle = true,
  winnerChain = chain,
}: Ports) {
  type Unsupported = Extract<SettlementProgress, { status: 'unsupported' }>;
  type StepOptions = { claim?: boolean; reread?: boolean };
  const unsupported = new Map<string, { progress: Unsupported; until: number }>();
  /** Tickets seen at their deadline. A settlement sent after it can only fail and cost its fee. */
  const overdue = new Set<string>();
  const finalizedWins = new Map<string, TicketView>();

  /** Save a change and return the stored job, or null when another worker was first. */
  async function commit(job: SettlementJob) {
    const next = { ...job, revision: job.revision + 1 };
    return (await store.save(next)) ? next : null;
  }

  async function send(
    job: SettlementJob,
    attempt: Attempt,
    { first = false, reread = false, claim = false }: StepOptions & { first?: boolean },
  ): Promise<SettlementProgress> {
    const { purpose, signature } = attempt;
    const sending = claim && job.outcome === 'settled' ? winnerChain : chain;
    const result = await sending.send(attempt, { skipPreflight: attempt.preflightPassed });
    if (result.status === 'unknown') return { status: 'unconfirmed', purpose, signature };
    if (result.status === 'rejected') {
      const { reason, rentAccountIndex } = result;
      const rejected = { reason, slot: await sending.confirmedSlot(), maybeSent: !first, rentAccountIndex };
      await commit({ ...job, attempt: { ...attempt, rejected } });
      return { status: 'rejected', purpose, signature, reason };
    }
    // If this save is lost, the next send only repeats the preflight.
    if (!attempt.preflightPassed) await commit({ ...job, attempt: { ...attempt, preflightPassed: true } });
    // Read the result once. Another duplicate right after it means that the status is unreadable.
    return result.status === 'duplicate' && !reread && sending === chain
      ? step(job.ticket, { claim, reread: true })
      : { status: 'sent', purpose, signature };
  }

  async function readView(
    { ticket: id, purchase, attempt, past, outcome }: SettlementJob,
    claim: boolean,
  ): Promise<ChainView | ClosedTicket> {
    const winner = claim && outcome === 'settled';
    const reader = winner ? winnerChain : chain;
    const signatures = [...past, ...(attempt ? [attempt] : [])]
      .filter(({ purpose }) => !claim || purpose === 'claim')
      .map(({ signature }) => signature);
    let known: TicketView | undefined;
    if (winner) {
      // The ticket alone ends a paid claim and starts the first one, so most passes need one read or none.
      // Between this read and the statuses a claim can land. The contract refuses a second one.
      const read = finalizedWins.get(id) ?? (await reader.readTicket(purchase));
      finalizedWins.delete(id);
      if (read.state === 'closed') return read;
      known = read;
      if (known.claimed || !signatures.length)
        return {
          now: clock.now(),
          finalizedBlockHeight: 0,
          statuses: new Map(),
          ticket: known,
          confirmedSlot: known.slot,
        };
    }
    // A height read before the statuses proves that a missing signature has expired.
    const finalizedBlockHeight = await reader.finalizedBlockHeight();
    let failure: unknown = null;
    const statuses = signatures.length
      ? await reader.readStatuses(signatures).catch((error) => {
          failure = error;
          return new Map<string, SignatureView>();
        })
      : new Map<string, SignatureView>();
    const ticket = known ?? (await reader.readTicket(purchase));
    if (ticket.state === 'closed') return ticket;
    const confirmedSlot = claim ? ticket.slot : await chain.confirmedSlot();
    if (!claim && confirmedSlot >= purchase.deadlineSlot) overdue.add(id);
    if (failure) {
      // Before the deadline, another settlement could follow one that landed. From a finalized block at the
      // deadline on, the ticket alone decides: the contract refuses every settlement, a second refund and a
      // second claim, so a transaction of unknown result cannot pay twice.
      if (ticket.state === 'pending' && ticket.slot < purchase.deadlineSlot) throw failure;
      report({ code: 'unavailable', ticket: id, reason: failureReason(failure) });
    }
    return { now: clock.now(), finalizedBlockHeight, statuses, ticket, confirmedSlot };
  }

  /** Somebody else closed the ticket. That stops nothing: its outcome is saved, or still in the history. */
  async function end(job: SettlementJob, reader: SettlementChain): Promise<SettlementProgress> {
    const { ticket } = job;
    let { outcome } = job;
    try {
      outcome ??= (await reader.readOutcome(ticket)).outcome.status;
    } catch (error) {
      if (!(error instanceof RpcFailure) || error.reason !== 'history') throw error;
      const unrestored = (job.unrestored ?? 0) + 1;
      if (unrestored < limits.maxSameFailures) {
        const retryAt = clock.now() + limits.retryDelayMs * 2 ** (unrestored - 1);
        await commit({ ...job, unrestored, retryAt });
        return { status: 'waiting', for: 'retry' };
      }
    }
    if (!(await commit(endClosed(job, outcome)))) return { status: 'contended' };
    if (outcome) return { status: outcome };
    report({ code: 'history-unavailable', ticket });
    return { status: 'unavailable', reason: 'history' };
  }

  async function step(
    ticket: string,
    { claim = false, reread = false }: StepOptions,
  ): Promise<SettlementProgress> {
    let job = await store.load(ticket);
    if (!job) {
      if (claim) return { status: 'waiting', for: 'finality' };
      const known = unsupported.get(ticket);
      if (known && clock.now() < known.until) return known.progress;
      const found = await chain.readPurchase(ticket);
      // The queue and the scans name only open tickets, so this RPC is behind.
      if (found.state === 'closed') throw new RpcFailure('format');
      if ('unsupported' in found) {
        const { unsupported: reason, acceptedSlot } = found;
        const progress = { status: 'unsupported', reason, acceptedSlot } as const;
        unsupported.set(ticket, { progress, until: clock.now() + limits.unsupportedCheckMs });
        report({ code: 'unsupported', ticket, reason });
        return progress;
      }
      job = newJob(found.purchase, drill?.(found.purchase) ?? null);
      if (!(await store.save(job))) return { status: 'contended' };
      if (job.drill !== null) report({ code: 'refund-drill', ticket, drill: job.drill });
    }
    if (job.outcome && (claim ? job.claimState === 'done' : job.finished)) {
      overdue.delete(ticket);
      return { status: job.outcome };
    }
    const deferred = job.claimState === 'deferred_zero_balance';
    if (claim && job.outcome !== 'settled' && !deferred) return { status: 'waiting', for: 'finality' };
    if (!claim && deferred) return { status: 'waiting', for: 'retry' };
    if (clock.now() < job.retryAt) {
      const purpose = job.outcome === 'refunded' ? 'claim' : 'refund';
      const reason = job.failures[purpose]?.halted;
      return reason ? { status: 'stopped', purpose, reason } : { status: 'waiting', for: 'retry' };
    }

    let chainView: ChainView | ClosedTicket;
    try {
      chainView = await readView(job, claim);
    } catch (error) {
      const { attempt } = job;
      if (!(error instanceof RpcFailure) || !attempt || attempt.rejected) throw error;
      if (attempt.purpose === 'settle' && (!canSettle || overdue.has(ticket))) throw error;
      // The same bytes can land at most once, so an RPC that refuses reads does not hold them back.
      report({ code: 'unavailable', ticket, reason: error.reason });
      const progress = await send(job, attempt, { claim, reread });
      return claim ? { ...progress, unread: true } : progress;
    }
    if (!('ticket' in chainView)) return end(job, claim && job.outcome === 'settled' ? winnerChain : chain);
    const { ticket: view, now } = chainView;
    const planned = planSettlement(job, chainView, limits, { canSettle, claim });
    const { action } = planned;
    if (action.do === 'send') return send(job, action.attempt, { claim, reread });

    let next = planned.job;
    let progress: SettlementProgress;
    const events = [...planned.events];
    if (action.do === 'build' && action.purpose === 'settle' && !next.admission) {
      // Read on every pass until it succeeds. The plan moves on to the refund at the deadline.
      const { admission, withheld } = await chain.readAdmission(ticket);
      const saved = await commit({ ...next, admission, withheld });
      if (!saved) return { status: 'contended' };
      if (withheld) {
        report({ code: 'withheld', ticket, reason: withheld });
        return { status: 'waiting', for: 'deadline' };
      }
      job = saved;
      next = saved;
    }
    if (action.do === 'build') {
      const { purpose, alternate } = action;
      const { purchase, admission } = next;
      try {
        const winner = claim && next.outcome === 'settled' ? view : undefined;
        const signed = await (winner ? winnerChain : chain).build(purpose, purchase, {
          fromSlot: view.slot,
          alternate,
          admission,
          winner,
        });
        const late = purpose === 'settle' && (await chain.confirmedSlot()) >= purchase.deadlineSlot;
        if (signed && !late) {
          const attempt: Attempt = { ...signed, purpose, preflightPassed: false, rejected: null };
          const saved = await commit({ ...next, attempt });
          if (!saved) return { status: 'contended' };
          events.forEach(report);
          return await send(saved, attempt, { claim, first: true, reread });
        }
        progress = { status: 'waiting', for: late ? 'deadline' : 'finality' };
      } catch (error) {
        if (!(error instanceof BuildFailure)) throw error;
        const { reason } = error;
        const counted = countFailure(next, { purpose, reason, charged: false }, now, limits);
        next = counted.job;
        events.push(...counted.events);
        progress = { status: 'unavailable', reason };
      }
    } else if (action.do === 'done') progress = { status: next.outcome! };
    else if (action.do === 'stop')
      progress = { status: 'stopped', purpose: action.purpose, reason: action.reason };
    else progress = { status: 'waiting', for: action.for };

    if (next !== job && !(await commit(next))) return { status: 'contended' };
    if (!claim && progress.status === 'settled' && !view.claimed && view.treasury) {
      if (finalizedWins.size >= 100) finalizedWins.delete(finalizedWins.keys().next().value!);
      finalizedWins.set(ticket, view);
    }
    events.forEach(report);
    return progress;
  }

  /** Move one ticket forward by at most one transaction. Call it again until it is settled or refunded. */
  async function advance(ticket: string, options: StepOptions = {}): Promise<SettlementProgress> {
    try {
      return await step(ticket, options);
    } catch (error) {
      const reason = failureReason(error);
      report({ code: 'unavailable', ticket, reason });
      return { status: 'unavailable', reason };
    }
  }

  return {
    advance: (ticket: string) => advance(ticket),

    /** Advance one winner's claim or a deferred refund claim independently of the settlement queue. */
    advanceClaim: (ticket: string) => advance(ticket, { claim: true }),

    /**
     * Advance the queue head and every saved ticket. One ticket cannot stop another. A caller that has just
     * read the head passes it, including null for an empty queue or an unavailable read.
     */
    async advanceAll(known?: string | null) {
      const head =
        known === undefined
          ? await chain.queueHead().catch((error) => {
              report({ code: 'queue-unavailable', reason: failureReason(error) });
              return null;
            })
          : known;
      const tickets = new Set([...(head ? [head] : []), ...(await store.unfinished())]);
      return new Map(
        await Promise.all([...tickets].map(async (ticket) => [ticket, await advance(ticket)] as const)),
      );
    },

    /**
     * Find refunds whose claim was lost together with the saved state. Run it when a worker starts.
     * Returns false when the RPC refuses the scan or a found ticket. `advanceAll` does not depend on it.
     */
    async recover() {
      try {
        const found = await Promise.all((await chain.unclaimedRefunds()).map((ticket) => advance(ticket)));
        return found.every(({ status }) => status !== 'unavailable');
      } catch (error) {
        report({ code: 'scan-unavailable', reason: failureReason(error) });
        return false;
      }
    },

    /** Recover missing jobs from finalized fixed SOL wins. Sending happens in the separate claim pass. */
    async recoverWins(scan: () => Promise<string[]>) {
      let tickets;
      try {
        tickets = await scan();
      } catch (error) {
        report({ code: 'scan-unavailable', reason: failureReason(error) });
        return false;
      }
      let complete = true;
      for (const ticket of tickets) {
        try {
          if (await store.load(ticket)) continue;
          const found = await winnerChain.readPurchase(ticket);
          if (found.state !== 'settled' || !('purchase' in found)) continue;
          await store.save(
            { ...newJob(found.purchase), outcome: 'settled', finished: true, claimState: 'pending' },
            { recovered: true },
          );
        } catch (error) {
          report({ code: 'unavailable', ticket, reason: failureReason(error) });
          complete = false;
        }
      }
      return complete;
    },

    /** Clear the failure counts of a stopped ticket after an operator has fixed the cause. */
    async resume(ticket: string) {
      const job = await store.load(ticket);
      return !!job && (await commit({ ...job, failures: {}, retryAt: 0 })) !== null;
    },
  };
}
