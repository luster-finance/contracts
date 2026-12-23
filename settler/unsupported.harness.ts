import { testRefunds } from './harness-recovery.ts';

const history = ['getSignaturesForAddress', 'getTransaction'];

// The ticket account alone is enough for a refund.
testRefunds([
  { name: 'another deployment ID', settings: { ECVRF_DEPLOYMENT_ID: '11'.repeat(32) } },
  {
    name: 'no transaction history',
    prepare: (harness) =>
      harness.intercept((_, { method, id }) =>
        history.includes(method)
          ? Response.json({
              jsonrpc: '2.0',
              id,
              error: { code: -32011, message: 'History is not available' },
            })
          : undefined,
      ),
  },
]);
