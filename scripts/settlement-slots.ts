import { createHash } from 'node:crypto';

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

/** Added after the first results, as two more stricter rules. No attempt of the first run is affected. */
export const unproven = { decidedAt: '2026-12-23 11:24 JST' } as const;

/** Decided after the first results. The validator does not make up for a late tick, so every slot runs long. */
export const slotLength = {
  decidedAt: '2026-12-23 11:17 JST',
  firstTicksPerSlot: 32,
  ticksPerSlot: 30,
} as const;

/** Decided after the first results. The spinning processes had slowed down the validator itself. */
export const separateCores = { decidedAt: '2026-12-23 11:27 JST', leastUsage: 0.8 } as const;

/** Decided after the second results, for `load` alone. Its slots were still too long. */
export const thirdAttempt = {
  runAllowedAt: '2026-12-23 12:18 JST',
  decidedAt: '2026-12-23 12:22 JST',
  ticksPerSlot: 21,
} as const;

/** Decided after the third results, for `load` alone. Nothing about the earlier verdicts changes. */
export const fourthAttempt = {
  decidedAt: '2026-12-23 12:49 JST',
  attempt: 4,
  warmUpMs: 60_000,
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
  ticksPerSlot: 21 | 30 | 32 | 38;
  fault: Fault;
  /** How long the load runs before the first purchase. Nothing in this time counts. */
  warmUpMs: number;
  /** The last attempt that counts. */
  attempts: number;
  /** The most adjusted slots that pass, or null when only the final states count. */
  limit: number | null;
  /** Null for a condition that is only informative and neither passes nor fails. */
  expected: 'settled' | 'refunded' | 'either' | null;
};

const settled = (purchases: number, fault: Fault, limit: number): Condition => ({
  purchases,
  ticksPerSlot: slotLength.ticksPerSlot,
  fault,
  warmUpMs: 0,
  attempts: validity.attempts,
  limit,
  expected: 'settled',
});
const finished = (purchases: number, fault: Fault): Condition => ({
  purchases,
  ticksPerSlot: slotLength.ticksPerSlot,
  fault,
  warmUpMs: 0,
  attempts: validity.attempts,
  limit: null,
  expected: 'either',
});

export const conditions = {
  idle: settled(30, { kind: 'none' }, rule.normalLimit),
  /** Closer to the current length of a Devnet slot. */
  'idle-devnet': { ...finished(30, { kind: 'none' }), ticksPerSlot: 38, expected: null },
  load: {
    ...settled(30, { kind: 'load' }, rule.normalLimit),
    ticksPerSlot: thirdAttempt.ticksPerSlot,
    warmUpMs: fourthAttempt.warmUpMs,
    attempts: fourthAttempt.attempt,
  },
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
  /** Average after a warm-up. Null when the attempt stopped before it measured anything. */
  slotMs: number | null;
  rows: Row[];
  /** False until every purchase was tried. An attempt that crashed or was cancelled keeps it. */
  finished: boolean;
  /** For reference only: the time before the first purchase and the average length of its slots. */
  warmUp?: { ms: number; slotMs: number | null };
  /** Which cores were used, and how busy each one was during the purchases. */
  cores?: {
    total: number;
    validator: number[] | null;
    settler: number[] | null;
    /** Processes that only use up a core. */
    spinning: number;
    usage: number[] | null;
  };
  /** Why the script stopped although no purchase was open, such as a purchase that could not be sent. */
  stopped?: string;
  /** What is known about the purchase without a row at which the script stopped. */
  unsavedPurchase?: 'not accepted' | 'unknown';
  /** The commit whose rules judge an attempt that was measured before the later rules existed. */
  judgedBy?: typeof later.measuredCommit;
};

/** Describes result files that are kept exactly as a workflow run uploaded them. */
export type Archive = {
  run: string;
  commit: string;
  /** Both only for the first run, whose files do not contain its setting. */
  ticksPerSlot?: number;
  judgedBy?: typeof later.measuredCommit;
  files: {
    name: string;
    artifact: number;
    sha256: string;
    /** Where the condition used a setting of its own. */
    ticksPerSlot?: number;
    stopped?: string;
    /** From the log. A failed preflight shows that the purchase was never sent. */
    unsavedPurchase?: 'not accepted' | 'unknown';
  }[];
};

/** Add what the files of the first run do not contain. Throws if a file was changed or added. */
export function fromArchive(archive: Archive, files: { name: string; content: string }[]): Result[] {
  const known = new Map(archive.files.map((file) => [file.name, file]));
  if (files.length !== known.size) throw new Error('The archive and its files differ');
  return files.map(({ name, content }) => {
    const entry = known.get(name);
    if (entry?.sha256 !== createHash('sha256').update(content).digest('hex'))
      throw new Error(`${name} differs from the archive`);
    const result = JSON.parse(content) as Result;
    if (!archive.judgedBy) return result;
    return {
      ...result,
      ticksPerSlot: entry.ticksPerSlot ?? archive.ticksPerSlot ?? result.ticksPerSlot,
      judgedBy: archive.judgedBy,
      finished: result.rows.length === conditions[result.condition].purchases,
      ...(entry.stopped !== undefined && { stopped: entry.stopped }),
      ...(entry.unsavedPurchase && { unsavedPurchase: entry.unsavedPurchase }),
    };
  });
}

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

/** The average busy share of some cores, or null when it was not recorded. */
function usageOf(cores: Result['cores'], of: 'validator' | 'settler') {
  const [list, usage] = [cores?.[of], cores?.usage];
  return list?.length && usage ? list.reduce((sum, core) => sum + usage[core], 0) / list.length : null;
}

export function judge({
  condition: name,
  slotMs,
  rows,
  finished,
  judgedBy,
  cores,
  unsavedPurchase,
}: Result): Verdict {
  const condition: Condition = conditions[name];
  if (condition.expected === null) return 'informative';
  if (unsavedPurchase === 'unknown') return 'failed';
  // A purchase is saved once its slot is known. The settler runs in the same process, so a crash can be its
  // own fault, and no length of the slots excuses it.
  if (!finished && !judgedBy) return rows.length ? 'failed' : 'not valid';
  // A purchase that never settles, or a refund that never reaches the buyer, is no question of slots.
  const open = ({ outcome, claimed }: Row) => outcome === 'pending' || (outcome === 'refunded' && !claimed);
  if (rows.some(open)) return 'failed';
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
  // Without enough load on the settler's cores, the condition measured something else.
  if (condition.fault.kind === 'load' && !((usageOf(cores, 'settler') ?? 0) >= separateCores.leastUsage))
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
    ordered.find(
      (result) => result.attempt <= conditions[result.condition].attempts && judge(result) !== 'not valid',
    ) ?? null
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

function coreLines(cores: Result['cores']) {
  if (!cores) return ['Cores: not recorded, and shared by every process.', ''];
  const part = (of: 'validator' | 'settler') => {
    const usage = usageOf(cores, of);
    const share = usage === null ? 'not recorded' : `${(usage * 100).toFixed(0)}% busy`;
    return cores[of] ? `${of} on ${cores[of].join(', ')} (${share})` : `${of} on any core`;
  };
  const each = cores.usage?.map((usage, core) => `${core}: ${(usage * 100).toFixed(0)}%`).join(', ');
  return [
    `Cores: ${cores.total}, ${part('validator')}, ${part('settler')}, spinning processes: ${cores.spinning}. Busy share of each core: ${each ?? 'not recorded'}.`,
    '',
  ];
}

function warmUpLines(warmUp: Result['warmUp']) {
  if (!warmUp) return [];
  const average = warmUp.slotMs === null ? 'not recorded' : `${warmUp.slotMs.toFixed(1)} ms`;
  return [
    `Warm-up before the first purchase: ${warmUp.ms / 1_000} seconds. Its slots lasted ${average} on average. This value is for reference and is not part of the average that decides.`,
    '',
  ];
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

/** A lost result of the first run could hide a failure, so every condition needs exactly one. */
function requireFirstAttempts(results: Result[]) {
  const wrong = (Object.keys(conditions) as ConditionName[]).filter(
    (name) => results.filter(({ condition, attempt }) => condition === name && attempt === 1).length !== 1,
  );
  if (wrong.length) throw new Error(`Not exactly one first attempt: ${wrong.join(', ')}`);
}

/**
 * Conditions to measure again, without those that used all their attempts. Throws once one has failed, because
 * a repetition must not hide that.
 */
export function remaining(results: Result[]) {
  requireFirstAttempts(results);
  const names = Object.keys(conditions) as ConditionName[];
  const states = names.map((name) => {
    const own = results.filter(({ condition }) => condition === name);
    const deciding = decide(own);
    const open = own.every(({ attempt }) => attempt < conditions[name].attempts);
    return { name, open, verdict: deciding && judge(deciding) };
  });
  const failed = states.filter(({ verdict }) => verdict === 'failed').map(({ name }) => name);
  if (failed.length) throw new Error(`Failed conditions: ${failed.join(', ')}`);
  return states.filter(({ verdict, open }) => verdict === null && open).map(({ name }) => name);
}

/** `complete` reports the whole measurement instead of one attempt of one condition. */
export function report(results: Result[], complete = false) {
  if (complete) requireFirstAttempts(results);
  const names = (Object.keys(conditions) as ConditionName[]).filter((name) =>
    results.some(({ condition }) => condition === name),
  );
  const summary: string[] = [];
  const details: string[] = [];
  const undecided = names.filter(
    (name) =>
      conditions[name].expected !== null && !decide(results.filter(({ condition }) => condition === name)),
  );
  let passed = names.length > 0;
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
        ...coreLines(result.cores),
        ...warmUpLines(result.warmUp),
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
      `**Overall result: ${passed ? 'passed' : 'failed'}.** Conditions without a valid attempt: ${undecided.join(', ') || 'none'}.`,
      '',
      `Rule fixed at ${rule.decidedAt}, before any measurement: \`${rule.formula}\`. The finality wait is measured for each purchase. Limits: ${rule.normalLimit} normally, ${rule.lostSendsLimit} after one or two lost sends.`,
      '',
      `Validity fixed at ${validity.decidedAt}, before any measurement: a condition counts only if its slots last ${validity.averageSlotMs / 1_000} seconds or less on average, and no purchase saw slots longer than ${validity.purchaseSlotMs / 1_000} seconds. A condition that is not valid is measured again at most twice. The first valid attempt decides, and every attempt stays listed.`,
      '',
      `Decided at ${running.decidedAt}, before any measurement: only the first workflow run counts, a repeated attempt belongs to the same run, and an attempt without a result counts as one of the three. The first two of these rules changed at ${slotLength.decidedAt}.`,
      '',
      `Added at ${later.decidedAt}, while the measurement of ${later.measuredCommit} was running, and not used for it: an attempt that stops after the slot of a purchase was saved has failed, whether it broke or was cancelled. One that stops before that is not valid, also if its first purchase was already sent. The last part changed at ${unproven.decidedAt}.`,
      '',
      `Added at ${pending.decidedAt}, during the measurement: a purchase that never ends fails its condition, however long the slots were. This also applies to the first run. A purchase without a row cannot be found in a result, so the logs of the attempts that stopped were read for it.`,
      '',
      `Added at ${unproven.decidedAt}, during the measurement and after its first results: a refund that never reaches the buyer fails its condition, however long the slots were. So does a purchase whose outcome is unknown, also when no slot was saved for it. Neither rule changes a result of the first run. It had no such refund, and the purchases at which it stopped were never accepted.`,
      '',
      `Decided at ${slotLength.decidedAt}, during the measurement and after its first results, when only \`slow\` had ended: the first attempts used ${slotLength.firstTicksPerSlot} ticks per slot. Their slots lasted about 7 percent longer than the intended 0.2 seconds, so the same setting would have been invalid again. The second attempts use ${slotLength.ticksPerSlot}. \`idle-devnet\` keeps ${conditions['idle-devnet'].ticksPerSlot}. The rule, the limits and the validity stay unchanged. In a condition with a limit, one purchase above it now fails the condition even if its slots were too long, because long slots only make the counts smaller. This also applies to the first attempts.`,
      '',
      `Changed at ${slotLength.decidedAt} as well, after the first results: two rules of ${running.decidedAt}, that only the first run counts and that repetitions stay in it. The setting cannot change inside a run, so one new run is allowed, and the label is added again once for it. Its attempts are numbered from 2, with three in total. It does not start if a condition has failed. If one fails in the new run, the operator repeats nothing.`,
      '',
      `Changed at ${separateCores.decidedAt}, after the first results: in the first attempt of \`load\`, the spinning processes shared all cores with the validator, and its slots lasted about 369 ms. The validator now has its own cores. The settler, the transfers and the same number of spinning processes share the others. The attempt counts only if those cores were at least ${separateCores.leastUsage * 100}% busy on average. The other conditions are not bound to cores.`,
      '',
      `Decided at ${thirdAttempt.decidedAt}, after the second results: the third and last attempt of \`load\` uses ${thirdAttempt.ticksPerSlot} ticks per slot. The first used ${slotLength.firstTicksPerSlot} and the second ${slotLength.ticksPerSlot}. In the second, the validator used 80% of its two cores, and a slot lasted about 243 ms.`,
      '',
      `How ${thirdAttempt.ticksPerSlot} was chosen: 25 was proposed at 12:17 JST and 24 decided at ${thirdAttempt.runAllowedAt}. Neither was measured. Without load, slots of 30, 32 and 38 ticks lasted 202.0, 215.1 and 252.6 ms. A straight line through these values gives about 6.31 ms per tick and 13 ms more per slot. If the delay under load is the same for every slot, 24 ticks last about 206 ms and ${thirdAttempt.ticksPerSlot} about 187 ms. If it grows with the ticks, they last about 195 and 170 ms. With ${thirdAttempt.ticksPerSlot}, both stay below ${validity.averageSlotMs} ms. Shorter slots make the counts larger, so this does not make the limit easier to meet. The cores, the load, the rule, the limits, the validity and the ${separateCores.leastUsage * 100}% stay unchanged. Three cores for the validator and one for the settler were considered and rejected, because fewer transfers would be sent and late readings of the slots could make the adjusted values too small.`,
      '',
      `Changed at ${thirdAttempt.runAllowedAt}: the rule of ${slotLength.decidedAt} that allows only one new run. The setting cannot change inside a run, so the third attempt of \`load\` gets a run of its own, and the label is added again once more. Conditions with a valid attempt are not measured again. If this attempt is not valid or fails, no fourth one follows. The last part changed at ${fourthAttempt.decidedAt}.`,
      '',
      `Changed at ${fourthAttempt.decidedAt}, after the third results: \`load\` gets a fourth attempt, although only three were allowed. In the third, the first purchase saw slots of 241.1 ms, with ${validity.purchaseSlotMs} allowed, and the other 29 at most 188.2 ms. The load had just started then. That this slowed the slots down is a guess, because the validator's log of that time was not kept. The load now runs for ${fourthAttempt.warmUpMs / 1_000} seconds before the first purchase. No purchase is made in this time, so none is left out. The average length of a slot and the use of the cores count from its end to the end of the last purchase. The ${conditions.load.purchases} purchases, the ${thirdAttempt.ticksPerSlot} ticks, the cores, the load, the rule, the limits, the validity and the ${separateCores.leastUsage * 100}% stay unchanged, and so do the results of the first three attempts. The fourth is measured once, in a run of its own, and is the last one whatever it shows.`,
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
