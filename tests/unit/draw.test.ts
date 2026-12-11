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
  const threePositions = new BN(((1n << 127n) | (1n << 32n) | 1n).toString());
  expect(
    replayMachineDraw(new Uint8Array(64).fill(4), {
      weights,
      availableBefore: weights.map(() => threePositions),
    }),
  ).toEqual({ tier: 1, position: 0 });
  expect(() => replayMachineDraw(output, { weights, availableBefore: weights.map(() => new BN(0)) })).toThrow(
    'Empty machine',
  );
});

test('MagicBlock replay checks the provider and uses the 32 verified bytes', () => {
  const output = new Uint8Array(32);
  const ticket = { weights: [1, 0, 0, 0], availableBefore: [new BN(4), new BN(0), new BN(0), new BN(0)] };
  expect(replayMachineDraw(output, ticket, 'magicblock')).toEqual({ tier: 0, position: 2 });
  expect(() => replayMachineDraw(output, ticket)).toThrow('Expected 64 ORAO bytes');
  expect(() => replayMachineDraw(new Uint8Array(64), ticket, 'magicblock')).toThrow(
    'Expected 32 MagicBlock bytes',
  );
});
