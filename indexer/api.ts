import { floor, history, marketPage, type Filters } from './market';
import type { Store } from './store';
import type { FixedEcvrfAdmission, Kind, Pool, PoolView, Snapshot } from './model';

const lists = {
  pools: 'pool',
  tiers: 'tier',
  prizes: 'prize',
  draws: 'draw',
  buybacks: 'buyback',
  refunds: 'refund',
  users: 'user',
} as const satisfies Record<string, Kind>;
const text = new TextEncoder();
const error = (status: number, message: string) =>
  Response.json({ error: message }, { status, headers: { 'Cache-Control': 'no-store' } });
function integer(value: string | null, fallback: number) {
  if (value === null) return fallback;
  const n = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(n) ? n : -1;
}
function fixedEcvrfAdmission(pool: Pool): FixedEcvrfAdmission {
  if (!pool.ecvrf) return { open: false, reason: 'unconfigured' };
  if (pool.seeded !== pool.capacity) return { open: false, reason: 'unsealed' };
  if (pool.remaining <= 0) return { open: false, reason: 'soldOut' };
  if (pool.requested - (pool.refunded ?? 0) !== pool.settled) return { open: false, reason: 'pending' };
  return { open: true, reason: null };
}
function poolView(pool: Pool): PoolView {
  return pool.kind === 'inventory' ? { ...pool, ecvrfAdmission: fixedEcvrfAdmission(pool) } : pool;
}
function stream(db: Store, after: number, ready: () => boolean) {
  let cursor = after,
    cancelled = false;
  let ping = 0;
  let wake: (() => void) | undefined;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (!cancelled) {
        if (!ready()) {
          controller.close();
          return;
        }
        const changes = db.changesSince(cursor);
        if (changes === null) {
          controller.enqueue(text.encode('event: reset\ndata: {}\n\n'));
          controller.close();
          return;
        }
        if (changes.length) {
          controller.enqueue(
            text.encode(
              changes
                .map(
                  (c) => 'id: ' + c.cursor + '\nevent: ' + c.action + '\ndata: ' + JSON.stringify(c) + '\n\n',
                )
                .join(''),
            ),
          );
          cursor = changes[changes.length - 1].cursor;
          return;
        }
        if (Date.now() - ping >= 10000) {
          ping = Date.now();
          controller.enqueue(text.encode(': keepalive\n\n'));
          return;
        }
        await new Promise<void>((resolve) => {
          function done() {
            clearTimeout(timeout);
            db.notifications.removeEventListener('commit', done);
            wake = undefined;
            resolve();
          }
          const timeout = setTimeout(done, 10000);
          wake = done;
          db.notifications.addEventListener('commit', done, { once: true });
        });
      }
    },
    cancel() {
      cancelled = true;
      wake?.();
    },
  });
  return new Response(body, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    },
  });
}
export function api(db: Store, ready: () => boolean) {
  return (req: Request) => {
    if (req.method !== 'GET') return error(405, 'GET required');
    const url = new URL(req.url);
    let parts: string[];
    try {
      parts = url.pathname.split('/').slice(1).map(decodeURIComponent);
    } catch {
      return error(400, 'Malformed path');
    }
    const [resource, id, sub] = parts;
    if (parts.length > 3) return error(404, 'Unknown route');
    if (resource === 'health')
      return Response.json(
        { ready: ready(), head: db.head(), finalized: db.head(true) },
        { status: ready() ? 200 : 503 },
      );
    if (!ready()) return error(503, 'Index catching up or disconnected');
    const limit = integer(url.searchParams.get('limit'), 50),
      after = url.searchParams.get('after') ?? '';
    if (limit < 1 || limit > 100 || after.length > 150) return error(400, 'Invalid pagination');
    if (resource === 'stream' && !id) {
      const cursor = integer(req.headers.get('Last-Event-ID') ?? url.searchParams.get('cursor'), db.cursor());
      return cursor < 0 ? error(400, 'Invalid cursor') : stream(db, cursor, ready);
    }
    function json<T>(data: T) {
      const result: Snapshot<T> = { head: db.head(), finalized: db.head(true), cursor: db.cursor(), data };
      return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
    }
    const filters: Filters = {};
    for (const field of ['asset', 'collection', 'tier', 'mint', 'design', 'wallet'] as const) {
      const value = url.searchParams.get(field);
      if (value !== null) filters[field] = value;
    }
    if (resource === 'floor' && !id)
      return filters.mint ? json(floor(db, filters)) : error(400, 'Specify a payment mint');
    if (resource === 'price-history' && (id === 'coin' || id === 'design') && sub)
      return filters.mint
        ? json(history(db, id === 'coin' ? 'asset' : 'design', sub, filters.mint, limit, after))
        : error(400, 'Specify a payment mint');
    if (resource === 'users' && id && sub === 'activity')
      return json(marketPage(db, 'activity', { wallet: id }, limit, after));
    if (resource === 'listings' || resource === 'offers' || resource === 'sales') {
      const k = resource === 'listings' ? 'listing' : resource === 'offers' ? 'offer' : 'sale';
      if (sub) return error(404, 'Unknown route');
      if (!id) return json(marketPage(db, k, filters, limit, after));
      const item = db.get(k, id);
      return item ? json(item) : error(404, 'Unknown entity');
    }
    if (resource === 'market' && !id) return json(db.get('market', 'market'));
    if (resource === 'recent-draws' && !id) return json(db.recent(limit));
    if (!Object.hasOwn(lists, resource)) return error(404, 'Unknown resource');
    const kind = lists[resource as keyof typeof lists];
    if (kind === 'pool' && (!id || !sub)) {
      if (id) {
        const pool = db.get('pool', id);
        return pool ? json(poolView(pool)) : error(404, 'Unknown entity');
      }
      const page = db.page('pool', limit, after);
      return json({ ...page, items: page.items.map(poolView) });
    }
    if (!id) return json(db.page(kind, limit, after));
    const entity = db.get(kind, id);
    if (!entity) return error(404, 'Unknown entity');
    if (!sub) return json(entity);
    if (kind === 'pool' && sub === 'odds') {
      const tiers = db.page('tier', 100, '', { field: 'pool', value: id }).items;
      const total = tiers.reduce((sum, t) => sum + (t.remaining ? t.weight : 0), 0);
      return json(tiers.map((t) => ({ ...t, numerator: t.remaining ? t.weight : 0, denominator: total })));
    }
    if (kind === 'pool' && sub === 'remaining-prizes')
      return json(db.page('prize', limit, after, { field: 'pool', value: id, available: true }));
    if (kind === 'pool' && (sub === 'tiers' || sub === 'prizes' || sub === 'draws'))
      return json(db.page(lists[sub], limit, after, { field: 'pool', value: id }));
    if (kind === 'user' && sub === 'inventory')
      return json(db.page('prize', limit, after, { field: 'owner', value: id }));
    if (kind === 'user' && sub === 'pulls')
      return json(db.page('draw', limit, after, { field: 'buyer', value: id }));
    return error(404, 'Unknown route');
  };
}
