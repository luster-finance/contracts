import { expect, spyOn, test } from 'bun:test';
import { ComputeBudgetProgram, Connection, SystemProgram, TransactionMessage } from '@solana/web3.js';
import { measureVrfTransaction } from './measure-vrf-costs';

test('the meter uses the runtime cap to split observed priority and signature fees', async () => {
  const payerKey = SystemProgram.programId;
  const message = new TransactionMessage({
    payerKey,
    recentBlockhash: payerKey.toBase58(),
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 2_000_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }),
    ],
  }).compileToV0Message();
  const connection = new Connection('http://127.0.0.1:19899');
  spyOn(connection, 'getTransaction').mockResolvedValue({
    slot: 1,
    transaction: { message, signatures: ['local-test'] },
    meta: { fee: 6_400, err: null, preBalances: [], postBalances: [] },
  });

  expect(
    await measureVrfTransaction(connection, {
      case: 'oversized limit',
      signature: 'local-test',
      rentAccounts: [],
      oracleFee: null,
    }),
  ).toMatchObject({
    computeUnitLimit: 1_400_000,
    priorityFeeLamports: 1_400,
    signatureFeeLamports: 5_000,
  });
});
