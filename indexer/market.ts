import type { Store } from './store';
import type { MarketEvent } from './market-events';
import type { Entities, Page, PriceHistory } from './model';

export const nativeMint = '11111111111111111111111111111111';
const configId = 'market';

export function projectMarket(db: Store, slot: number, signature: string, id: string, e: MarketEvent) {
  const kind = e.kind;
  if (e.kind === 'ConfigUpdated') {
    db.put(slot, 'market', { id: configId, ...e });
    return;
  }
  const activity = { id, slot, signature, kind, order: e.order };
  function record(buyer: string | null, seller: string | null, asset: string | null) {
    for (const wallet of [buyer, seller]) if (wallet) db.put(slot, 'user', { id: wallet });
    db.put(slot, 'activity', { ...activity, buyer, seller, asset });
  }
  switch (e.kind) {
    case 'Listed':
    case 'ListingUpdated': {
      const p = db.get('prize', e.asset);
      db.put(slot, 'listing', { ...e, id: e.order, tier: p?.tier ?? null, status: 'open' });
      db.put(slot, 'identity', { id: e.asset, design: e.design, collection: e.collection });
      record(null, e.seller, e.asset);
      break;
    }
    case 'Delisted':
      db.put(slot, 'listing', {
        ...db.require('listing', e.order),
        status: e.expired ? 'expired' : 'cancelled',
      });
      record(null, e.seller, e.asset);
      break;
    case 'OfferMade': {
      const identity = db.get('identity', e.target);
      db.put(slot, 'offer', {
        ...e,
        id: e.order,
        asset: e.collectionBid ? null : e.target,
        collection: e.collectionBid ? e.target : (identity?.collection ?? null),
        status: 'open',
      });
      record(e.buyer, null, e.collectionBid ? null : e.target);
      break;
    }
    case 'OfferCancelled': {
      const offer = db.require('offer', e.order);
      db.put(slot, 'offer', { ...offer, status: e.expired ? 'expired' : 'cancelled' });
      record(e.buyer, null, offer.asset);
      break;
    }
    case 'OfferAccepted':
      db.put(slot, 'offer', { ...db.require('offer', e.order), status: 'filled' });
      record(e.buyer, e.seller, e.asset);
      break;
    case 'Sold': {
      const listing = db.get('listing', e.order);
      if (listing) db.put(slot, 'listing', { ...listing, status: 'filled' });
      db.put(slot, 'sale', { ...e, id, signature, slot, tier: db.get('prize', e.asset)?.tier ?? null });
      db.put(slot, 'identity', { id: e.asset, design: e.design, collection: e.collection });
      record(e.buyer, e.seller, e.asset);
      break;
    }
  }
}
export function expireOrders(db: Store, slot: number, time: number) {
  for (const kind of ['listing', 'offer'] as const) {
    const rows = db.db
      .query<{ id: string }, [string, number]>(
        "SELECT id FROM entities WHERE kind=? AND json_extract(body,'$.status')='open' AND CAST(json_extract(body,'$.expiry') AS INTEGER)<=?",
      )
      .all(kind, time);
    for (const { id } of rows) db.put(slot, kind, { ...db.require(kind, id), status: 'expired' });
  }
}

type QueryKind = 'listing' | 'offer' | 'sale' | 'activity';
export type Filters = Partial<Record<'asset' | 'collection' | 'tier' | 'mint' | 'design' | 'wallet', string>>;
function conditions(db: Store, kind: QueryKind, filters: Filters) {
  const where = ['kind=?'],
    args: (string | number)[] = [kind];
  for (const field of ['asset', 'collection', 'tier', 'mint', 'design', 'wallet'] as const) {
    const v = filters[field];
    if (v === undefined) continue;
    if (field === 'wallet') {
      where.push("(buyer=? OR json_extract(body,'$.seller')=?)");
      args.push(v, v);
    } else {
      where.push(`json_extract(body,'$.${field}')=?`);
      args.push(v);
    }
  }
  if (kind === 'listing' || kind === 'offer') {
    const market = db.get('market', configId);
    where.push("json_extract(body,'$.status')='open'");
    if (!market || market.paused) where.push('0');
    else {
      const mints = [nativeMint, ...market.paymentMints];
      where.push("json_extract(body,'$.mint') IN (" + mints.map(() => '?').join(',') + ')');
      args.push(...mints);
    }
  }
  return { where: where.join(' AND '), args };
}
export function marketPage<K extends QueryKind>(
  db: Store,
  kind: K,
  filters: Filters,
  limit: number,
  after: string,
): Page<Entities[K]> {
  const q = conditions(db, kind, filters);
  const rows = db.db
    .query<{ id: string; body: string }, (number | string)[]>(
      'SELECT id,body FROM entities WHERE ' + q.where + ' AND id>? ORDER BY id LIMIT ?',
    )
    .all(...q.args, after, limit + 1);
  return {
    items: rows.slice(0, limit).map((r) => JSON.parse(r.body)),
    next: rows.length > limit ? rows[limit - 1].id : null,
  };
}
export function floor(db: Store, filters: Filters) {
  const q = conditions(db, 'listing', filters);
  const row = db.db
    .query<{ body: string }, (number | string)[]>(
      'SELECT body FROM entities WHERE ' +
        q.where +
        " ORDER BY length(json_extract(body,'$.price')),json_extract(body,'$.price'),id LIMIT 1",
    )
    .get(...q.args);
  return row ? (JSON.parse(row.body) as Entities['listing']) : null;
}
export function history(
  db: Store,
  field: 'asset' | 'design',
  key: string,
  mint: string,
  limit: number,
  after: string,
): PriceHistory {
  const filters = { [field]: key, mint };
  const sales = marketPage(db, 'sale', filters, limit, after);
  const references: PriceHistory['references'] = [];
  if (!sales.items.length && (!after || !marketPage(db, 'sale', filters, 1, '').items.length)) {
    const rows = db.db
      .query<{ asset: string; value: string }, string[]>(`
      SELECT p.id asset,json_extract(p.body,'$.declaredValue') value FROM entities p
      JOIN entities pool ON pool.kind='pool' AND pool.id=p.pool
      WHERE p.kind='prize' AND json_extract(p.body,'$.declaredValue') IS NOT NULL
      AND json_extract(pool.body,'$.ticket.mint')=? AND ${field === 'asset' ? 'p.id=?' : "p.id IN (SELECT id FROM entities WHERE kind='identity' AND json_extract(body,'$.design')=?)"}
      AND p.id>? ORDER BY p.id LIMIT ?`)
      .all(mint, key, after, String(limit + 1));
    references.push(
      ...rows
        .slice(0, limit)
        .map((r) => ({ kind: 'declared-value' as const, asset: r.asset, mint, amount: r.value })),
    );
    return { sales, references, nextReference: rows.length > limit ? rows[limit - 1].asset : null };
  }
  return { sales, references, nextReference: null };
}
