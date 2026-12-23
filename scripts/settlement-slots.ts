/** Fixed before any value was measured, at 10:10 JST on 2026-12-23. The limits do not follow the results. */
export const rule = {
  decidedAt: '2026-12-23 10:10 JST',
  formula: 'adjusted = total - finality + 2',
  normalLimit: 48,
  lostSendsLimit: 72,
} as const;

/** The finality delay of the public clusters, in slots. */
const CLUSTER_FINALITY = 2;

export type Fault =
  | { kind: 'none' }
  | { kind: 'load' }
  /** The first `count` sends of each purchase reach nobody, and their replies are lost. */
  | { kind: 'drop'; count: number }
  /** The first requests after each purchase are answered with 429. */
  | { kind: 'limited'; count: number }
  | { kind: 'delay'; ms: number }
  /** The worker stops right after its first send and starts again from its saved state. */
  | { kind: 'restart' }
  /** No send gets through before the deadline. */
  | { kind: 'blocked' };

export type Condition = {
  purchases: number;
  /** Validator setting. One tick lasts 6.25 ms. */
  ticksPerSlot: 32 | 38;
  fault: Fault;
  /** The most adjusted slots that pass, or null when only the final states count. */
  limit: number | null;
  expected: 'settled' | 'refunded' | 'either';
};

const settled = (purchases: number, fault: Fault, limit: number): Condition => ({
  purchases,
  ticksPerSlot: 32,
  fault,
  limit,
  expected: 'settled',
});
const finished = (purchases: number, fault: Fault): Condition => ({
  purchases,
  ticksPerSlot: 32,
  fault,
  limit: null,
  expected: 'either',
});

export const conditions = {
  idle: settled(30, { kind: 'none' }, rule.normalLimit),
  /** Closer to the current length of a Devnet slot. For information only. */
  'idle-devnet': { ...finished(30, { kind: 'none' }), ticksPerSlot: 38 },
  load: settled(30, { kind: 'load' }, rule.normalLimit),
  'lost-1': settled(10, { kind: 'drop', count: 1 }, rule.lostSendsLimit),
  'lost-2': settled(10, { kind: 'drop', count: 2 }, rule.lostSendsLimit),
  'lost-3': finished(10, { kind: 'drop', count: 3 }),
  limited: finished(10, { kind: 'limited', count: 5 }),
  slow: finished(10, { kind: 'delay', ms: 500 }),
  restart: finished(10, { kind: 'restart' }),
  blocked: { ...finished(5, { kind: 'blocked' }), expected: 'refunded' },
} satisfies Record<string, Condition>;
export type ConditionName = keyof typeof conditions;

/** One purchase. Slots after `accepted` are the processed slot when the event was observed. */
export type Row = {
  ticket: string;
  accepted: number;
  /** The finalized slot reached the purchase. */
  finalized: number | null;
  /** The settler read the finalized purchase. */
  readable: number | null;
  /** The settlement was proved, built and signed. */
  built: number | null;
  firstSend: number | null;
  /** Slot that holds the settlement or the refund. */
  landed: number | null;
  outcome: 'settled' | 'refunded' | 'pending';
  /** The refunded principal reached the buyer. */
  claimed: boolean;
  sends: number;
  transactions: number;
};

export type Result = { condition: ConditionName; slotMs: number; rows: Row[] };

export function slotsOf({ accepted, finalized, landed }: Row) {
  const total = landed === null ? null : landed - accepted;
  const finality = finalized === null ? null : finalized - accepted;
  const adjusted = total === null || finality === null ? null : total - finality + CLUSTER_FINALITY;
  return { total, finality, adjusted };
}

/** Why a purchase fails its condition, or null. */
export function failureOf(row: Row, condition: Condition) {
  if (row.outcome === 'pending') return 'unresolved';
  if (row.outcome === 'refunded' && !row.claimed) return 'unclaimed';
  if (condition.expected !== 'either' && row.outcome !== condition.expected) return row.outcome;
  if (condition.limit === null) return null;
  const { adjusted } = slotsOf(row);
  if (adjusted === null) return 'unmeasured';
  return adjusted > condition.limit ? `over ${condition.limit}` : null;
}

const cell = (value: number | string | null) => String(value ?? '-');
const largest = (values: (number | null)[]) => {
  const known = values.filter((value) => value !== null);
  return known.length ? Math.max(...known) : null;
};

export function report(results: Result[]) {
  const summary: string[] = [];
  const details: string[] = [];
  let failed = 0;
  for (const { condition: name, slotMs, rows } of results) {
    const condition: Condition = conditions[name];
    const failures = rows.map((row) => failureOf(row, condition));
    // A run that stopped early must not pass on the purchases it did complete.
    const missing = condition.purchases - rows.length;
    const count = failures.filter(Boolean).length + missing;
    failed += count;
    const slots = rows.map(slotsOf);
    const settledSlots = slots.filter((_, i) => rows[i].outcome === 'settled');
    summary.push(
      `| ${[
        name,
        `${rows.length}/${condition.purchases}`,
        slotMs.toFixed(1),
        cell(largest(settledSlots.map(({ total }) => total))),
        cell(largest(slots.map(({ finality }) => finality))),
        cell(largest(settledSlots.map(({ adjusted }) => adjusted))),
        condition.limit ?? 'none',
        rows.filter(({ outcome }) => outcome === 'refunded').length,
        count,
      ].join(' | ')} |`,
    );
    details.push(
      `### ${name}`,
      '',
      '| # | Ticket | Total | Finality | Adjusted | Readable | Built | First send | Outcome | Sends | Transactions | Failure |',
      '| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | --- |',
      ...rows.map((row, i) => {
        const since = (slot: number | null) => (slot === null ? null : slot - row.accepted);
        const { total, finality, adjusted } = slots[i];
        const values = [i + 1, row.ticket, total, finality, adjusted];
        values.push(since(row.readable), since(row.built), since(row.firstSend));
        values.push(row.outcome, row.sends, row.transactions, failures[i] ?? '');
        return `| ${values.map(cell).join(' | ')} |`;
      }),
      '',
    );
  }
  return {
    passed: failed === 0 && results.length > 0,
    markdown: [
      '## Slots from purchase to settlement',
      '',
      `Rule fixed at ${rule.decidedAt}, before any measurement: \`${rule.formula}\`. The finality wait is measured for each purchase. Limits: ${rule.normalLimit} normally, ${rule.lostSendsLimit} after one or two lost sends.`,
      '',
      'A condition with the limit `none` has no slot standard. It passes when every purchase ends as a settlement, or as a refund whose principal was claimed. Its slot numbers are for information.',
      '',
      '| Condition | Purchases | ms per slot | Largest total | Largest finality | Largest adjusted | Limit | Refunded | Failures |',
      '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
      ...summary,
      '',
      ...details,
    ].join('\n'),
  };
}
