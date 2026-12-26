import type { OutcomeState } from '../scripts/ecvrf-check';
import type { ReserveInput } from './api';

/** Slots from the purchase to its settlement. The owner approved these limits for the 96-slot deadline. */
export const LATE_SLOTS = 73;
export const SLOW_SLOTS = 49;

/** Rent-exempt minimum of the fee payer. */
const MINIMUM_BALANCE = 329_600;
/** Two transactions each for settlement, refund and claim, at 5,000 lamports. */
export const PURCHASE_RESERVE = 30_000;
const TRANSACTIONS = 6;
const BASE_FEE = 5_000;
const LONGEST_QUOTE = 120;
/** An unused reservation counts until this many seconds after its quote expires. */
export const RESERVATION_GRACE = 30;

/** Seconds between two passes. A pass sends at most one transaction for each ticket. */
export const PASS_SECONDS = 3;
/** The shortest slot for which the reserves below hold. Devnet has about 250 ms. */
export const SHORTEST_SLOT_MS = 188;
/** New reservations in one minute, from all buyers together. */
export const RESERVATIONS_PER_MINUTE = 30;

/**
 * Passes during which the open quotes can still become purchases. The contract accepts one only after the
 * previous one was settled or refunded, so a settlement takes at least one pass. A refund takes 96 slots, or
 * six passes, and has at most six transactions. One transaction for each pass therefore covers both.
 */
const PASSES = (LONGEST_QUOTE + RESERVATION_GRACE) / PASS_SECONDS + 1;
/** The most that any number of reservations can cost. The last purchase can still need all its transactions. */
export const RESERVATIONS_FEE_LIMIT = ((PASSES + TRANSACTIONS) * PURCHASE_RESERVE) / TRANSACTIONS;
/** Below this balance each new value is logged. A pool with many reservations and a purchase stops there. */
export const BALANCE_WARNING = MINIMUM_BALANCE + RESERVATIONS_FEE_LIMIT + PURCHASE_RESERVE;

/**
 * Reads of the pool in one UTC day that unused reservations may cause at full speed. The first ones can
 * follow each other, and the others are spread over the day.
 */
const WATCH_READS = { first: 200, day: 2_880 };
export const watchOnSchedule = (reads: number, now: number) =>
  reads <= WATCH_READS.first + (WATCH_READS.day * (now % 86_400_000)) / 86_400_000;
/** Between two reads behind that schedule, while the feed says that nobody bought. */
export const WATCHED_GAP_MS = 30_000;
/** The same without a feed. A purchase that is found after this time still settles before `LATE_SLOTS`. */
export const UNWATCHED_GAP_MS = 15_000;

/** Compare a finalized draw with the conditions that stop new reservations. */
export function judgeOutcome(outcome: OutcomeState, acceptedSlot: number) {
  if (outcome.status === 'refunded') return { verdict: 'refunded' as const, slots: null };
  const slots = outcome.slot - acceptedSlot;
  const verdict = slots >= LATE_SLOTS ? ('late' as const) : slots >= SLOW_SLOTS ? ('slow' as const) : null;
  return { verdict, slots };
}

/** What may still be charged or requested for: other reservations, and accepted purchases without an end. */
export type Open = { reservations: number; unfinished: number };

/** The balance needed to accept one more purchase. */
export const requiredBalance = ({ reservations, unfinished }: Open) =>
  MINIMUM_BALANCE +
  Math.min(PURCHASE_RESERVE * (reservations + 1), RESERVATIONS_FEE_LIMIT) +
  PURCHASE_RESERVE * unfinished;

/**
 * RPC requests that carry one purchase from its reservation to a claimed refund and its record. The
 * worker's own requests are counted in refund.harness.ts, and the rest is left for retries.
 */
export const REQUESTS_PER_PURCHASE = 200;

/** RPC requests of one settled purchase, counted in settlement.harness.ts with a lost send and a start. */
export const REQUESTS_PER_SETTLEMENT = 50;
/** 2,750 for reservations, leaving 7,250 requests of the 10,000-request day before unfinished purchases. */
const RESERVATIONS_REQUEST_LIMIT = PASSES * REQUESTS_PER_SETTLEMENT + REQUESTS_PER_PURCHASE;
const UTC_DAY_MS = 86_400_000;
/** LUS-190's largest 24-hour model case without winner claims: pauses, 48 purchases, feed refused. */
const DAILY_PURCHASE_TRAFFIC = 9_847;
/** Only winner claims use this share. */
export const WINNER_REQUESTS_PER_DAY = 180;
/** One winner pass can read, build, send, or reconcile a saved claim within this many requests. */
export const WINNER_REQUESTS_PER_PASS = 8;
export const BASE_TRANSACTION_FEE = BASE_FEE;

export function winnerRequestsFit(
  used: number,
  winnerUsed: number,
  remaining: number,
  limit: number,
  unfinished: number,
  now: number,
) {
  const futureTraffic = Math.ceil(DAILY_PURCHASE_TRAFFIC * (1 - (now % UTC_DAY_MS) / UTC_DAY_MS));
  const heldForPurchases = RESERVATIONS_REQUEST_LIMIT + REQUESTS_PER_PURCHASE * unfinished;
  return (
    winnerUsed + remaining <= WINNER_REQUESTS_PER_DAY &&
    used + remaining + heldForPurchases + futureTraffic <= limit
  );
}

/**
 * Only returns of storage deposits use this share, and they use nothing else. It is on top of
 * RPC_DAILY_REQUESTS, and it is zero while CLOSE_TICKETS is off. Every other request keeps its limits.
 */
export const RETURN_REQUESTS_PER_DAY = 400;
/** One return from the look that finds it due to its confirmation. Each earlier look is one more, see docs/SETTLER.md. */
export const REQUESTS_PER_RETURN = 6;
/** The most of one pass. Making the proof of an old draw needs the largest part. */
export const RETURN_REQUESTS_PER_PASS = 20;

/** Whether a return may start. One whose transaction was sent needs a single read to end. */
export const returnRequestsFit = (used: number, inFlight: boolean) =>
  used + (inFlight ? 1 : REQUESTS_PER_RETURN) <= RETURN_REQUESTS_PER_DAY;

/** Whether one more purchase still fits into the day's requests. */
export const fitsRequests = (used: number, limit: number, { reservations, unfinished }: Open) =>
  used +
    Math.min(REQUESTS_PER_PURCHASE * (reservations + 1), RESERVATIONS_REQUEST_LIMIT) +
    REQUESTS_PER_PURCHASE * unfinished <=
  limit;

/**
 * Whether a purchase of slot `accepted` is still early enough, given a finalized slot that was read `ageMs`
 * ago. Slots only grow, so an old reading can prove `late`. Null means that only a new reading can tell.
 */
export function admissionAge(accepted: number, slot: { value: number; ageMs: number } | null) {
  if (!slot) return null;
  if (slot.value - accepted >= LATE_SLOTS) return 'late';
  const latest = slot.value + Math.ceil(slot.ageMs / SHORTEST_SLOT_MS);
  return latest - accepted < LATE_SLOTS ? 'early' : null;
}

/** Whether the reserve of one purchase still covers its transactions with a priority fee. */
export const coversPriorityFee = (maxLamports: number) =>
  PURCHASE_RESERVE >= TRANSACTIONS * (BASE_FEE + maxLamports);

export function validReservation(input: ReserveInput, pool: string, now: number) {
  return (
    input?.pool === pool &&
    typeof input.requestId === 'string' &&
    /^[0-9a-f]{32}$/.test(input.requestId) &&
    Number.isSafeInteger(input.expiresAt) &&
    input.expiresAt > now &&
    input.expiresAt <= now + LONGEST_QUOTE
  );
}
