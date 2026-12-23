export type Sample = { at: number; processed: number; finalized: number };

/** The average length of the slots between the first and the last sample of a period. */
export function averageSlotMs(samples: readonly Sample[], from = 0, to = Number.POSITIVE_INFINITY) {
  const within = samples.filter(({ at }) => at >= from && at <= to);
  const [first, last] = [within[0], within.at(-1)];
  return first && last ? (last.at - first.at) / (last.processed - first.processed) : Number.NaN;
}

/**
 * Start the load and wait before anything counts. The first purchase must come after this resolves. `from` is
 * the start of the counted period on the clock of the samples.
 */
export async function warmUp<Cores>({
  ms,
  startLoad,
  wait,
  now,
  samples,
  readCores,
}: {
  ms: number;
  startLoad: () => () => Promise<void>;
  wait: (ms: number) => Promise<unknown>;
  now: () => number;
  samples: readonly Sample[];
  readCores: () => Cores;
}) {
  const started = now();
  const stopLoad = startLoad();
  if (!ms) return { stopLoad, from: 0, coresBefore: readCores(), warmUp: undefined };
  await wait(ms);
  const from = now();
  return {
    stopLoad,
    from,
    coresBefore: readCores(),
    warmUp: { ms, slotMs: averageSlotMs(samples, started, from) },
  };
}
