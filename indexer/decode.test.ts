import { expect, test } from 'bun:test';
import request from './fixtures/request.json';
import fulfill from './fixtures/fulfill.json';
import settle from './fixtures/settle.json';
import draw from '../client/inventory-first-draw.json';
import { decodeTransaction } from './decode';

test('Devnet reservation, ORAO quorum and settlement are distinct changes', () => {
  expect(decodeTransaction(request)).toContainEqual(
    expect.objectContaining({ kind: 'request', id: draw.receipt, buyer: draw.buyer }),
  );
  expect(decodeTransaction(fulfill)).toContainEqual({
    kind: 'fulfill',
    randomness: draw.randomness,
    output: draw.output,
  });
  expect(decodeTransaction(settle)).toContainEqual(
    expect.objectContaining({ kind: 'settle', id: draw.receipt, asset: draw.asset }),
  );
  expect(
    decodeTransaction({ ...settle, meta: { ...settle.meta, err: { InstructionError: [0, 'Custom'] } } }),
  ).toEqual([]);
});
