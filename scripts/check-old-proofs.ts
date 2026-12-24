// Counts the tickets whose proof needs a search of the history. It reads only. docs/SETTLER.md says when to run it.
import { Keypair, PublicKey, type Connection } from '@solana/web3.js';
import clusters from '../client/clusters.json';
import { parseRpcEndpoint } from '../settler/rpc-endpoint';
import { HistorySearchPaused, readDraw, readProof } from './ecvrf-proofs';
import { connectEcvrfChain, connectRpc } from './ecvrf-relayer';
import { quickNodeUrl } from './settler-secrets';

/** The payer of the transaction that settled or refunded the draw. The settler saved only its own signatures. */
async function payerOf(connection: Connection, ticket: string) {
  const { signature } = await readDraw(connection, ticket);
  const transaction = await connection.getTransaction(signature, {
    commitment: 'finalized',
    maxSupportedTransactionVersion: 0,
  });
  return transaction?.transaction.message.staticAccountKeys[0]?.toBase58();
}

/**
 * Print one line for each finished fixed-pool SOL ticket that is still open, and then the totals. `searched`
 * tickets were finished by another sender. Each proof is made without any saved signature, which is the most
 * expensive case. Errors are not shown, because they can contain the RPC URL.
 */
export async function checkOldProofs(connection: Connection, settler: string, print: (line: string) => void) {
  const chain = connectEcvrfChain({
    sources: [{ name: 'rpc', connection }],
    genesisHash: clusters.devnet.genesisHash,
    deployment: null,
    proverSeed: null,
    feePayer: {
      publicKey: Keypair.generate().publicKey,
      signTransaction: () => Promise.reject(new Error('This check signs nothing')),
    },
    priorityFee: { unitLimit: 0, maxLamports: 0 },
  });
  const tickets = new Set([
    ...(await chain.unclaimedWins()),
    ...(await chain.unclaimedRefunds()),
    ...(await chain.unreturned()),
  ]);
  const totals = { searched: 0, limited: 0, unreadable: 0 };
  for (const ticket of tickets) {
    const payer = await payerOf(connection, ticket).catch(() => null);
    const searched = payer !== settler;
    const proof = await readProof(connection, ticket, {}, { closed: false, search: {} }).then(
      () => 'yes',
      (error) => (error instanceof HistorySearchPaused ? 'over the limit' : 'no'),
    );
    totals.searched += Number(searched);
    totals.limited += Number(proof === 'over the limit');
    totals.unreadable += Number(proof === 'no');
    print(`${ticket} signatures saved: ${searched ? 'no' : 'yes'}, proof: ${proof}`);
  }
  const { searched, limited, unreadable } = totals;
  print(
    `tickets ${tickets.size}, searched ${searched}, over the limit ${limited}, without a proof ${unreadable}`,
  );
  return !limited && !unreadable;
}

if (import.meta.main) {
  try {
    const settler = new PublicKey(process.argv[2] ?? '').toBase58();
    const { connection } = connectRpc(parseRpcEndpoint(quickNodeUrl(process.env)), { timeoutMs: 10_000 });
    if (!(await checkOldProofs(connection, settler, (line) => console.log(line)))) process.exitCode = 1;
  } catch {
    console.error(
      'Failed. Pass the address of the fee payer, and run it where RPC_URL and QUICKNODE_API_KEY are set.',
    );
    process.exitCode = 1;
  }
}
