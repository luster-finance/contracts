import { expect, test } from 'bun:test';
import { Keypair } from '@solana/web3.js';
import clusters from '../client/clusters.json';
import { createFakeChain, recordedPurchase, strangerAddress, type Call } from '../settler/fake-chain';
import { checkOldProofs } from './check-old-proofs';
import { HISTORY_REQUESTS } from './ecvrf-proofs';
import { connectRpc } from './ecvrf-relayer';

const { ticket, accepted } = recordedPurchase;
const settledSlot = accepted + 10;

async function run(
  prepare: (chain: Awaited<ReturnType<typeof createFakeChain>>) => void = () => {},
  settler?: string,
) {
  const chain = await createFakeChain(clusters.devnet.genesisHash);
  chain.purchase();
  chain.moveTo(settledSlot);
  await chain.byStranger(['settle']);
  chain.index();
  chain.moveTo(settledSlot + 100);
  prepare(chain);
  chain.moveTo(settledSlot + 200);
  const methods = new Set<string>();
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const call = (await request.json()) as Call & { id: string };
      methods.add(call.method);
      return Response.json({ jsonrpc: '2.0', id: call.id, result: await chain.answer(call) });
    },
  });
  const lines: string[] = [];
  try {
    const { connection } = connectRpc({ url: server.url.href }, { timeoutMs: 2_000 });
    const address = settler ?? Keypair.generate().publicKey.toBase58();
    const passed = await checkOldProofs(connection, address, (line) => void lines.push(line));
    return { passed, lines, methods };
  } finally {
    await server.stop(true);
  }
}

test('a ticket that another sender settled needs a search, and nothing is sent', async () => {
  const { passed, lines, methods } = await run();
  expect(lines).toEqual([
    `${ticket} signatures saved: no, proof: yes`,
    'tickets 1, searched 1, over the limit 0, without a proof 0',
  ]);
  expect(passed).toBe(true);
  expect(methods).not.toContain('sendTransaction');
});

test('a ticket whose settlement the fee payer sent has its signatures saved', async () => {
  const { lines } = await run(undefined, strangerAddress);
  expect(lines[0]).toBe(`${ticket} signatures saved: yes, proof: yes`);
});

test('a history that is too long for one day counts as over the limit', async () => {
  const { passed, lines } = await run((chain) => chain.spam(HISTORY_REQUESTS));
  expect(lines.at(-1)).toBe('tickets 1, searched 1, over the limit 1, without a proof 0');
  expect(passed).toBe(false);
});

test('a ticket whose history is gone has no proof', async () => {
  const { passed, lines } = await run((chain) => chain.forget());
  expect(lines.at(-1)).toBe('tickets 1, searched 1, over the limit 0, without a proof 1');
  expect(passed).toBe(false);
});
