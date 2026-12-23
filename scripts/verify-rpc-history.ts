import { type Connection, Keypair } from '@solana/web3.js';
import clusters from '../client/clusters.json';
import { ecvrfConfigAddress, poolAddress } from '../client/gacha.mjs';
import { parseRpcEndpoint } from '../settler/rpc-endpoint';
import { connectEcvrfChain, connectRpc } from './ecvrf-relayer';
import { quickNodeUrl } from './settler-secrets';

/** The settler's own reads, with a wallet that signs nothing. */
const settlerReads = (connection: Connection) =>
  connectEcvrfChain({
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

/** Successful transactions of the pool, newest first. The last one created it. */
async function poolHistory(connection: Connection, minContextSlot: number) {
  const history: Awaited<ReturnType<Connection['getSignaturesForAddress']>> = [];
  for (;;) {
    const before = history.at(-1)?.signature;
    const page = await connection.getSignaturesForAddress(
      poolAddress,
      { before, minContextSlot },
      'finalized',
    );
    history.push(...page);
    if (page.length < 1_000) return history.filter(({ err }) => err === null);
  }
}

async function readTransaction(
  connection: Connection,
  { signature, slot }: { signature: string; slot: number },
) {
  const transaction = await connection.getTransaction(signature, {
    commitment: 'finalized',
    maxSupportedTransactionVersion: 0,
  });
  return transaction?.slot === slot ? transaction : null;
}

/**
 * Try every RPC method that the settler reads with, in the settler's way, and print one yes or no for each.
 * It never calls `sendTransaction`, so sending stays unproven. An error counts as no and is not shown,
 * because it can contain the URL.
 */
export async function verifyRpcReads(connection: Connection, print: (line: string) => void) {
  const chain = settlerReads(connection);
  let passed = true;
  async function check(method: string, read: () => Promise<boolean>) {
    const yes = await read().catch(() => false);
    print(`${method}: ${yes ? 'yes' : 'no'}`);
    passed &&= yes;
    return yes;
  }
  if (!(await check('getGenesisHash', () => chain.rightCluster()))) return false;

  let slot = 0;
  let history: Awaited<ReturnType<typeof poolHistory>> = [];
  await check('getSlot', async () => {
    slot = await chain.finalizedSlot();
    return slot > 0 && (await chain.confirmedSlot()) > 0;
  });
  await check('getBlockHeight', async () => (await chain.finalizedBlockHeight()) > 0);
  await check('getBalance', async () => (await chain.feePayerBalance()) >= 0);
  await check('getAccountInfo', async () => (await chain.sources[0].read()).data.length > 0);
  await check('getMultipleAccounts', async () => {
    const { value } = await connection.getMultipleAccountsInfoAndContext(
      [poolAddress, ecvrfConfigAddress(poolAddress)],
      'finalized',
    );
    return value[0] !== null;
  });
  await check('getProgramAccounts', async () => Array.isArray(await chain.unclaimedRefunds()));
  await check('getLatestBlockhash', async () => {
    const { value } = await connection.getLatestBlockhashAndContext({
      commitment: 'finalized',
      minContextSlot: slot,
    });
    return value.lastValidBlockHeight > 0;
  });
  await check('getSignaturesForAddress', async () => {
    history = await poolHistory(connection, slot);
    return history.length > 0;
  });
  const newest = history.at(0);
  const creation = history.at(-1);
  await check('getTransaction', async () => {
    if (!newest || !creation || !(await readTransaction(connection, newest))) return false;
    const created = await readTransaction(connection, creation);
    const index = created?.transaction.message.staticAccountKeys.findIndex((key) => key.equals(poolAddress));
    return index !== undefined && created?.meta?.preBalances[index] === 0;
  });
  await check('getSignatureStatuses', async () => {
    if (!creation) return false;
    const { value } = await connection.getSignatureStatuses([creation.signature], {
      searchTransactionHistory: true,
    });
    const [status] = value;
    return status?.confirmationStatus === 'finalized' && status.err === null && status.slot === creation.slot;
  });
  // The settler records a null when one of these two fails.
  await check('getBlockTime', async () => !!newest && (await connection.getBlockTime(newest.slot)) !== null);
  await check('getSlotLeaders', async () => (await connection.getSlotLeaders(slot, 1)).length === 1);
  return passed;
}

if (import.meta.main) {
  try {
    const { connection } = connectRpc(parseRpcEndpoint(quickNodeUrl(process.env)), { timeoutMs: 10_000 });
    if (!(await verifyRpcReads(connection, (line) => console.log(line)))) process.exitCode = 1;
  } catch (error) {
    // Only messages of `quickNodeUrl` and `parseRpcEndpoint` get here, and neither contains a value.
    console.error(error instanceof Error ? error.message : 'Failed');
    process.exitCode = 1;
  }
}
