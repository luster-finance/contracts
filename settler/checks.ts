import type { CheckStore } from '../scripts/ecvrf-check';
import type { StateFile } from './service';

/** The part of an R2 bucket that the worker uses. */
export interface PublicBucket {
  put(
    key: string,
    body: string,
    options: { onlyIf?: Headers; httpMetadata: { contentType: string } },
  ): Promise<unknown>;
  get(key: string): Promise<{ text(): Promise<string> } | null>;
}

const httpMetadata = { contentType: 'application/json' };

/** Create the record of a draw once. An existing file is compared and never replaced. */
export function recordPublisher(bucket: PublicBucket): CheckStore['publish'] {
  return async (key, body) => {
    let failure: unknown = new Error('Record is neither stored nor readable');
    try {
      const stored = await bucket.put(key, body, {
        onlyIf: new Headers({ 'If-None-Match': '*' }),
        httpMetadata,
      });
      if (stored) return 'stored';
    } catch (error) {
      // A bucket lock can refuse the write before the condition is checked.
      failure = error;
    }
    const existing = await bucket.get(key);
    if (!existing) throw failure;
    return (await existing.text()) === body ? 'same' : 'different';
  };
}

/** The state file is the only file that is replaced. It lies outside the locked prefix of the records. */
export const stateKey = (genesisHash: string, program: string, pool: string) =>
  `settler-state/${genesisHash}/${program}/${pool}.json`;

export function stateWriter(bucket: PublicBucket, key: string) {
  return async (state: StateFile) => {
    await bucket.put(key, JSON.stringify(state), { httpMetadata });
  };
}
