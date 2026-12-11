import { expect, test } from 'bun:test';
import { PublicKey } from '@solana/web3.js';
import { decodeQuote, encodeQuote } from '../../client/payments.mjs';

test('signed payment quotes preserve the full unsigned amount and signed expiry independently', () => {
  const key = (n: number) => new PublicKey(new Uint8Array(32).fill(n));
  const fields = {
    buyer: key(2),
    mint: key(3),
    amount: (1n << 64n) - 1n,
    treasury: key(4),
    expiresAt: -2n,
    requestId: new Uint8Array(16).fill(5),
  };
  const wire = Buffer.concat([
    Buffer.from('LUSQUOTE'),
    Buffer.alloc(32, 1),
    Buffer.alloc(32, 2),
    Buffer.alloc(32, 3),
    Buffer.alloc(8, 255),
    Buffer.alloc(32, 4),
    Buffer.from('feffffffffffffff', 'hex'),
    Buffer.alloc(16, 5),
  ]);
  expect(encodeQuote(key(1), fields)).toEqual(wire);
  expect(decodeQuote(wire)).toEqual({ program: key(1), ...fields });
});
