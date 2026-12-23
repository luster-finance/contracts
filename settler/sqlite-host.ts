import { Database } from 'bun:sqlite';
import type { SqlStorageHost } from './store';

/** Run the pool store on a local SQLite file, for tests and for the slot measurement. */
export function openSqliteHost(path = ':memory:'): SqlStorageHost {
  const db = new Database(path);
  // A restarted worker opens the file while the previous one finishes its last write.
  db.run('PRAGMA busy_timeout = 5000');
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
