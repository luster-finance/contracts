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

/** Why a proof is not public yet. Only a file with other content needs an operator. */
export type ProofFailure = 'store' | 'read' | 'different';
export type PublishProof = (key: string, body: string) => Promise<ProofFailure | null>;

const PUBLIC_READ_MS = 5_000;

/**
 * Publish a proof and read it back the way a buyer does, without credentials. The public file decides, so a
 * write whose reply was lost still counts. A file with other content is never replaced.
 */
export function proofPublisher(bucket: PublicBucket, publicUrl: string, get = fetch): PublishProof {
  const publish = recordPublisher(bucket);
  return async (key, body) => {
    let stored: Awaited<ReturnType<typeof publish>> | null;
    try {
      stored = await publish(key, body);
    } catch {
      stored = null;
    }
    if (stored === 'different') return 'different';
    try {
      const response = await get(publicUrl + key, {
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(PUBLIC_READ_MS),
      });
      // A site without the route can answer with its own page and status 200.
      const json = response.headers.get('content-type')?.startsWith('application/json');
      if (!response.ok || !json) return stored ? 'read' : 'store';
      return (await response.text()) === body ? null : 'different';
    } catch {
      return stored ? 'read' : 'store';
    }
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
