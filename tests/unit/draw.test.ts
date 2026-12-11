import { expect, test } from 'bun:test';
import { BN } from '@anchor-lang/core';
import { replayMachineDraw, selectSerial } from '../../client/inventory-draw.mjs';

test('a fixed draw can select the last available serial and rejects an exhausted inventory', () => {
  const output = new Uint8Array(64);
  expect(selectSerial(output, 1n << 99n)).toBe(100);
  expect(() => selectSerial(output, 0n)).toThrow('No available inventory');
});

test('weighted replay ignores empty tiers and selects the highest occupied position', () => {
  const output = new Uint8Array(64);
  const weights = [80, 15, 4, 1];
  const availableBefore = [new BN(0), new BN(0), new BN(0), new BN(1).ushln(127)];
  expect(replayMachineDraw(output, { weights, availableBefore })).toEqual({ tier: 3, position: 127 });
  expect(() => replayMachineDraw(output, { weights, availableBefore: weights.map(() => new BN(0)) })).toThrow(
    'Empty machine',
  );
});
