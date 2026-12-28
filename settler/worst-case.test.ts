// The fees that open reservations can still cause, with the real settler, watch and store on a model chain.
import { expect, test } from 'bun:test';
import type { EcvrfAdmission } from '../client/gacha.mjs';
import type { Purchase, Purpose } from '../scripts/ecvrf-settlement';
import { createEcvrfSettler, type SettlementChain } from '../scripts/ecvrf-settler';
import fixtures from '../tests/fixtures/ecvrf-contract.json';
import { createPoolService } from './service';
import { openSqliteHost } from './sqlite-host';
import { createPoolStore } from './store';

const fixed = fixtures.find(({ kind }) => kind === 'inventory')!;
const { pool, buyer } = fixed;
const FEE = 5_000;
const MINIMUM = 329_600;
/** An issued quote can be accepted for 120 seconds, and 30 more if the clocks differ. */
const ACCEPTED_FOR_MS = 150_000;
const start = 1_790_000_000_000;
// The values of pool.ts.
const limits = {
  maxSameFailures: 3,
  maxRebuildsAfterLanding: 1,
  retryDelayMs: 10_000,
  haltedCheckMs: 600_000,
  deferredClaimMs: 5_400_000,
  unsupportedCheckMs: 3_600_000,
};

/** How many transactions of each purpose land and fail before one succeeds. `lost` settlements never land. */
type Fate = { settle: number | 'lost'; refund: number; claim: number };
const settled: Fate = { settle: 0, refund: 0, claim: 0 };
const retried: Fate = { settle: 1, refund: 0, claim: 0 };
const refunded: Fate = { settle: 'lost', refund: 0, claim: 0 };
const costliest: Fate = { settle: 2, refund: 1, claim: 1 };
/** A failed refund waits ten seconds, so this one costs the most for its time. */
const fastest: Fate = { settle: 2, refund: 0, claim: 1 };

type Ticket = { accepted: number; fate: Fate; states: { slot: number; state: State; claimed: boolean }[] };
type State = 'pending' | 'settled' | 'refunded';

/** Every quote becomes a purchase as soon as the contract allows it. */
async function run(slotMs: number, fates: Fate[], balance: number) {
  let now = start;
  let alarm: number | null = null;
  let lowest = balance;
  let sent = 0;
  const tickets = new Map<string, Ticket>();
  const landing = new Map<string, { purpose: Purpose; ticket: string }>();
  const statuses = new Map<string, { slot: number; error: string | null }>();
  const slot = () => 1_000 + Math.floor((now - start) / slotMs);
  const finalized = () => slot() - 1;
  const at = (id: string, limit: number) =>
    tickets.get(id)!.states.findLast((state) => state.slot <= limit) ?? { state: 'pending', claimed: false };
  const purchaseOf = (ticket: string): Purchase => {
    const { accepted } = tickets.get(ticket)!;
    return { ticket, pool, buyer, acceptedSlot: accepted, deadlineSlot: accepted + 96 };
  };
  const head = (limit: number) =>
    [...tickets].find(([id, { accepted }]) => accepted <= limit && at(id, limit).state === 'pending')?.[0] ??
    null;

  /** One slot: land what was sent, and then accept the next purchase. */
  function tick() {
    now += slotMs;
    const current = slot();
    for (const [signature, { purpose, ticket }] of landing) {
      landing.delete(signature);
      const { fate, states, accepted } = tickets.get(ticket)!;
      if (purpose === 'settle' && fate.settle === 'lost') continue;
      const before = at(ticket, current);
      const allowed = {
        settle: before.state === 'pending' && current < accepted + 96,
        refund: before.state === 'pending' && current >= accepted + 96,
        claim: before.state === 'refunded' && !before.claimed,
      }[purpose];
      const failing = (fate[purpose] as number) > 0;
      if (failing) (fate[purpose] as number)--;
      balance -= FEE;
      lowest = Math.min(lowest, balance);
      const failed = failing || !allowed;
      statuses.set(signature, { slot: current, error: failed ? `${purpose}${fate[purpose]}` : null });
      if (failed) continue;
      const state = purpose === 'settle' ? 'settled' : 'refunded';
      states.push({ slot: current, state, claimed: purpose === 'claim' });
    }
    if (now - start <= ACCEPTED_FOR_MS && head(current) === null)
      tickets.set(`ticket-${tickets.size}`, {
        accepted: current,
        fate: { ...fates[tickets.size % fates.length] },
        states: [],
      });
  }

  const chain: SettlementChain = {
    readPurchase: async (ticket) => ({ state: at(ticket, finalized()).state, purchase: purchaseOf(ticket) }),
    readAdmission: async (ticket) => ({ admission: { ticket } as EcvrfAdmission, withheld: null }),
    readOutcome: async () => ({ outcome: { status: 'settled' } }),
    readTicket: async ({ ticket }) => {
      const { state, claimed } = at(ticket, finalized());
      return { slot: finalized(), state, claimed };
    },
    readStatuses: async (ids) =>
      new Map(ids.flatMap((id) => (statuses.has(id) ? [[id, statuses.get(id)!]] : []))),
    confirmedSlot: async () => slot(),
    finalizedBlockHeight: async () => finalized(),
    queueHead: async () => head(finalized()),
    unclaimedRefunds: async () => [],
    build: async (purpose, { ticket }) => {
      const signature = `${purpose} ${ticket} ${sent++}`;
      return { signature, transaction: signature, lastValidBlockHeight: slot() + 149, minContextSlot: 0 };
    },
    send: async ({ signature }) => {
      const [purpose, ticket] = signature.split(' ');
      if (!statuses.has(signature)) landing.set(signature, { purpose: purpose as Purpose, ticket });
      return { status: 'accepted' };
    },
  };
  const store = createPoolStore(openSqliteHost());
  const clock = { now: () => now };
  const settler = createEcvrfSettler({ store: store.settlement, chain, clock, limits, report() {} });
  const service = createPoolService({
    pool,
    store,
    clock,
    alarm: {
      next: async () => alarm,
      set: async (at) => void (alarm = at),
      clear: async () => void (alarm = null),
    },
    settler,
    checkAll: async () => {},
    chain: {
      rightCluster: async () => true,
      rightPool: async () => true,
      servesHistory: async () => true,
      readPurchase: chain.readPurchase,
      queueHead: chain.queueHead,
      finalizedSlot: async () => finalized(),
      async readOutcome(ticket) {
        const { states } = tickets.get(ticket)!;
        return { outcome: { status: 'settled', signature: '', slot: states[0].slot, slotHash: '' } };
      },
      feePayerBalance: async () => balance,
    },
    feed: {
      open() {},
      state: () => null,
      pending: () => ({ tickets: new Map(), accountUntil: 0 }),
      acknowledge() {},
      reconcileAccount: () => undefined,
      lostAt: () => 0,
      distrust() {},
    },
    sources: ['settle'],
    limited: () => false,
    writeState: async () => {},
    config: {
      fingerprint: 1,
      issues: [],
      resumeStop: '',
      manualStop: false,
      drill: null,
      dailyRequests: 1_000_000,
    },
    report() {},
    background: () => {},
  });

  const expiresAt = start / 1_000 + 120;
  for (let n = 0; n < 1_000; n++) store.reserve(n.toString(16).padStart(32, '0'), expiresAt);
  const last = await service.reserve({ pool, requestId: 'f'.repeat(32), expiresAt });
  if (last.state !== 'reserved') return { state: last.state, fees: 0, lowest, purchases: 0, open: 0 };
  const before = balance;
  while (now < start + 900_000) {
    tick();
    if (alarm !== null && alarm <= now) await service.wake();
  }
  const open = [...tickets.keys()].filter((id) => {
    const { state, claimed } = at(id, slot());
    return state === 'pending' || (state === 'refunded' && !claimed);
  }).length;
  return { state: last.state, fees: before - balance, lowest, purchases: tickets.size, open };
}

const plans: Record<string, Fate[]> = {
  'every purchase settles': [settled],
  'every settlement fails once': [retried],
  'every purchase is refunded': [refunded],
  'every purchase costs six transactions': [costliest],
  'every purchase costs five transactions without a wait': [fastest],
  'the last of 50 purchases costs six transactions': [...Array(49).fill(settled), costliest],
  'refunds and settlements alternate': [refunded, settled],
  'the costliest and the cheapest alternate': [costliest, settled],
  'a refund after two settlements': [settled, retried, costliest],
};

test('the reserve pays for every purchase that the open quotes allow', async () => {
  const enough = MINIMUM + 285_000;
  expect((await run(250, [settled], enough - 1)).state).toBe('stopped');
  const results = await Promise.all(
    // 188 ms is the shortest slot for which the reserve is calculated. Devnet has about 250.
    [188, 250, 400].flatMap((slotMs) =>
      Object.entries(plans).map(async ([name, fates]) => ({
        name,
        slotMs,
        ...(await run(slotMs, fates, enough)),
      })),
    ),
  );
  for (const result of results) {
    expect(result).toMatchObject({ state: 'reserved', open: 0 });
    expect(result.lowest).toBeGreaterThanOrEqual(MINIMUM);
  }
  // The reserve is not far above what the model can spend.
  expect(Math.max(...results.map(({ fees }) => fees))).toBeGreaterThan(270_000);
  if (process.env.SHOW_WORST_CASE) console.table(results);
});

test('with much shorter slots, refunds could cost more than the reserve', async () => {
  // Raise the reserve in guard.ts before the pool runs on such a cluster.
  expect((await run(100, [fastest], MINIMUM + 285_000)).lowest).toBeLessThan(MINIMUM);
});
