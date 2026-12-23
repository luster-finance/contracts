import { testRefunds } from './harness-recovery.ts';

// Refunds and claims need only the fee payer, the RPC and the genesis hash.
testRefunds([
  { name: 'no prover seed', secrets: { ECVRF_PROVER_SEED: '' } },
  { name: 'MANUAL_STOP with a typo', settings: { MANUAL_STOP: 'yes' } },
  { name: 'REFUND_DRILL with a typo', settings: { REFUND_DRILL: 'first buyer' } },
]);
