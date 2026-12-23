import type { EcvrfAdmission } from '../client/gacha.mjs';
import {
  countFailure,
  newJob,
  planSettlement,
  type Action,
  type Attempt,
  type ChainView,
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
  readonly reason: 'rateLimit' | 'transport' | 'format';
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
  | { status: 'rejected'; reason: string }
  /** Anything else, including a timeout. The transaction may have been sent. */
  | { status: 'unknown'; reason: string };

/** What the settler needs from RPC, the SDK and the signer. Reads throw `RpcFailure`. */
export interface SettlementChain {
  readAdmission(ticket: string): Promise<{ admission: EcvrfAdmission } | { unsupported: string }>;
  readTicket(admission: EcvrfAdmission): Promise<TicketView>;
  readStatuses(signatures: string[]): Promise<ReadonlyMap<string, SignatureView>>;
  confirmedSlot(): Promise<number>;
  finalizedBlockHeight(): Promise<number>;
  /** The oldest unsettled ticket of the finalized fixed pool. */
  queueHead(): Promise<string | null>;
  /** Refunded tickets whose principal is still in escrow. A refund removes its ticket from the queue. */
  unclaimedRefunds(): Promise<string[]>;
  /** Null when the finalized ticket no longer needs the transaction. */
  build(
    purpose: Purpose,
    admission: EcvrfAdmission,
    options: { fromSlot: number; alternate: number },
  ): Promise<SignedTransaction | null>;
  send(attempt: Attempt, options: { skipPreflight: boolean }): Promise<SendResult>;
}

export interface SettlementStore {
  load(ticket: string): Promise<SettlementJob | null>;
  /**
   * Durably replace the job if the stored revision is `next.revision - 1`, or if nothing is stored and
   * `next.revision` is 1. Returns false otherwise. A transaction is sent only after this returns true.
   */
  save(next: SettlementJob): Promise<boolean>;
  /** Tickets whose job is not `finished`. */
  unfinished(): Promise<string[]>;
}

export type Clock = { now(): number };

export type SettlementProgress =
  | { status: 'settled' | 'refunded' }
  | { status: 'sent' | 'unconfirmed'; purpose: Purpose; signature: string }
  | { status: 'rejected'; purpose: Purpose; signature: string; reason: string }
  | { status: 'waiting'; for: Extract<Action, { do: 'wait' }>['for'] }
  | { status: 'stopped'; purpose: Purpose; reason: string }
  | { status: 'unsupported' | 'unavailable'; reason: string }
  /** Another worker saved this ticket first. */
  | { status: 'contended' };

export type { SettlementEvent };

type Ports = {
  store: SettlementStore;
  chain: SettlementChain;
  clock: Clock;
  limits: SettlementLimits;
  report(event: SettlementEvent): void;
  /** The refund drill that a new purchase belongs to. The store marks it used when it saves the job. */
  drill?(admission: EcvrfAdmission): number | null;
};

export const failureReason = (error: unknown) => (error instanceof RpcFailure ? error.reason : 'unexpected');

export function createEcvrfSettler({ store, chain, clock, limits, report, drill }: Ports) {
  const unsupported = new Map<string, { reason: string; until: number }>();

  /** Save a change and return the stored job, or null when another worker was first. */
  async function commit(job: SettlementJob) {
    const next = { ...job, revision: job.revision + 1 };
    return (await store.save(next)) ? next : null;
  }

  async function send(job: SettlementJob, attempt: Attempt, first: boolean): Promise<SettlementProgress> {
    const { purpose, signature } = attempt;
    const result = await chain.send(attempt, { skipPreflight: attempt.preflightPassed });
    if (result.status === 'unknown') return { status: 'unconfirmed', purpose, signature };
    if (result.status === 'rejected') {
      const { reason } = result;
      const rejected = { reason, slot: await chain.confirmedSlot(), maybeSent: !first };
      await commit({ ...job, attempt: { ...attempt, rejected } });
      return { status: 'rejected', purpose, signature, reason };
    }
    // If this save is lost, the next send only repeats the preflight.
    if (!attempt.preflightPassed) await commit({ ...job, attempt: { ...attempt, preflightPassed: true } });
    return result.status === 'duplicate' ? step(job.ticket) : { status: 'sent', purpose, signature };
  }

  async function readView({ admission, attempt, past }: SettlementJob): Promise<ChainView> {
    // A height read before the statuses proves that a missing signature has expired.
    const finalizedBlockHeight = await chain.finalizedBlockHeight();
    const signatures = [...past, ...(attempt ? [attempt] : [])].map(({ signature }) => signature);
    const statuses = signatures.length ? await chain.readStatuses(signatures) : new Map();
    const ticket = await chain.readTicket(admission);
    const confirmedSlot = await chain.confirmedSlot();
    return { now: clock.now(), finalizedBlockHeight, statuses, ticket, confirmedSlot };
  }

  async function step(ticket: string): Promise<SettlementProgress> {
    let job = await store.load(ticket);
    if (!job) {
      const known = unsupported.get(ticket);
      if (known && clock.now() < known.until) return { status: 'unsupported', reason: known.reason };
      const found = await chain.readAdmission(ticket);
      if ('unsupported' in found) {
        unsupported.set(ticket, {
          reason: found.unsupported,
          until: clock.now() + limits.unsupportedCheckMs,
        });
        report({ code: 'unsupported', ticket, reason: found.unsupported });
        return { status: 'unsupported', reason: found.unsupported };
      }
      job = newJob(ticket, found.admission, drill?.(found.admission) ?? null);
      if (!(await store.save(job))) return { status: 'contended' };
      if (job.drill !== null) report({ code: 'refund-drill', ticket, drill: job.drill });
    }
    if (job.finished && job.outcome) return { status: job.outcome };
    if (clock.now() < job.retryAt) {
      const purpose = job.outcome === 'refunded' ? 'claim' : 'refund';
      const reason = job.failures[purpose]?.halted;
      return reason ? { status: 'stopped', purpose, reason } : { status: 'waiting', for: 'retry' };
    }

    let chainView: ChainView;
    try {
      chainView = await readView(job);
    } catch (error) {
      const { attempt } = job;
      if (!(error instanceof RpcFailure) || !attempt || attempt.rejected) throw error;
      // The same bytes can land at most once, so an RPC that refuses reads does not hold them back.
      report({ code: 'unavailable', ticket, reason: error.reason });
      return send(job, attempt, false);
    }
    const { ticket: view, now } = chainView;
    const planned = planSettlement(job, chainView, limits);
    const { action } = planned;
    if (action.do === 'send') return send(job, action.attempt, false);

    let next = planned.job;
    let progress: SettlementProgress;
    const events = [...planned.events];
    if (action.do === 'build') {
      const { purpose, alternate } = action;
      try {
        const signed = await chain.build(purpose, job.admission, { fromSlot: view.slot, alternate });
        const late =
          purpose === 'settle' && (await chain.confirmedSlot()) >= Number(job.admission.deadlineSlot);
        if (signed && !late) {
          const attempt: Attempt = { ...signed, purpose, preflightPassed: false, rejected: null };
          const saved = await commit({ ...next, attempt });
          if (!saved) return { status: 'contended' };
          events.forEach(report);
          return await send(saved, attempt, true);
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
    events.forEach(report);
    return progress;
  }

  /** Move one ticket forward by at most one transaction. Call it again until it is settled or refunded. */
  async function advance(ticket: string): Promise<SettlementProgress> {
    try {
      return await step(ticket);
    } catch (error) {
      const reason = failureReason(error);
      report({ code: 'unavailable', ticket, reason });
      return { status: 'unavailable', reason };
    }
  }

  return {
    advance,

    /** Advance the queue head and every saved ticket. One ticket cannot stop another. */
    async advanceAll() {
      const head = await chain.queueHead().catch((error) => {
        report({ code: 'queue-unavailable', reason: failureReason(error) });
        return null;
      });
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
        const found = await Promise.all((await chain.unclaimedRefunds()).map(advance));
        return found.every(({ status }) => status !== 'unavailable');
      } catch (error) {
        report({ code: 'scan-unavailable', reason: failureReason(error) });
        return false;
      }
    },

    /** Clear the failure counts of a stopped ticket after an operator has fixed the cause. */
    async resume(ticket: string) {
      const job = await store.load(ticket);
      return !!job && (await commit({ ...job, failures: {}, retryAt: 0 })) !== null;
    },
  };
}
