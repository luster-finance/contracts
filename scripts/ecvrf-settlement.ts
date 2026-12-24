import type { EcvrfAdmission } from '../client/gacha.mjs';

export type Purpose = 'settle' | 'refund' | 'claim';
export type ClaimState = 'pending' | 'done' | 'deferred_zero_balance';

/** A signed transaction with what a restarted worker needs to repeat or give up on it. */
export type SignedTransaction = {
  signature: string;
  /** Signed wire bytes in base64. */
  transaction: string;
  lastValidBlockHeight: number;
  minContextSlot: number;
  /** Index of the buyer in a claim's signed message. Used to attribute a rent failure. */
  buyerIndex?: number;
};

export type Attempt = SignedTransaction & {
  purpose: Purpose;
  preflightPassed: boolean;
  /** The RPC refused the transaction at `slot`. `maybeSent` marks an earlier send of unknown outcome. */
  rejected: { reason: string; slot: number; maybeSent: boolean; rentAccountIndex?: number } | null;
};

export type PastAttempt = {
  purpose: Purpose;
  signature: string;
  end: 'landed' | 'failed' | 'rejected' | 'expired' | 'superseded';
  reason: string | null;
};

type Failures = {
  reasons: Record<string, number>;
  /** Transactions that failed on chain, or for which a failure cannot be ruled out. */
  charged: number;
  halted: string | null;
};

/** What the ticket and its record account show. It is enough to refund and to claim. */
export type Purchase = {
  ticket: string;
  pool: string;
  buyer: string;
  acceptedSlot: number;
  deadlineSlot: number;
};

/** Everything saved for one ticket. It holds no key and no RPC URL. */
export type SettlementJob = {
  ticket: string;
  /** Increases by one on every save, so two workers cannot both replace the same state. */
  revision: number;
  purchase: Purchase;
  /** The verified purchase transaction. Only a settlement needs it, so a refund does not wait for it. */
  admission: EcvrfAdmission | null;
  /** Why this ticket must not be settled, or null. */
  withheld: string | null;
  /** The refund drill that keeps this ticket from being settled. */
  drill: number | null;
  attempt: Attempt | null;
  past: PastAttempt[];
  failures: Partial<Record<Purpose, Failures>>;
  /** The finalized slot behind the last decision. An older read comes from an RPC that fell behind. */
  finalizedSlot: number;
  /** Clock time before which a failed refund or claim is left alone. */
  retryAt: number;
  /** The finalized outcome of the draw. */
  outcome: 'settled' | 'refunded' | null;
  /** Delivered, or refunded with the principal claimed. */
  finished: boolean;
  /** Independent of delivery. Older jobs can have finished without recording a winner's claim. */
  claimState?: ClaimState;
  /** Times that the RPC had no history of a ticket that somebody closed before its outcome was saved. */
  unrestored?: number;
};

export type SettlementLimits = {
  /** Failures with one reason after which a purpose stops. */
  maxSameFailures: number;
  /** Transactions built after one that failed on chain, per purpose. Each failure costs its full fee. */
  maxRebuildsAfterLanding: number;
  /** Wait after the first failed refund or claim, or the second expired one. It doubles every time. */
  retryDelayMs: number;
  /** How often a stopped refund or claim is read again, and the longest wait after an expired one. */
  haltedCheckMs: number;
  /** How often a refund claim that the buyer's empty account refuses is tried again. */
  deferredClaimMs: number;
  /** How often an unsupported ticket is read and reported again. */
  unsupportedCheckMs: number;
};

export type TicketView = {
  slot: number;
  state: 'pending' | 'settled' | 'refunded';
  claimed: boolean;
  /** Present for a fixed SOL ticket read by the relayer. */
  treasury?: string;
};
/** Both accounts are gone. The program allows that only after the outcome and the payment. */
export type ClosedTicket = { slot: number; state: 'closed' };
export type SignatureView = { slot: number; error: string | null; rentAccountIndex?: number };

/**
 * One reading of the chain. The caller reads the block height first, then statuses, then the ticket. A
 * winner's claim reads the ticket first, and the rest only while it is unpaid.
 */
export type ChainView = {
  now: number;
  finalizedBlockHeight: number;
  statuses: ReadonlyMap<string, SignatureView>;
  /** Finalized. */
  ticket: TicketView;
  confirmedSlot: number;
};

export type SettlementEvent =
  | { code: 'failed' | 'halted'; ticket: string; purpose: Purpose; reason: string; signature?: string }
  | { code: 'expired'; ticket: string; purpose: Purpose; signature: string }
  | { code: 'refund-claim-deferred'; ticket: string; reason: 'InsufficientFundsForRent' }
  | { code: 'unsupported' | 'unavailable'; ticket: string; reason: string }
  | { code: 'refund-drill'; ticket: string; drill: number }
  | { code: 'withheld'; ticket: string; reason: string }
  /** The ticket is closed, and its outcome can no longer be read. It ends without one. */
  | { code: 'history-unavailable'; ticket: string }
  | { code: 'queue-unavailable' | 'scan-unavailable'; reason: string };

export type Action =
  | { do: 'done' }
  | { do: 'wait'; for: 'slot-hash' | 'finality' | 'deadline' | 'retry' }
  | { do: 'stop'; purpose: Purpose; reason: string }
  | { do: 'send'; attempt: Attempt }
  /** `alternate` counts the slot hashes that proved unusable, so the next proof reads another RPC. */
  | { do: 'build'; purpose: Purpose; alternate: number };

export type Plan = { job: SettlementJob; action: Action; events: SettlementEvent[] };

/** `close_ecvrf_ticket` succeeds only in a later slot than this many after the deadline. */
export const CLOSE_GRACE_SLOTS = 256;
/** `getSignatureStatuses` accepts 256 signatures. A refund can expire many times in a long outage. */
const PAST_ATTEMPTS = 100;
/** The longest wait after failed claims of one win, so that it leaves the day's requests to the others. */
const LONGEST_WIN_WAIT_MS = 6 * 3_600_000;
const unusableSlotHash = new Set([
  'WrongProof',
  'InvalidProof',
  'SlotHashMissing',
  'SlotHashExpired',
  'SlotHashMalformed',
]);

export function newJob(purchase: Purchase, drill: number | null = null): SettlementJob {
  return {
    ticket: purchase.ticket,
    revision: 1,
    purchase,
    admission: null,
    withheld: null,
    drill,
    attempt: null,
    past: [],
    failures: {},
    finalizedSlot: 0,
    retryAt: 0,
    outcome: null,
    finished: false,
  };
}

/** Count one failure and stop critical work when either limit is reached. */
export function countFailure(
  job: SettlementJob,
  {
    purpose,
    reason,
    charged,
    signature,
    buyerRent,
  }: { purpose: Purpose; reason: string; charged: boolean; signature?: string; buyerRent?: boolean },
  now: number,
  limits: SettlementLimits,
): { job: SettlementJob; events: SettlementEvent[] } {
  const { ticket } = job;
  if (
    purpose === 'claim' &&
    job.outcome === 'refunded' &&
    buyerRent &&
    reason === 'InsufficientFundsForRent'
  ) {
    return {
      job: { ...job, claimState: 'deferred_zero_balance', retryAt: now + limits.deferredClaimMs },
      events: [{ code: 'refund-claim-deferred', ticket, reason }],
    };
  }
  const before = job.failures[purpose] ?? { reasons: {}, charged: 0, halted: null };
  const reasons = { ...before.reasons, [reason]: (before.reasons[reason] ?? 0) + 1 };
  const total = Object.values(reasons).reduce((sum, n) => sum + n, 0);
  const paid = before.charged + Number(charged);
  const winClaim = purpose === 'claim' && job.outcome === 'settled';
  const halted =
    !winClaim && (reasons[reason] >= limits.maxSameFailures || paid > limits.maxRebuildsAfterLanding)
      ? reason
      : null;
  const delay = limits.retryDelayMs * 2 ** (total - 1);
  const events: SettlementEvent[] = [
    { code: 'failed', ticket, purpose, reason, ...(signature && { signature }) },
  ];
  if (halted) events.push({ code: 'halted', ticket, purpose, reason });
  return {
    job: {
      ...job,
      ...(job.claimState === 'deferred_zero_balance' && { claimState: undefined }),
      failures: { ...job.failures, [purpose]: { reasons, charged: paid, halted } },
      // A settlement has no time to wait before its deadline.
      retryAt: purpose === 'settle' ? 0 : now + (winClaim ? Math.min(delay, LONGEST_WIN_WAIT_MS) : delay),
    },
    events,
  };
}

/** End a ticket that somebody closed. `outcome` is null when the history no longer has it. */
export function endClosed(job: SettlementJob, outcome: SettlementJob['outcome']): SettlementJob {
  const ended = closeAttempt(job, 'superseded');
  return { ...ended, outcome, finished: true, claimState: 'done', retryAt: 0 };
}

function closeAttempt(
  job: SettlementJob,
  end: PastAttempt['end'],
  reason: string | null = null,
): SettlementJob {
  if (!job.attempt) return job;
  const { purpose, signature } = job.attempt;
  return {
    ...job,
    attempt: null,
    past: [...job.past, { purpose, signature, end, reason }].slice(-PAST_ATTEMPTS),
  };
}

/**
 * Decide the next step of one ticket. Reads no clock, network or storage. Without `canSettle` a pending
 * ticket waits for its refund.
 */
export function planSettlement(
  saved: SettlementJob,
  view: ChainView,
  limits: SettlementLimits,
  { canSettle = true, claim = false } = {},
): Plan {
  const { ticket, statuses, now } = view;
  const deadline = saved.purchase.deadlineSlot;
  const events: SettlementEvent[] = [];
  let job = saved;
  const plan = (action: Action): Plan => ({ job, action, events });

  // From a finalized block at the deadline on, the contract refuses every later settlement.
  const current: Purpose =
    ticket.state !== 'pending' ? 'claim' : ticket.slot >= deadline ? 'refund' : 'settle';
  const stale = ticket.slot < job.finalizedSlot;
  if (claim && (stale || ticket.state !== job.outcome)) return plan({ do: 'wait', for: 'finality' });
  const purpose = stale && job.attempt ? job.attempt.purpose : current;
  const finished = ticket.state !== 'pending' && (ticket.claimed || (ticket.state === 'settled' && !claim));
  if (job.attempt && (finished || job.attempt.purpose !== purpose))
    job = closeAttempt(job, statuses.get(job.attempt.signature)?.error === null ? 'landed' : 'superseded');
  if (ticket.state !== 'pending' && job.outcome !== ticket.state)
    job = { ...job, outcome: ticket.state, finalizedSlot: ticket.slot, retryAt: 0 };
  if (finished) {
    job = { ...job, finished: true, claimState: ticket.claimed ? 'done' : 'pending', retryAt: 0 };
    return plan({ do: 'done' });
  }

  const landed = [...job.past, ...(job.attempt ? [job.attempt] : [])].some(
    (attempt) => attempt.purpose === purpose && statuses.get(attempt.signature)?.error === null,
  );
  if (landed) return plan({ do: 'wait', for: 'finality' });

  const { attempt } = job;
  if (attempt) {
    const status = statuses.get(attempt.signature);
    const failure = status
      ? {
          end: 'failed' as const,
          reason: status.error!,
          slot: status.slot,
          charged: true,
          rentAccountIndex: status.rentAccountIndex,
        }
      : attempt.rejected && {
          end: 'rejected' as const,
          reason: attempt.rejected.reason,
          slot: attempt.rejected.slot,
          charged: attempt.rejected.maybeSent,
          rentAccountIndex: attempt.rejected.rentAccountIndex,
        };
    if (failure) {
      // The finalized ticket must already reflect the slot that the failure was observed in.
      if (ticket.slot < failure.slot) return plan({ do: 'wait', for: 'finality' });
      job = closeAttempt(job, failure.end, failure.reason);
      const buyerRent =
        attempt.buyerIndex !== undefined &&
        attempt.buyerIndex > 0 &&
        attempt.buyerIndex === failure.rentAccountIndex;
      const counted = countFailure(
        job,
        { purpose, signature: attempt.signature, ...failure, buyerRent },
        now,
        limits,
      );
      job = counted.job;
      events.push(...counted.events);
    } else if (view.finalizedBlockHeight > attempt.lastValidBlockHeight) {
      job = closeAttempt(job, 'expired');
      events.push({ code: 'expired', ticket: job.ticket, purpose, signature: attempt.signature });
      if (purpose === 'settle') {
        // It may have failed on chain without a readable status. Stopping early only leads to the refund.
        const counted = countFailure(job, { purpose, reason: 'Expired', charged: true }, now, limits);
        job = counted.job;
        events.push(...counted.events.filter(({ code }) => code === 'halted'));
      } else {
        // Never stop here, or lost sends alone would hold back the buyer's money. The contract allows a
        // refund or a claim until one of them succeeds. One that passed its preflight therefore fails on
        // chain only after another one succeeded, and the finalized ticket then ends the purpose. The
        // growing wait limits the fees even if the RPC reports a false preflight.
        const expired = job.past.filter((past) => past.purpose === purpose && past.end === 'expired').length;
        if (expired > 1) {
          const wait = Math.min(limits.retryDelayMs * 2 ** (expired - 2), limits.haltedCheckMs);
          job = { ...job, retryAt: now + wait };
        }
      }
    } else if (purpose === 'settle' && (view.confirmedSlot >= deadline || !canSettle)) {
      return plan({ do: 'wait', for: 'deadline' });
    } else {
      return plan({ do: 'send', attempt });
    }
  }

  if (stale) return plan({ do: 'wait', for: 'finality' });
  if (purpose === 'settle' && (!canSettle || job.drill !== null || job.withheld !== null))
    return plan({ do: 'wait', for: 'deadline' });
  if (purpose === 'settle' && view.confirmedSlot >= deadline) return plan({ do: 'wait', for: 'deadline' });
  const failures = job.failures[purpose];
  if (failures?.halted) {
    if (purpose !== 'settle') job = { ...job, retryAt: now + limits.haltedCheckMs };
    return plan({ do: 'stop', purpose, reason: failures.halted });
  }
  if (now < job.retryAt) return plan({ do: 'wait', for: 'retry' });
  // The accepted slot's own hash is readable only from a later block.
  if (purpose === 'settle' && ticket.slot <= job.purchase.acceptedSlot)
    return plan({ do: 'wait', for: 'slot-hash' });
  const alternate = Object.entries(failures?.reasons ?? {}).reduce(
    (sum, [reason, count]) => sum + (unusableSlotHash.has(reason) ? count : 0),
    0,
  );
  job = { ...job, finalizedSlot: ticket.slot };
  return plan({ do: 'build', purpose, alternate });
}
