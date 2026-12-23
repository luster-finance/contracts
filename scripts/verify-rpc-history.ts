import type { Connection } from '@solana/web3.js';
import clusters from '../client/clusters.json';
import { poolAddress } from '../client/gacha.mjs';
import { parseRpcEndpoint } from '../settler/rpc-endpoint';
import { connectRpc } from './ecvrf-relayer';
import { quickNodeUrl } from './settler-secrets';

type HistoryReads = Pick<Connection, 'getGenesisHash' | 'getSignaturesForAddress' | 'getTransaction'>;

/**
 * Whether the RPC serves the history that a settlement needs. An error counts as no, and is not shown, because
 * it can contain the URL. A pool without any transaction is no as well.
 */
export async function verifyRpcHistory(connection: HistoryReads, print: (line: string) => void) {
  const answer = (question: string, yes: boolean) => {
    print(`${question}: ${yes ? 'yes' : 'no'}`);
    return yes;
  };
  const genesis = await connection.getGenesisHash().catch(() => null);
  if (!answer('Devnet genesis hash', genesis === clusters.devnet.genesisHash)) return false;
  const [newest] = await connection
    .getSignaturesForAddress(poolAddress, { limit: 1 }, 'finalized')
    .catch(() => []);
  if (!answer('Pool signatures readable', !!newest)) return false;
  const transaction = await connection
    .getTransaction(newest.signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 })
    .catch(() => null);
  return answer('Pool transaction readable', transaction?.slot === newest.slot);
}

if (import.meta.main) {
  try {
    const { connection } = connectRpc(parseRpcEndpoint(quickNodeUrl(process.env)), { timeoutMs: 10_000 });
    if (!(await verifyRpcHistory(connection, (line) => console.log(line)))) process.exitCode = 1;
  } catch (error) {
    // Only messages of `quickNodeUrl` and `parseRpcEndpoint` get here, and neither contains a value.
    console.error(error instanceof Error ? error.message : 'Failed');
    process.exitCode = 1;
  }
}
