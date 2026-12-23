import { readFileSync } from 'node:fs';

/** Busy and total time of every core since boot, in ticks. */
export type CoreTimes = { busy: number; total: number }[];

export function parseCoreTimes(stat: string): CoreTimes {
  return stat
    .split('\n')
    .filter((line) => /^cpu\d/.test(line))
    .map((line) => {
      // user nice system idle iowait irq softirq steal. Guest time is already part of user time.
      const values = line.trim().split(/\s+/).slice(1, 9).map(Number);
      const total = values.reduce((sum, value) => sum + value, 0);
      return { busy: total - values[3] - values[4], total };
    });
}

/** Null outside Linux. */
export function readCoreTimes(): CoreTimes | null {
  try {
    return parseCoreTimes(readFileSync('/proc/stat', 'utf8'));
  } catch {
    return null;
  }
}

/** The busy share of each core between two readings, from 0 to 1. */
export function averageUsage(before: CoreTimes | null, after: CoreTimes | null) {
  if (!before || !after || before.length !== after.length) return null;
  return after.map(({ busy, total }, core) => {
    const elapsed = total - before[core].total;
    return elapsed > 0 ? (busy - before[core].busy) / elapsed : 0;
  });
}

/** `2,3` as core numbers, or null when the process is not bound to cores. */
export const coreList = (value: string | undefined) => (value ? value.split(',').map(Number) : null);
