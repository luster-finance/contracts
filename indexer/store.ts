import { Database } from 'bun:sqlite';
import type { Entities, Head, Kind, Page, StreamChange } from './model';
import { expireOrders } from './market';
import { project } from './project';
import { decodeTransaction, type Fact } from './decode';

export type Block = Head & {
  blockTime?: number | null;
  parent: Head;
  transactions: ({ signature: string } & ({ facts: Fact[] } | { raw: unknown }))[];
};
type Row = { id: string; body: string };
type Filter = 'pool' | 'buyer' | 'owner' | 'randomness' | 'sequence';
export class Store {
  readonly db: Database;
  readonly notifications = new EventTarget();
  private changes = new Map<Kind, Set<string>>();
  constructor(
    path: string,
    genesis: string,
    public readonly start: number,
  ) {
    this.db = new Database(path, { create: true, strict: true });
    const columns = this.db.query<{ name: string }, []>("SELECT name FROM pragma_table_info('config')").all();
    if (columns.length && columns.map((c) => c.name).join(',') !== 'genesis,start') {
      this.db.close();
      throw Error(
        'Incompatible index database. Set INDEXER_DB to a fresh path and replay from initialization.',
      );
    }
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS config(genesis TEXT NOT NULL, start INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS blocks(slot INTEGER PRIMARY KEY, hash TEXT NOT NULL, finalized INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS entities(kind TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,
        pool TEXT AS (json_extract(body,'$.pool')), buyer TEXT AS (json_extract(body,'$.buyer')),
        owner TEXT AS (json_extract(body,'$.owner')), randomness TEXT AS (json_extract(body,'$.randomness')),
        sequence INTEGER AS (json_extract(body,'$.sequence')), recent INTEGER AS (json_extract(body,'$.requestSlot')),
        PRIMARY KEY(kind,id));
      CREATE INDEX IF NOT EXISTS by_pool ON entities(kind,pool,id);
      CREATE INDEX IF NOT EXISTS by_sequence ON entities(kind,pool,sequence);
      CREATE INDEX IF NOT EXISTS pending_fifo ON entities(pool,sequence)
        WHERE kind='draw' AND json_extract(body,'$.status') IN ('pending','fulfilled');
      CREATE INDEX IF NOT EXISTS by_buyer ON entities(kind,buyer,id);
      CREATE INDEX IF NOT EXISTS by_owner ON entities(kind,owner,id);
      CREATE INDEX IF NOT EXISTS by_oracle ON entities(kind,randomness);
      CREATE INDEX IF NOT EXISTS by_position ON entities(json_extract(body,'$.tier'),json_extract(body,'$.serial')) WHERE kind='prize' AND json_extract(body,'$.available')=1;
      CREATE INDEX IF NOT EXISTS by_recent ON entities(kind,recent DESC,id);
      CREATE INDEX IF NOT EXISTS orders_expiry ON entities(kind,CAST(json_extract(body,'$.expiry') AS INTEGER)) WHERE json_extract(body,'$.status')='open';
      CREATE INDEX IF NOT EXISTS market_asset ON entities(kind,json_extract(body,'$.asset'),id);
      CREATE INDEX IF NOT EXISTS market_collection ON entities(kind,json_extract(body,'$.collection'),json_extract(body,'$.mint'),id);
      CREATE INDEX IF NOT EXISTS market_design ON entities(kind,json_extract(body,'$.design'),id);
      CREATE INDEX IF NOT EXISTS market_seller ON entities(kind,json_extract(body,'$.seller'),id);
      CREATE TABLE IF NOT EXISTS undo(slot INTEGER,kind TEXT,id TEXT,body TEXT,PRIMARY KEY(slot,kind,id));
      CREATE TABLE IF NOT EXISTS feed(cursor INTEGER PRIMARY KEY AUTOINCREMENT,slot INTEGER,action TEXT,payload TEXT);
    `);
    this.db
      .transaction(() => {
        const config = this.db.query<{ genesis: string; start: number }, []>('SELECT * FROM config').get();
        if (!config) this.db.query('INSERT INTO config VALUES(?,?)').run(genesis, start);
        else if (config.genesis !== genesis || config.start !== start)
          throw Error('Database network or start slot differs');
        // Each open starts a feed generation above any cursor an earlier process or backup could have issued.
        const generation = Math.max(this.cursor() + 1, Date.now());
        this.db.query("INSERT INTO feed VALUES(?,?,'reset','{}')").run(generation, this.head()?.slot ?? 0);
        this.db.query('DELETE FROM feed WHERE cursor<?').run(generation);
      })
      .immediate();
  }
  head(finalized = false): Head | null {
    return this.db
      .query<Head, [number]>('SELECT slot,hash FROM blocks WHERE finalized>=? ORDER BY slot DESC LIMIT 1')
      .get(Number(finalized));
  }
  cursor() {
    return this.db.query<{ n: number }, []>('SELECT coalesce(max(cursor),0) n FROM feed').get()!.n;
  }
  get<K extends Kind>(kind: K, id: string): Entities[K] | null {
    const row = this.db
      .query<Row, [string, string]>('SELECT body,id FROM entities WHERE kind=? AND id=?')
      .get(kind, id);
    return row ? JSON.parse(row.body) : null;
  }
  require<K extends Kind>(kind: K, id: string): Entities[K] {
    const item = this.get(kind, id);
    if (!item) throw Error('Missing ' + kind + ' ' + id + ' in history');
    return item;
  }
  lookup<K extends Kind>(kind: K, field: Filter, value: string | number, pool?: string): Entities[K] | null {
    const sql =
      'SELECT id,body FROM entities WHERE kind=? AND ' +
      field +
      '=?' +
      (pool ? ' AND pool=?' : '') +
      ' LIMIT 1';
    const row = this.db.query<Row, (string | number)[]>(sql).get(kind, value, ...(pool ? [pool] : []));
    return row ? JSON.parse(row.body) : null;
  }
  page<K extends Kind>(
    kind: K,
    limit: number,
    after: string,
    filter?: { field: 'pool' | 'owner' | 'buyer'; value: string; available?: boolean },
  ): Page<Entities[K]> {
    const sql =
      'SELECT id,body FROM entities WHERE kind=? AND id>?' +
      (filter ? ' AND ' + filter.field + '=?' : '') +
      (filter?.available ? " AND json_extract(body,'$.available')=1" : '') +
      ' ORDER BY id LIMIT ?';
    const rows = this.db
      .query<Row, (string | number)[]>(sql)
      .all(kind, after, ...(filter ? [filter.value] : []), limit + 1);
    const items = rows.slice(0, limit).map((r) => JSON.parse(r.body));
    return { items, next: rows.length > limit ? rows[limit - 1].id : null };
  }
  pendingDraws(pool: string) {
    return this.db
      .query<Row, [string]>(
        "SELECT id,body FROM entities INDEXED BY pending_fifo WHERE kind='draw' AND json_extract(body,'$.status') IN ('pending','fulfilled') AND pool=? ORDER BY sequence",
      )
      .all(pool)
      .map((row) => JSON.parse(row.body) as Entities['draw']);
  }
  available(tier: string) {
    return this.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM entities WHERE kind='prize' AND json_extract(body,'$.available')=1 AND json_extract(body,'$.tier')=? ORDER BY json_extract(body,'$.serial')",
      )
      .all(tier);
  }
  recent(limit: number) {
    return this.db
      .query<Row, [number]>(
        "SELECT id,body FROM entities WHERE kind='draw' ORDER BY recent DESC,rowid DESC LIMIT ?",
      )
      .all(limit)
      .map((r) => JSON.parse(r.body) as Entities['draw']);
  }
  put<K extends Kind>(slot: number, kind: K, item: Entities[K]) {
    const prev = this.get(kind, item.id);
    const body = JSON.stringify(item);
    if (prev && JSON.stringify(prev) === body) return;
    this.db
      .query('INSERT OR IGNORE INTO undo(slot,kind,id,body) VALUES(?,?,?,?)')
      .run(slot, kind, item.id, prev ? JSON.stringify(prev) : null);
    this.db
      .query(
        'INSERT INTO entities(kind,id,body) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body',
      )
      .run(kind, item.id, body);
    if (!this.changes.has(kind)) this.changes.set(kind, new Set());
    this.changes.get(kind)!.add(item.id);
  }
  private emit(slot: number, action: StreamChange['action']) {
    const keys = Object.fromEntries([...this.changes].map(([kind, ids]) => [kind, [...ids]]));
    const result = this.db
      .query('INSERT INTO feed(slot,action,payload) VALUES(?,?,?)')
      .run(slot, action, JSON.stringify(keys));
    this.db.query('DELETE FROM feed WHERE cursor<=?').run(Number(result.lastInsertRowid) - 10000);
  }
  apply(block: Block) {
    this.db
      .transaction(() => {
        this.changes.clear();
        const head = this.head();
        if (head?.slot === block.slot && head.hash === block.hash) return;
        if (
          block.slot < this.start ||
          block.slot <= block.parent.slot ||
          (head
            ? head.slot !== block.parent.slot || head.hash !== block.parent.hash
            : block.parent.slot >= this.start)
        )
          throw Error('Block does not extend indexed history');
        this.db.query('INSERT INTO blocks(slot,hash) VALUES(?,?)').run(block.slot, block.hash);
        for (const [txIndex, tx] of block.transactions.entries()) {
          const facts =
            'facts' in tx
              ? tx.facts
              : decodeTransaction(tx.raw, {
                  prize: (id) => !!id && !!this.get('prize', id),
                  randomness: (id) => !!id && !!this.lookup('draw', 'randomness', id),
                });
          for (const [i, fact] of facts.entries()) {
            const position = [block.slot, txIndex, i].map((n) => String(n).padStart(16, '0')).join('.');
            project(this, block.slot, tx.signature, fact, position);
          }
        }
        if (block.blockTime != null) expireOrders(this, block.slot, block.blockTime);
        if (this.changes.size) this.emit(block.slot, 'update');
      })
      .immediate();
    if (this.changes.size) this.notifications.dispatchEvent(new Event('commit'));
  }
  finalize(head: Head) {
    this.db
      .transaction(() => {
        const result = this.db
          .query('UPDATE blocks SET finalized=1 WHERE slot=? AND hash=?')
          .run(head.slot, head.hash);
        if (!result.changes) throw Error('Finalized block differs from confirmed history');
        this.db.query('DELETE FROM undo WHERE slot<=?').run(head.slot);
        this.db.query('DELETE FROM blocks WHERE slot<?').run(head.slot);
      })
      .immediate();
  }
  rollback(slot: number) {
    this.db
      .transaction(() => {
        const final = this.head(true);
        if (final && slot < final.slot) throw Error('Cannot revert finalized block');
        this.changes.clear();
        for (const row of this.db
          .query<{ kind: Kind; id: string; body: string | null }, [number]>(
            'SELECT kind,id,body FROM undo WHERE slot>? ORDER BY slot DESC',
          )
          .all(slot)) {
          if (row.body === null)
            this.db.query('DELETE FROM entities WHERE kind=? AND id=?').run(row.kind, row.id);
          else
            this.db.query('UPDATE entities SET body=? WHERE kind=? AND id=?').run(row.body, row.kind, row.id);
        }
        this.db.query('DELETE FROM undo WHERE slot>?').run(slot);
        this.db.query('DELETE FROM blocks WHERE slot>?').run(slot);
        this.emit(slot, 'rollback');
      })
      .immediate();
    this.notifications.dispatchEvent(new Event('commit'));
  }
  changesSince(after: number): StreamChange[] | null {
    const first = this.db.query<{ n: number | null }, []>('SELECT min(cursor) n FROM feed').get()!.n;
    if (after > this.cursor() || (first !== null && after < first - 1)) return null;
    const rows = this.db
      .query<
        { cursor: number; slot: number; action: StreamChange['action'] | 'reset'; payload: string },
        [number]
      >('SELECT * FROM feed WHERE cursor>? ORDER BY cursor LIMIT 100')
      .all(after);
    if (rows.some((r) => r.action === 'reset')) return null;
    return rows.map((r) => ({
      cursor: r.cursor,
      slot: r.slot,
      action: r.action as StreamChange['action'],
      keys: JSON.parse(r.payload),
    }));
  }
}
