import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordedPurchase } from './fake-chain.ts';
import { startHarness, until } from './harness.ts';

type Harness = Awaited<ReturnType<typeof startHarness>>;
type Case = {
  name: string;
  /** The deployment under which an accepted purchase waits. */
  settings?: Record<string, string>;
  secrets?: Record<string, string>;
  prepare?(harness: Harness): void;
};

/** An accepted purchase that cannot be settled must still end as a claimed refund and stop the pool. */
export function testRefunds(cases: Case[]) {
  for (const { name, settings, secrets, prepare } of cases)
    test(`${name}: the accepted purchase is refunded and claimed`, async () => {
      const harness = await startHarness();
      const { chain } = harness;
      try {
        await harness.listen();
        await harness.deploy(settings, secrets);
        prepare?.(harness);
        chain.purchase();
        await harness.kick();
        // A pass before the deadline shows that nothing is settled meanwhile.
        await until(() => chain.slot() > recordedPurchase.accepted + 16, 6_000);
        assert.deepEqual(chain.sent, []);
        chain.moveTo(recordedPurchase.deadline - 2);
        assert.ok(await until(() => chain.state()?.claimed === true, 20_000), 'the principal is claimed');
        assert.deepEqual(
          chain.sent.map(({ purpose }) => purpose),
          ['refund', 'claim'],
        );
        const stopped = async () => (await (await harness.storage()).exec('SELECT reason FROM stops')).length;
        assert.ok(await until(async () => (await stopped()) === 1, 5_000), 'the refund stops the pool');
      } finally {
        await harness.close();
      }
    });
}
