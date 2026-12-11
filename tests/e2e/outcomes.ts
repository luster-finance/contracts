import assert from 'node:assert/strict';

const required = [
  'free inventory draw',
  'SOL inventory draw',
  'SPL inventory draw',
  'Token-2022 inventory draw',
  'transfer-fee rollback',
  'weighted prize and proceeds',
  'weighted buyback',
  'SOL ticket refund',
  'Token-2022 ticket refund',
  'Web SOL listing and purchase',
  'Web SOL item offer acceptance',
  'Web SOL bidder cancellation',
  'Web SOL listed item offer acceptance',
  'expired SOL order return',
  'SPL trades and offer refund',
  'Token-2022 trades and offer refund',
] as const;
type Flow = (typeof required)[number];
const completed = new Set<Flow>();

export function passed(flow: Flow, signature: string) {
  assert.ok(signature.length > 0);
  completed.add(flow);
  console.log('E2E PASS', flow, signature);
}

export function checkOutcomes() {
  assert.deepEqual([...completed].sort(), [...required].sort(), 'Missing mandatory localnet E2E flow');
}
