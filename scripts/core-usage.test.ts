import { expect, test } from 'bun:test';
import { averageUsage, coreList, parseCoreTimes } from './core-usage';

const stat = (...cores: number[][]) =>
  ['cpu  9 9 9 9 9 9 9 9 0 0', ...cores.map((values, i) => `cpu${i} ${values.join(' ')}`), 'intr 5'].join(
    '\n',
  );

test('the busy share of each core leaves out idle time, disk waits and the sum of all cores', () => {
  // user nice system idle iowait irq softirq steal guest guest_nice
  const before = parseCoreTimes(stat([10, 0, 10, 80, 0, 0, 0, 0, 0, 0], [0, 0, 0, 100, 0, 0, 0, 0, 0, 0]));
  const after = parseCoreTimes(stat([80, 5, 15, 90, 10, 0, 0, 0, 40, 0], [0, 0, 0, 180, 10, 4, 4, 2, 0, 0]));
  expect(before).toEqual([
    { busy: 20, total: 100 },
    { busy: 0, total: 100 },
  ]);
  expect(averageUsage(before, after)).toEqual([0.8, 0.1]);
});

test('missing readings give no usage instead of zero', () => {
  const one = parseCoreTimes(stat([1, 0, 0, 1, 0, 0, 0, 0]));
  expect(averageUsage(null, one)).toBeNull();
  expect(averageUsage(one, null)).toBeNull();
  expect(averageUsage(one, [])).toBeNull();
  expect(coreList(undefined)).toBeNull();
  expect(coreList('2,3')).toEqual([2, 3]);
});
