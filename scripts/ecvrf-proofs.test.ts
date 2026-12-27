import { afterEach, beforeEach, expect, setDefaultTimeout, setSystemTime, test } from 'bun:test';
import { Connection, type FetchFn, Keypair } from '@solana/web3.js';
import { createFakeChain, recordedPurchase, type Call } from '../settler/fake-chain';
import { gachaProgram } from '../client/gacha.mjs';
import {
  HISTORY_REQUESTS,
  HistorySearchPaused,
  readDrawWithProof,
  readProof,
  type HistorySearch,
  type ReadProofOptions,
} from './ecvrf-proofs';

const { ticket, accepted, deadline } = recordedPurchase;

// Decoding the histories and checking the proofs takes seconds on a busy machine. Nothing here waits.
setDefaultTimeout(60_000);

// The slot of the fake chain follows the clock, and the settlement's slot is part of the proof. The clock stands still,
// so two chains settle in the same slot however long their steps take. Only `moveTo` changes the slot.
beforeEach(() => void setSystemTime(new Date()));
afterEach(() => void setSystemTime());

type Chain = Awaited<ReturnType<typeof createFakeChain>>;

class RpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** The recorded purchase after its settlement, read through the JSON of the RPC. */
async function settled<T>(
  read: (connection: Connection, chain: Chain) => Promise<T>,
  { pending, after }: { pending?: (chain: Chain) => void; after?: (chain: Chain) => unknown } = {},
) {
  const chain = await createFakeChain('genesis');
  chain.purchase();
  pending?.(chain);
  chain.moveTo(accepted + 10);
  await chain.byStranger(['settle']);
  await after?.(chain);
  chain.moveTo(deadline + 400);
  const answer = async (_: unknown, init?: { body?: unknown }) => {
    const call = JSON.parse(String(init?.body)) as Call;
    try {
      return Response.json({ jsonrpc: '2.0', id: call.id, result: await chain.answer(call) });
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      const { code, message } = error;
      return Response.json({ jsonrpc: '2.0', id: call.id, error: { code, message } });
    }
  };
  return read(new Connection('http://127.0.0.1:1', { fetch: answer as unknown as FetchFn }), chain);
}

test('a proof is checked against the ticket and the saved purchase, not against its own values', async () => {
  await settled(async (connection, chain) => {
    const { proof } = await readDrawWithProof(connection, ticket);
    expect(proof).not.toBeNull();
    // A later read sees the outcome at a later slot, and still gives the same bytes.
    chain.moveTo(deadline + 501);
    const later = (await readDrawWithProof(connection, ticket, proof!.purchase)).proof!;
    expect(later.slot).toBeGreaterThan(proof!.slot);
    expect(later).toEqual({ ...proof!, slot: later.slot });
    // The draw is still readable, so its settlement is recorded and judged without this proof.
    const other = '1'.repeat(64);
    const without = await readDrawWithProof(connection, ticket, other);
    expect(without.data.status).toBe('settled');
    expect(without.proof).toBeNull();
    const options = { closed: false, search: {} };
    expect(await readProof(connection, ticket, { purchase: proof!.purchase }, options)).toEqual(later);
    await expect(readProof(connection, ticket, { purchase: other }, options)).rejects.toThrow();
    await expect(
      readProof(connection, Keypair.generate().publicKey.toBase58(), { purchase: proof!.purchase }, options),
    ).rejects.toThrow();
  });
});

/** Search on until the proof is made. Each search uses all its requests. */
async function search(connection: Connection, options: Omit<ReadProofOptions, 'search'>) {
  const searches: HistorySearch[] = [{}];
  while (searches.length < 20) {
    try {
      const proof = await readProof(connection, ticket, {}, { ...options, search: searches.at(-1)! });
      return { proof, searches };
    } catch (error) {
      if (!(error instanceof HistorySearchPaused)) throw error;
      searches.push(error.search);
    }
  }
  throw new Error('The search never ends');
}

const named = [gachaProgram];
const close = async (chain: Chain) => {
  chain.moveTo(deadline + 257);
  await chain.byStranger(['claim', 'close']);
};
test.each([
  ['after the settlement', false, undefined, (chain: Chain) => chain.spam(45, { named })],
  ['before the settlement', false, (chain: Chain) => chain.spam(45, { named }), undefined],
  [
    'around the settlement and the close',
    true,
    (chain: Chain) => chain.spam(45, { named }),
    async (chain: Chain) => {
      chain.spam(45, { named });
      await close(chain);
      chain.spam(45, { named });
    },
  ],
])('a search gets behind transactions of others %s', async (_, closed, pending, after) => {
  await settled(
    async (connection, chain) => {
      const { proof, searches } = await search(connection, { closed });
      // Without the others, one search finds the same proof.
      const clean = await settled((connection) => search(connection, { closed }), {
        after: closed ? close : undefined,
      });
      expect(clean.searches).toHaveLength(1);
      expect(proof.body).toBe(clean.proof.body);
      // Each search reads new ones, except for a few requests for what the earlier ones found.
      const others = 45 * (Number(!!pending) + (after ? (closed ? 2 : 1) : 0));
      expect(searches.length).toBeLessThanOrEqual(Math.ceil((others + 5) / (HISTORY_REQUESTS - 5)) + 1);
      expect(new Set(searches.map(({ before }) => before)).size).toBe(searches.length);
      expect(chain.state()).toMatchObject({ closed });
    },
    { pending, after },
  );
});

test('a search gets behind more failed transactions than it can list', async () => {
  await settled(
    async (connection) => {
      const { proof, searches } = await search(connection, { closed: false });
      expect(searches).toHaveLength(2);
      expect(JSON.parse(proof.body).admission.ticket).toBe(ticket);
    },
    { after: (chain) => chain.spam(1_000 * HISTORY_REQUESTS, { err: { InstructionError: [0, 'Custom'] } }) },
  );
});

test('a search that missed the settlement on an earlier day starts again without a verdict', async () => {
  await settled(
    async (connection, chain) => {
      const { answer } = chain;
      const settlement = JSON.parse((await search(connection, { closed: false })).proof.body).outcome
        .signature;
      let missed = 0;
      chain.answer = async (call) =>
        call.method === 'getTransaction' && call.params?.[0] === settlement && !missed++
          ? null
          : answer(call);
      const { proof, searches } = await search(connection, { closed: false });
      expect(JSON.parse(proof.body).outcome.signature).toBe(settlement);
      // The settlement was listed, but not returned, and the search paused behind it.
      expect(searches[1]).toEqual({ before: expect.any(String) });
      const restarted = searches.findIndex((from, i) => i > 0 && !from.before);
      expect(searches[restarted]).toEqual({});
      expect(searches[restarted + 1]).toMatchObject({ settlement });
    },
    { pending: (chain) => chain.spam(45, { named }) },
  );
});

/** The settled draw, on an RPC that refuses to list what is older than `before`. */
const refusedSearch = <T>(code: number, read: (connection: Connection, before: string) => Promise<T>) =>
  settled(async (connection, chain) => {
    const { answer } = chain;
    const before = '1'.repeat(64);
    chain.answer = async (call) => {
      const options = call.params?.[1] as { before?: string } | undefined;
      if (call.method === 'getSignaturesForAddress' && options?.before === before)
        throw new RpcError(code, `Transaction ${before} not found`);
      return answer(call);
    };
    return read(connection, before);
  });

test('a search from a transaction that the RPC no longer knows starts again', () =>
  refusedSearch(-32020, async (connection, before) => {
    const options = { closed: false, search: { before } };
    const error = await readProof(connection, ticket, {}, options).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(HistorySearchPaused);
    expect((error as HistorySearchPaused).search).toEqual({});
    expect((await readProof(connection, ticket, {}, { closed: false, search: {} })).purchase).toBeTruthy();
  }));

test.each([-32004, -32011, -32019, -32603])('any other failure of the RPC, like %d, ends no search', (code) =>
  refusedSearch(code, async (connection, before) => {
    const options = { closed: false, search: { before } };
    const error = await readProof(connection, ticket, {}, options).catch((error: unknown) => error);
    expect(error).toMatchObject({ name: 'EcvrfReadError', code: 'rpcError' });
  }),
);
