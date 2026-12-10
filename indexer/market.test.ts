import { expect, test } from 'bun:test';
import rows from './fixtures/marketplace.json';
import { decodeMarketEvent, marketProgram } from './market-events';
import { Store } from './store';
import { api } from './api';
import type { Fact } from './decode';
import type { Listing, Offer, Page, Sale, PriceHistory, Snapshot, WalletActivity } from './model';
import { decodeTransaction } from './decode';

function trace(row: (typeof rows)[number]) {
  return {
    transaction: {
      signatures: [row.signature],
      message: {
        accountKeys: [marketProgram],
        instructions: [{ programIdIndex: 0, accounts: [], data: row.ix }],
      },
    },
    meta: {
      err: null,
      innerInstructions: [],
      logMessages: [
        `Program ${marketProgram} invoke [1]`,
        ...row.logs.map((b) => 'Program data: ' + b),
        `Program ${marketProgram} success`,
      ],
    },
  };
}
test('recorded market events project fills, references, wallet activity, pagination, expiry and rollback', async () => {
  const db = new Store(':memory:', 'local', 1);
  const serve = api(db, () => true);
  const query = async <T>(path: string) =>
    ((await serve(new Request('http://local/v1/' + path)).json()) as Snapshot<T>).data;
  let slot = 0;
  function apply(txs: ({ signature: string } & ({ facts: Fact[] } | { raw: unknown }))[], blockTime = 1) {
    const parent = { slot, hash: String(slot) };
    slot++;
    db.apply({ slot, hash: String(slot), parent, transactions: txs, blockTime });
  }
  function play(i: number) {
    const r = rows[i];
    apply([{ signature: r.signature, raw: trace(r) }]);
  }
  const list = decodeMarketEvent(Buffer.from(rows[1].logs[0], 'base64'));
  if (list.kind !== 'Listed') throw Error('Expected recorded listing');
  play(0);
  apply([
    {
      signature: 'registry',
      facts: [
        {
          kind: 'machine',
          event: {
            kind: 'PoolCreated',
            pool: 'pool',
            pool_id: '1',
            admin: list.seller,
            quote_signer: list.seller,
            treasury: list.seller,
            currency_mint: list.mint,
            decimals: 9,
            ticket_price: '100',
            weights: [1, 0, 0, 0],
            buyback_bps: 0,
            timeout_slots: '1',
            version: '1',
            paused: false,
          },
        },
        {
          kind: 'machine',
          event: {
            kind: 'PrizeRegistered',
            pool: 'pool',
            prize: 'registry',
            asset: list.asset,
            admin: list.seller,
            tier: 0,
            position: 0,
            declared_value: '500',
            version: '2',
          },
        },
      ],
    },
  ]);
  play(1);
  play(2);
  const cursor = db.cursor();
  const path = 'listings?collection=' + list.collection + '&tier=pool:0';
  expect((await query<Page<Listing>>(path)).items.map((x) => x.price)).toEqual(['110000']);
  expect((await query<Listing>('floor?mint=' + list.mint)).id).toBe(list.order);
  const history = (field: string, id: string) =>
    query<PriceHistory>('price-history/' + field + '/' + id + '?mint=' + list.mint);
  expect((await history('design', list.design)).references).toEqual([
    { kind: 'declared-value', mint: list.mint, asset: list.asset, amount: '500' },
  ]);
  apply([], Number(list.expiry));
  expect((await query<Page<Listing>>(path)).items).toHaveLength(0);
  db.rollback(--slot);
  expect((await query<Page<Listing>>(path)).items).toHaveLength(1);
  play(3);
  expect((await query<Page<Listing>>(path)).items).toHaveLength(0);
  play(4);
  play(5);
  play(6);
  play(7);
  const sale = (await query<Page<Sale>>('sales?asset=' + list.asset)).items[0];
  expect([sale.price, sale.fee, sale.royalty]).toEqual(['100003', '2500', '5000']);
  expect((await history('coin', list.asset)).references).toEqual([]);
  expect((await history('coin', list.asset)).sales.items[0].signature).toBe(rows[7].signature);
  play(8);
  const offer = (await query<Page<Offer>>('offers')).items[0];
  expect(offer.asset).toBeTruthy();
  play(9);
  expect((await query<Offer>('offers/' + offer.id)).status).toBe('filled');
  for (let i = 10; i < rows.length; i++) play(i);
  const chart = await history('design', list.design);
  expect(chart.sales.items).toHaveLength(2);
  const sales = await query<Page<Sale>>('sales?limit=1');
  expect(sales.next).toBe(sales.items[0].id);
  expect((await query<Page<Sale>>('sales?limit=1&after=' + sales.next)).items[0].id).not.toBe(sales.next);
  const activity = await query<Page<WalletActivity>>('users/' + sale.buyer + '/activity');
  expect(activity.items.map((x) => x.kind)).toContain('OfferCancelled');
  expect(db.changesSince(cursor)?.some((x) => x.keys.sale?.length)).toBe(true);
  expect(serve(new Request('http://x/v1/floor')).status).toBe(400);
  expect(serve(new Request('http://x/v1/price-history/coin/' + list.asset)).status).toBe(400);
  db.db.close();
});
test('transaction decoder rejects a missing sale and discards failed market calls', () => {
  const raw = trace(rows[9]);
  raw.meta.logMessages.splice(-2, 1);
  expect(() => decodeTransaction(raw)).toThrow('Incomplete marketplace events');
  raw.meta.logMessages[raw.meta.logMessages.length - 1] = 'Program ' + marketProgram + ' failed: test';
  expect(decodeTransaction(raw)).toEqual([]);
});
