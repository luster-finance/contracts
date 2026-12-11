import assert from 'node:assert/strict';
import { type Connection, type PublicKey, SystemProgram } from '@solana/web3.js';
import type { Listing, Offer, Page, PriceHistory, WalletActivity } from '../../indexer/model';
import { waitForSnapshot } from './indexer';

export async function checkListing(
  order: PublicKey,
  asset: PublicKey,
  seller: PublicKey,
  status: Listing['status'],
  price = '100003',
) {
  const listing = await waitForSnapshot<Listing>(
    '/listings/' + order,
    (row) => row.status === status && row.price === price,
  );
  assert.deepEqual(
    [listing.id, listing.asset, listing.seller, listing.price],
    [order.toBase58(), asset.toBase58(), seller.toBase58(), price],
  );
}

export async function checkSale(
  c: Connection,
  signature: string,
  asset: PublicKey,
  buyer: PublicKey,
  seller: PublicKey,
  mint = SystemProgram.programId,
) {
  const sale = await c.getTransaction(signature, {
    commitment: 'confirmed',
    maxSupportedTransactionVersion: 0,
  });
  assert.ok(sale?.meta && !sale.meta.err);
  const chart = await waitForSnapshot<PriceHistory>(
    '/price-history/coin/' + asset + '?mint=' + mint,
    (_, slot) => slot >= sale.slot,
  );
  assert.deepEqual(
    chart.sales.items.map((s) => [s.signature, s.buyer, s.seller, s.price, s.fee, s.royalty]),
    [[signature, buyer.toBase58(), seller.toBase58(), '100003', '2500', '5000']],
  );
}

export async function checkOffer(
  order: PublicKey,
  buyer: PublicKey,
  status: Offer['status'],
  signature: string,
  kind: WalletActivity['kind'],
) {
  const offer = await waitForSnapshot<Offer>('/offers/' + order, (row) => row.status === status);
  assert.equal(offer.buyer, buyer.toBase58());
  await waitForSnapshot<Page<WalletActivity>>('/users/' + buyer + '/activity?limit=100', (page) =>
    page.items.some(
      (item) => item.signature === signature && item.order === order.toBase58() && item.kind === kind,
    ),
  );
}
