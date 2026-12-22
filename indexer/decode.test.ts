import { expect, test } from 'bun:test';
import bs58 from 'bs58';
import gacha from '../client/idl/gacha.json';
import request from './fixtures/request.json';
import fulfill from './fixtures/fulfill.json';
import settle from './fixtures/settle.json';
import draw from '../client/inventory-first-draw.json';
import { decodeTransaction } from './decode';
import { decodeEvent } from './events';
import machineEvents from './fixtures/machine-events.json';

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
test('DrawFulfilled carries the four pre-draw availability bitmaps', () => {
  const fixture = machineEvents.find((e) => e.name === 'DrawFulfilled')!;
  const event = decodeEvent(Buffer.from(fixture.base64, 'base64'));
  expect(event.kind === 'DrawFulfilled' && event.available_before).toEqual([
    '31',
    '7',
    (2n ** 70n + 1n).toString(),
    '0',
  ]);
});
test.each(gacha.instructions)('The indexer recognizes the $name instruction', ({ name, discriminator }) => {
  const program = gacha.address;
  const decode = () =>
    decodeTransaction({
      transaction: {
        signatures: ['signature'],
        message: {
          accountKeys: [program],
          instructions: [{ programIdIndex: 0, accounts: [], data: bs58.encode(discriminator) }],
        },
      },
      meta: {
        err: null,
        innerInstructions: [],
        logMessages: [`Program ${program} invoke [1]`, `Program ${program} success`],
      },
    });
  // Closing admission emits no event and changes no indexed state.
  if (name === 'close_fixed_oracle_requests') expect(decode()).toEqual([]);
  else expect(decode).not.toThrow('Unknown instruction');
});
