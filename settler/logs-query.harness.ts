import { dummyKey, testLogs } from './harness-logs.ts';

// Helius' form. The URL keeps its query, which Cloudflare redacts, and no other header is added.
const url = `https://devnet.helius-rpc.com/?api-key=${dummyKey}`;
await testLogs(url, url, null);
