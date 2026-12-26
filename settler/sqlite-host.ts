import { Database } from 'bun:sqlite';
import type { SqlStorageHost } from './store';

// The store has about 80 statements. With the default of 20, `query` compiles most of them again and again.
Database.MAX_QUERY_CACHE_SIZE = 200;

/** Run the pool store on SQLite in memory, for tests and for scripts/measure-returns.ts. */
export function openSqliteHost(): SqlStorageHost {
  const db = new Database(':memory:');
  return {
    sql: {
      exec: (query, ...bindings) => {
        const rows = db.query(query).all(...bindings);
        return { toArray: () => rows };
      },
    },
    transactionSync: (run) => db.transaction(run)(),
    async sync() {},
  };
}
