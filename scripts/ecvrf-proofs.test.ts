import { expect, test } from 'bun:test';
import { Connection, Keypair } from '@solana/web3.js';
import { createFakeChain, recordedPurchase, type Call } from '../settler/fake-chain';
import { readDrawWithProof, readProof } from './ecvrf-proofs';

const { ticket, accepted } = recordedPurchase;

/** The recorded purchase after its settlement, read over HTTP. */
async function settled<T>(read: (connection: Connection) => Promise<T>) {
  const chain = await createFakeChain('genesis');
  chain.purchase();
  chain.moveTo(accepted + 10);
  await chain.byStranger(['settle']);
  chain.moveTo(accepted + 100);
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const call = (await request.json()) as Call & { id: string };
      return Response.json({ jsonrpc: '2.0', id: call.id, result: await chain.answer(call) });
    },
  });
  try {
    return await read(new Connection(server.url.href));
  } finally {
    await server.stop(true);
  }
}

test('a proof is checked against the ticket and the saved purchase, not against its own values', async () => {
  await settled(async (connection) => {
    const { proof } = await readDrawWithProof(connection, ticket);
    expect(proof).not.toBeNull();
    expect((await readDrawWithProof(connection, ticket, proof!.purchase)).proof).toEqual(proof);
    // The draw is still readable, so its settlement is recorded and judged without this proof.
    const other = '1'.repeat(64);
    const without = await readDrawWithProof(connection, ticket, other);
    expect(without.data.status).toBe('settled');
    expect(without.proof).toBeNull();
    const options = { closed: false, skip: [] };
    expect(await readProof(connection, ticket, { purchase: proof!.purchase }, options)).toEqual(proof!);
    await expect(readProof(connection, ticket, { purchase: other }, options)).rejects.toThrow();
    await expect(
      readProof(connection, Keypair.generate().publicKey.toBase58(), { purchase: proof!.purchase }, options),
    ).rejects.toThrow();
  });
});
