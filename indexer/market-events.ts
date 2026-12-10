import { Reader } from './events';
import idl from '../client/idl/marketplace.json';

export const marketProgram = idl.address;
const events = new Map(idl.events.map((e) => [Buffer.from(e.discriminator).toString('hex'), e.name]));
const instructions: Record<string, string[]> = {
  initialize: ['ConfigUpdated'],
  configure: ['ConfigUpdated'],
  list: ['Listed'],
  update_listing: ['ListingUpdated'],
  delist: ['Delisted'],
  buy: ['Sold'],
  make_offer: ['OfferMade'],
  cancel_offer: ['OfferCancelled'],
  accept_offer: ['OfferAccepted', 'Sold'],
};
export function expectedMarketEvents(bytes: Buffer) {
  const ix = idl.instructions.find((i) => Buffer.from(i.discriminator).equals(bytes.subarray(0, 8)));
  if (!ix || !instructions[ix.name]) throw Error('Unknown marketplace instruction');
  return instructions[ix.name];
}
function terms(r: Reader) {
  return {
    seller: r.pubkey(),
    asset: r.pubkey(),
    collection: r.pubkey(),
    design: r.pubkey(),
    mint: r.pubkey(),
    price: r.u64(),
    minProceeds: r.u64(),
    expiry: r.i64(),
  };
}
export function decodeMarketEvent(data: Buffer) {
  const r = new Reader(data);
  const kind = events.get(data.subarray(0, 8).toString('hex'));
  function read() {
    switch (kind) {
      case 'ConfigUpdated': {
        const admin = r.pubkey(),
          treasury = r.pubkey(),
          feeBps = r.u16(),
          paused = r.bool(),
          n = r.u32();
        if (n > 8) throw Error('Unexpected payment mint count');
        return {
          kind,
          admin,
          treasury,
          feeBps,
          paused,
          paymentMints: Array.from({ length: n }, () => r.pubkey()),
        } as const;
      }
      case 'Listed':
      case 'ListingUpdated':
        return { kind, order: r.pubkey(), ...terms(r) } as const;
      case 'Delisted':
        return { kind, order: r.pubkey(), seller: r.pubkey(), asset: r.pubkey(), expired: r.bool() } as const;
      case 'OfferMade':
        return {
          kind,
          order: r.pubkey(),
          buyer: r.pubkey(),
          target: r.pubkey(),
          collectionBid: r.bool(),
          mint: r.pubkey(),
          price: r.u64(),
          expiry: r.i64(),
          nonce: r.u64(),
        } as const;
      case 'OfferCancelled':
        return { kind, order: r.pubkey(), buyer: r.pubkey(), expired: r.bool() } as const;
      case 'OfferAccepted':
        return { kind, order: r.pubkey(), asset: r.pubkey(), buyer: r.pubkey(), seller: r.pubkey() } as const;
      case 'Sold':
        return {
          kind,
          order: r.pubkey(),
          asset: r.pubkey(),
          collection: r.pubkey(),
          design: r.pubkey(),
          seller: r.pubkey(),
          buyer: r.pubkey(),
          mint: r.pubkey(),
          price: r.u64(),
          fee: r.u64(),
          royalty: r.u64(),
          timestamp: r.i64(),
        } as const;
      default:
        throw Error('Unknown marketplace event');
    }
  }
  const event = read();
  r.finish();
  return event;
}
export type MarketEvent = ReturnType<typeof decodeMarketEvent>;
