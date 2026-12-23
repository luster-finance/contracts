import type { DrawOutcome } from '../scripts/ecvrf-check';
import type { ReserveInput } from './api';

/** Slots from the purchase to its settlement. The owner approved these limits for the 96-slot deadline. */
export const LATE_SLOTS = 73;
export const SLOW_SLOTS = 49;

/** Rent-exempt minimum of the fee payer. */
const MINIMUM_BALANCE = 329_600;
/** Two transactions each for settlement, refund and claim, at 5,000 lamports. */
const PURCHASE_RESERVE = 30_000;
const LONGEST_QUOTE = 120;

/** Compare a finalized draw with the conditions that stop new reservations. */
export function judgeOutcome(outcome: DrawOutcome, acceptedSlot: number) {
  if (outcome.status === 'refunded') return { verdict: 'refunded' as const, slots: null };
  const slots = outcome.slot - acceptedSlot;
  const verdict = slots >= LATE_SLOTS ? ('late' as const) : slots >= SLOW_SLOTS ? ('slow' as const) : null;
  return { verdict, slots };
}

/** The balance needed to accept one more purchase next to `open` reservations and unsettled tickets. */
export const requiredBalance = (open: number) => MINIMUM_BALANCE + PURCHASE_RESERVE * (open + 1);

export function validReservation(input: ReserveInput, pool: string, now: number) {
  return (
    input?.pool === pool &&
    typeof input.requestId === 'string' &&
    /^[\w-]{1,64}$/.test(input.requestId) &&
    Number.isSafeInteger(input.expiresAt) &&
    input.expiresAt > now &&
    input.expiresAt <= now + LONGEST_QUOTE
  );
}
