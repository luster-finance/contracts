import assert from 'node:assert/strict';
import type { Snapshot } from '../../indexer/model';

export function indexerUrl() {
  const url = new URL(process.env.INDEXER_TEST_URL ?? '');
  assert.equal(url.hostname, '127.0.0.1');
  return url.origin;
}

export async function waitForSnapshot<T>(
  path: string,
  ready: (data: T, slot: number) => boolean,
  finalizedSlot = 0,
) {
  const url = indexerUrl() + path;
  const signal = AbortSignal.timeout(20000);
  while (!signal.aborted) {
    const response = await fetch(url, { signal });
    if (response.ok) {
      const snapshot: Snapshot<T> = await response.json();
      if (
        snapshot.head &&
        (snapshot.finalized?.slot ?? 0) >= finalizedSlot &&
        ready(snapshot.data, snapshot.head.slot)
      )
        return snapshot.data;
    } else {
      assert.ok(response.status === 404 || response.status === 503, path + ' returned ' + response.status);
    }
    await Bun.sleep(100);
  }
  throw Error('Indexer did not reach expected state at ' + path);
}
