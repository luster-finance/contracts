import { dummyKey, testLogs } from './harness-logs.ts';

// QuickNode's form. The key moves from the path to a header, so the URL of the request does not show it.
const url = 'https://name.solana-devnet.quiknode.pro/';
await testLogs(`${url}${dummyKey}/`, url, dummyKey);
