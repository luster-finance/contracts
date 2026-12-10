import { Database } from 'bun:sqlite';
import { z } from 'zod';
import { Store } from './store';
import { Rpc, Source } from './source';
import { api } from './api';
import manifest from '../client/inventory-devnet.json';

const env = z
  .object({
    INDEXER_RPC_URL: z.url(),
    INDEXER_GENESIS: z.string().min(1),
    INDEXER_START_SLOT: z.coerce.number().int().min(1).safe().optional(),
    INDEXER_DB: z.string().min(1),
    INDEXER_HOST: z.string().default('127.0.0.1'),
    INDEXER_PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  })
  .parse(process.env);
const rpc = new Rpc(env.INDEXER_RPC_URL);
const genesis = await rpc.genesis();
if (genesis !== env.INDEXER_GENESIS) throw Error('RPC genesis hash differs from configuration');
const start = env.INDEXER_START_SLOT ?? (genesis === manifest.genesisHash ? 531130815 : undefined);
if (!start) throw Error('Set INDEXER_START_SLOT to the earliest program deployment');
// SQLite releases this independent write lock on process exit, including a crash.
const lease = new Database(env.INDEXER_DB + '.writer.sqlite', { create: true });
lease.exec('BEGIN EXCLUSIVE');
const db = new Store(env.INDEXER_DB, genesis, start);
const source = new Source(db, rpc);
const stop = new AbortController();
const server = Bun.serve({
  hostname: env.INDEXER_HOST,
  port: env.INDEXER_PORT,
  fetch: api(db, () => source.ready()),
  idleTimeout: 0,
});
process.once('SIGTERM', () => stop.abort());
process.once('SIGINT', () => stop.abort());
try {
  await source.follow(stop.signal);
} finally {
  await server.stop(true);
  db.db.close();
  lease.close();
}
