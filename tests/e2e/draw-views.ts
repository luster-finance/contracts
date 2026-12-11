// Driven by the ephemeral Anchor validator in scripts/test-validator.sh.
import assert from 'node:assert/strict';
import type { Draw, Page, Pool, Prize, Snapshot, StreamChange } from '../../indexer/model';

import { indexerUrl, waitForSnapshot } from './indexer';

export async function observeFulfillment(id: string) {
  const base = indexerUrl();
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]);
  const stream = await fetch(base + '/stream', { signal });
  assert.equal(stream.status, 200);
  return async (
    { signature, at: confirmed }: { signature: string; at: number },
    output: string,
    expectedAsset: string | null,
  ) => {
    try {
      let pending = '';
      for await (const chunk of stream.body!.pipeThrough(new TextDecoderStream())) {
        pending += chunk;
        let end = pending.indexOf('\n\n');
        while (end !== -1) {
          const record = pending.slice(0, end);
          pending = pending.slice(end + 2);
          end = pending.indexOf('\n\n');
          const line = record.split('\n').find((s) => s.startsWith('data: '));
          if (!line) continue;
          const change: StreamChange = JSON.parse(line.slice(6));
          if (!change.keys.draw?.includes(id)) continue;
          const res = await fetch(base + '/draws/' + id, { signal });
          const { data }: Snapshot<Draw> = await res.json();
          if (data.signature !== signature) continue;
          assert.equal(data.status, 'fulfilled');
          assert.equal(data.output, output);
          assert.equal(data.asset, expectedAsset);
          console.log(
            'Confirmed ORAO transaction → SSE and draw GET: ' +
              Math.round(performance.now() - confirmed) +
              ' ms',
          );
          return;
        }
      }
      throw Error('SSE ended before draw');
    } finally {
      controller.abort();
    }
  };
}

export async function checkInventory(pool: string, buyer: string, assets: Set<string>) {
  const base = indexerUrl();
  const deadline = performance.now() + 20000;
  while (performance.now() < deadline) {
    const res = await fetch(base + '/pools/' + pool);
    if (res.ok) {
      const { data }: Snapshot<Pool> = await res.json();
      if (data.requested === 100) {
        assert.equal(data.settled, 2);
        assert.equal(data.remaining, 98);
        assert.equal(data.open, false);
        const inventory: Snapshot<Page<Prize>> = await (
          await fetch(base + '/users/' + buyer + '/inventory')
        ).json();
        assert.deepEqual(
          new Set(inventory.data.items.filter((p) => p.pool === pool).map((p) => p.id)),
          assets,
        );
        const draws: Draw[] = [];
        let after: string | null = '';
        do {
          const page: Snapshot<Page<Draw>> = await (
            await fetch(base + '/users/' + buyer + '/pulls?limit=100&after=' + after)
          ).json();
          draws.push(...page.data.items.filter((d) => d.pool === pool));
          after = page.data.next;
        } while (after !== null);
        assert.equal(draws.length, 100);
        assert.ok(draws.some((d) => d.payment.amount === '15000'));
        return;
      }
    }
    await Bun.sleep(100);
  }
  throw Error('Indexer did not reach the final localnet draw');
}

export async function checkSettlement(receipt: string, signature: string, asset: string, buyer: string) {
  const draw = await waitForSnapshot<Draw>('/draws/' + receipt, (d) => d.signature === signature);
  assert.deepEqual([draw.id, draw.status, draw.asset, draw.buyer], [receipt, 'settled', asset, buyer]);
}
