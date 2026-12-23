/** Both rules were fixed before any value was measured, on 2026-12-23. They do not follow the results. */
export const rule = {
  decidedAt: '2026-12-23 10:10 JST',
  formula: 'adjusted = total - finality + 2',
  normalLimit: 48,
  lostSendsLimit: 72,
} as const;

/** A slower slot makes the three-second interval count fewer slots, so the result would look better. */
export const validity = {
  decidedAt: '2026-12-23 10:34 JST',
  averageSlotMs: 210,
  purchaseSlotMs: 240,
  /** A condition that was not valid may be measured again twice. */
  attempts: 3,
} as const;

/** Decided before any measurement, when only the way to run it was still open. */
export const running = { decidedAt: '2026-12-23 10:48 JST' } as const;

/** Added while the measurement of `measuredCommit` was running, so that measurement does not use it. */
export const later = { decidedAt: '2026-12-23 11:15 JST', measuredCommit: 'e25c183' } as const;

/** Added after the first results, as a stricter rule. */
export const pending = { decidedAt: '2026-12-23 11:18 JST' } as const;

/** Decided after the first results. The validator does not make up for a late tick, so every slot runs long. */
export const slotLength = {
  decidedAt: '2026-12-23 11:17 JST',
  firstTicksPerSlot: 32,
  ticksPerSlot: 30,
} as const;

/** The finality delay of the public clusters, in slots. */
const CLUSTER_FINALITY = 2;
const NOMINAL_SLOT_MS = 200;
/** A count that differs this much from the elapsed time gets a reason. */
const NOTABLE_DIFFERENCE = 0.1;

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
  ticksPerSlot: 30 | 32 | 38;
  fault: Fault;
  /** The most adjusted slots that pass, or null when only the final states count. */
  limit: number | null;
  /** Null for a condition that is only informative and neither passes nor fails. */
  expected: 'settled' | 'refunded' | 'either' | null;
};

const settled = (purchases: number, fault: Fault, limit: number): Condition => ({
  purchases,
  ticksPerSlot: slotLength.ticksPerSlot,
  fault,
  limit,
  expected: 'settled',
});
const finished = (purchases: number, fault: Fault): Condition => ({
  purchases,
  ticksPerSlot: slotLength.ticksPerSlot,
  fault,
  limit: null,
  expected: 'either',
});

export const conditions = {
  idle: settled(30, { kind: 'none' }, rule.normalLimit),
  /** Closer to the current length of a Devnet slot. */
  'idle-devnet': { ...finished(30, { kind: 'none' }), ticksPerSlot: 38, expected: null },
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
  /** The last sample before that, so the wait is overstated by less than the difference. */
  notYetFinalized: number | null;
  /** The settler read the finalized purchase. */
  readable: number | null;
  /** The settlement was proved, built and signed. */
  built: number | null;
  firstSend: number | null;
  /** Slot that holds the settlement or the refund. */
  landed: number | null;
  /** Wall-clock time from the accepted slot to the landed one. */
  elapsedMs: number | null;
  outcome: 'settled' | 'refunded' | 'pending';
  /** The refunded principal reached the buyer. */
  claimed: boolean;
  sends: number;
  transactions: number;
};

/** One run of one condition. `attempt` is the attempt of the workflow run. */
export type Result = {
  condition: ConditionName;
  attempt: number;
  /** The validator setting of this attempt. */
  ticksPerSlot: number;
  /** Null when the attempt stopped before it measured anything. */
  slotMs: number | null;
  rows: Row[];
  /** False until every purchase was tried. An attempt that crashed or was cancelled keeps it. */
  finished: boolean;
  /** Why the script stopped although no purchase was open, such as a purchase that could not be sent. */
  stopped?: string;
  /** The purchase at which the script stopped was accepted, although it has no row. */
  acceptedUnsaved?: boolean;
  /** The commit whose rules judge an attempt that was measured before the later rules existed. */
  judgedBy?: typeof later.measuredCommit;
};

export function slotsOf({ accepted, finalized, landed, elapsedMs }: Row) {
  const total = landed === null ? null : landed - accepted;
  const finality = finalized === null ? null : finalized - accepted;
  const adjusted = total === null || finality === null ? null : total - finality + CLUSTER_FINALITY;
  const slotMs = total && elapsedMs !== null ? elapsedMs / total : null;
  /** The elapsed time in slots of 0.2 seconds. For reference only. */
  const nominal = elapsedMs === null ? null : Math.round(elapsedMs / NOMINAL_SLOT_MS);
  return { total, finality, adjusted, slotMs, nominal };
}

/** Why a purchase fails its condition, or null. */
export function failureOf(row: Row, condition: Condition) {
  if (condition.expected === null) return null;
  if (row.outcome === 'pending') return 'unresolved';
  if (row.outcome === 'refunded' && !row.claimed) return 'unclaimed';
  if (condition.expected !== 'either' && row.outcome !== condition.expected) return row.outcome;
  if (condition.limit === null) return null;
  const { adjusted } = slotsOf(row);
  if (adjusted === null) return 'unmeasured';
  return adjusted > condition.limit ? `over ${condition.limit}` : null;
}

export type Verdict = 'passed' | 'failed' | 'not valid' | 'informative';

export function judge({
  condition: name,
  slotMs,
  rows,
  finished,
  judgedBy,
  acceptedUnsaved,
}: Result): Verdict {
  const condition: Condition = conditions[name];
  if (condition.expected === null) return 'informative';
  if (acceptedUnsaved) return 'failed';
  // A purchase is saved once its slot is known. The settler runs in the same process, so a crash can be its
  // own fault, and no length of the slots excuses it.
  if (!finished && !judgedBy) return rows.length ? 'failed' : 'not valid';
  // A purchase that never ends is no question of slots either.
  if (rows.some(({ outcome }) => outcome === 'pending')) return 'failed';
  // Long slots make the counts smaller, so a value above the limit is real in spite of them.
  const { limit } = condition;
  if (limit !== null && rows.some((row) => (slotsOf(row).adjusted ?? 0) > limit)) return 'failed';
  const lengths = rows.map((row) => slotsOf(row).slotMs).filter((ms) => ms !== null);
  if (
    slotMs === null ||
    !(slotMs <= validity.averageSlotMs) ||
    lengths.some((ms) => ms > validity.purchaseSlotMs)
  )
    return 'not valid';
  // A run that ended early must not pass on the purchases it did complete.
  const complete = rows.length === condition.purchases;
  return complete && rows.every((row) => failureOf(row, condition) === null) ? 'passed' : 'failed';
}

/**
 * The first valid attempt decides, so a failed condition cannot be repeated until it passes. Attempts are
 * numbered by the workflow run, so one that left no result counts too.
 */
export function decide(results: Result[]) {
  const ordered = results.toSorted((a, b) => a.attempt - b.attempt);
  return (
    ordered.find((result) => result.attempt <= validity.attempts && judge(result) !== 'not valid') ?? null
  );
}

const cell = (value: number | string | null) => String(value ?? '-');
const ms = (value: number | null) => value?.toFixed(1) ?? null;
const largest = (values: (number | null)[]) => {
  const known = values.filter((value) => value !== null);
  return known.length ? Math.max(...known) : null;
};
const line = (values: (number | string | null)[]) => `| ${values.map(cell).join(' | ')} |`;

/** Explain a count that the elapsed time does not support. */
function difference({ total, nominal, slotMs }: ReturnType<typeof slotsOf>) {
  if (!total || nominal === null || slotMs === null) return '';
  if (Math.abs(nominal - total) <= total * NOTABLE_DIFFERENCE) return '';
  return `slots took ${slotMs.toFixed(0)} ms instead of ${NOMINAL_SLOT_MS}`;
}

function rowLine(row: Row, index: number, condition: Condition) {
  const since = (slot: number | null) => (slot === null ? null : slot - row.accepted);
  const slots = slotsOf(row);
  const wait = slots.finality === null ? null : `${since(row.notYetFinalized) ?? '?'}–${slots.finality}`;
  return line([
    index + 1,
    row.ticket,
    slots.total,
    slots.finality,
    slots.adjusted,
    wait,
    ms(slots.slotMs),
    slots.nominal,
    since(row.readable),
    since(row.built),
    since(row.firstSend),
    row.outcome,
    row.sends,
    row.transactions,
    [failureOf(row, condition), difference(slots)].filter(Boolean).join('. '),
  ]);
}

/** Conditions to measure again. Throws once one has failed, because a repetition must not hide that. */
export function remaining(results: Result[]) {
  const names = Object.keys(conditions) as ConditionName[];
  const states = names.map((name) => {
    const deciding = decide(results.filter(({ condition }) => condition === name));
    return { name, verdict: deciding && judge(deciding) };
  });
  const failed = states.filter(({ verdict }) => verdict === 'failed').map(({ name }) => name);
  if (failed.length) throw new Error(`Failed conditions: ${failed.join(', ')}`);
  return states.filter(({ verdict }) => verdict === null).map(({ name }) => name);
}

export function report(results: Result[], expected: readonly ConditionName[] = []) {
  const names = (Object.keys(conditions) as ConditionName[]).filter((name) =>
    results.some(({ condition }) => condition === name),
  );
  const summary: string[] = [];
  const details: string[] = [];
  const missing = expected.filter((name) => !names.includes(name));
  let passed = names.length > 0 && !missing.length;
  for (const name of names) {
    const condition: Condition = conditions[name];
    const attempts = results
      .filter((result) => result.condition === name)
      .toSorted((a, b) => a.attempt - b.attempt);
    const deciding = decide(attempts);
    const verdict = deciding ? judge(deciding) : 'not valid';
    if (verdict !== 'passed' && verdict !== 'informative') passed = false;
    for (const result of attempts) {
      const { attempt, ticksPerSlot, slotMs, rows } = result;
      const slots = rows.map(slotsOf);
      const landed = slots.filter((_, i) => rows[i].outcome === 'settled');
      summary.push(
        line([
          name,
          attempt,
          ticksPerSlot,
          `${rows.length}/${condition.purchases}`,
          ms(slotMs),
          ms(largest(slots.map((slot) => slot.slotMs))),
          largest(landed.map(({ total }) => total)),
          largest(slots.map(({ finality }) => finality)),
          largest(landed.map(({ adjusted }) => adjusted)),
          condition.limit ?? 'none',
          rows.filter(({ outcome }) => outcome === 'refunded').length,
          rows.filter((row) => failureOf(row, condition)).length + condition.purchases - rows.length,
          [
            judge(result),
            result.finished ? '' : `stopped early${result.stopped ? `: ${result.stopped}` : ''}`,
            result === deciding || !deciding ? '' : 'does not count',
          ]
            .filter(Boolean)
            .join(', '),
        ]),
      );
      details.push(
        `### ${name}, attempt ${attempt}, ${ticksPerSlot} ticks per slot`,
        '',
        line([
          '#',
          'Ticket',
          'Total',
          'Finality',
          'Adjusted',
          'Finality window',
          'ms per slot',
          'Slots of 0.2 s',
          'Readable',
          'Built',
          'First send',
          'Outcome',
          'Sends',
          'Transactions',
          'Notes',
        ]),
        line(Array.from({ length: 15 }, () => '---')),
        ...rows.map((row, i) => rowLine(row, i, condition)),
        '',
      );
    }
  }
  return {
    passed,
    markdown: [
      '## Slots from purchase to settlement',
      '',
      `**Overall result: ${passed ? 'passed' : 'failed'}.** Conditions without a result: ${missing.join(', ') || 'none'}.`,
      '',
      `Rule fixed at ${rule.decidedAt}, before any measurement: \`${rule.formula}\`. The finality wait is measured for each purchase. Limits: ${rule.normalLimit} normally, ${rule.lostSendsLimit} after one or two lost sends.`,
      '',
      `Validity fixed at ${validity.decidedAt}, before any measurement: a condition counts only if its slots last ${validity.averageSlotMs / 1_000} seconds or less on average, and no purchase saw slots longer than ${validity.purchaseSlotMs / 1_000} seconds. A condition that is not valid is measured again at most twice. The first valid attempt decides, and every attempt stays listed.`,
      '',
      `Decided at ${running.decidedAt}, before any measurement: only the first workflow run counts, a repeated attempt belongs to the same run, and an attempt without a result counts as one of the three.`,
      '',
      `Added at ${later.decidedAt}, while the measurement of ${later.measuredCommit} was running, and not used for it: an attempt that stops after the slot of a purchase was saved has failed, whether it broke or was cancelled. One that stops before that is not valid, also if its first purchase was already sent.`,
      '',
      `Added at ${pending.decidedAt}, during the measurement: a purchase that never ends fails its condition, however long the slots were. For the measurement of ${later.measuredCommit} this is checked by hand.`,
      '',
      `Decided at ${slotLength.decidedAt}, during the measurement and after its first results: the first attempts used ${slotLength.firstTicksPerSlot} ticks per slot. Their slots lasted about 7 percent longer than the intended 0.2 seconds, so the same setting would have been invalid again. Repeated attempts use ${slotLength.ticksPerSlot}. The rule, the limits and the validity stay unchanged. In a condition with a limit, one purchase above it now fails the condition even if its slots were too long, because long slots only make the counts smaller. This also applies to the first attempts. Nothing is repeated once a condition has failed.`,
      '',
      'A condition with the limit `none` has no slot standard. It passes when every purchase ends as a settlement, or as a refund whose principal was claimed. `idle-devnet` is informative and neither passes nor fails.',
      '',
      'The run covers the settler without the public record, the stop conditions and the Cloudflare alarm. With one RPC, or after a 429, the deployed worker sends more requests and can be slower. `Finality` is the slot at which the finality was noticed. `Finality window` starts at the sample before it.',
      '',
      line([
        'Condition',
        'Attempt',
        'Ticks per slot',
        'Purchases',
        'Average ms per slot',
        'Longest ms per slot',
        'Largest total',
        'Largest finality',
        'Largest adjusted',
        'Limit',
        'Refunded',
        'Failures',
        'Result',
      ]),
      line(Array.from({ length: 13 }, () => '---')),
      ...summary,
      '',
      ...details,
    ].join('\n'),
  };
}
