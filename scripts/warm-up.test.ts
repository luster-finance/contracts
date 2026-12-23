import { expect, test } from 'bun:test';
import { conditions } from './settlement-slots';
import { averageSlotMs, warmUp, type Sample } from './warm-up';

/** Slots of 300 ms for one minute, then of 200 ms. */
const samples: Sample[] = [
  ...Array.from({ length: 200 }, (_, i) => ({ at: i * 300, processed: i, finalized: 0 })),
  ...Array.from({ length: 101 }, (_, i) => ({ at: 60_000 + i * 200, processed: 200 + i, finalized: 0 })),
];

function start(ms: number) {
  const events: string[] = [];
  let time = 0;
  let release = () => {};
  const started = warmUp({
    ms,
    startLoad: () => {
      events.push('load');
      return async () => {};
    },
    wait: (duration) =>
      new Promise<void>((resolve) => {
        events.push(`wait ${duration}`);
        release = () => {
          time += duration;
          resolve();
        };
      }),
    now: () => time,
    samples,
    readCores: () => {
      events.push('cores');
      return time;
    },
  }).then((value) => {
    events.push('purchases');
    return value;
  });
  return { events, started, release: () => release() };
}

test('no purchase starts and no core time counts before the warm-up has ended', async () => {
  const { events, started, release } = start(60_000);
  await Bun.sleep(5);
  expect(events).toEqual(['load', 'wait 60000']);
  release();
  const { from, coresBefore, warmUp: recorded } = await started;
  expect(events).toEqual(['load', 'wait 60000', 'cores', 'purchases']);
  expect(from).toBe(60_000);
  expect(coresBefore).toBe(60_000);
  // The long slots appear only in the separate value.
  expect(averageSlotMs(samples, from)).toBe(200);
  expect(recorded).toEqual({ ms: 60_000, slotMs: 300 });
});

test('without a warm-up everything counts from the first sample, as in the earlier runs', async () => {
  const { events, started } = start(0);
  const { from, warmUp: recorded } = await started;
  expect(events).toEqual(['load', 'cores', 'purchases']);
  expect(from).toBe(0);
  expect(recorded).toBeUndefined();
  expect(averageSlotMs(samples)).toBeCloseTo((60_000 + 100 * 200) / 300);
  expect(averageSlotMs([])).toBeNaN();
});

test('only the load condition has a warm-up and a fourth attempt', () => {
  for (const [name, { warmUpMs, attempts }] of Object.entries(conditions))
    expect([name, warmUpMs, attempts]).toEqual(name === 'load' ? [name, 60_000, 4] : [name, 0, 3]);
});
