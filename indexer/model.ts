import type { EcvrfAdmission, EcvrfCandidate, EcvrfDelivery } from '../client/gacha.mjs';
import type { MarketEvent } from './market-events';
// Decimal token amounts and randomness stay lossless across JSON clients.
export type Payment = { mint: string; amount: string };
export type MachineConfig = {
  number: string;
  admin: string;
  quoteSigner: string;
  treasury: string;
  decimals: number;
  oddsVersion: string;
  paused: boolean;
  timeoutSlots: string;
  buybackBps: number;
  withdrawn: string;
};
export type Pool = {
  config?: MachineConfig;
  ecvrf?: { deployment: string; publicKey: string };
  refunded?: number;
  id: string;
  kind: 'inventory' | 'weighted';
  capacity: number;
  seeded: number;
  requested: number;
  settled: number;
  remaining: number;
  open: boolean;
  ticket: Payment | null;
};
export type FixedEcvrfAdmission =
  | { open: true; reason: null }
  | { open: false; reason: 'unconfigured' | 'unsealed' | 'soldOut' | 'pending' };
export type PoolView = Pool & { ecvrfAdmission?: FixedEcvrfAdmission };
export type Tier = { id: string; pool: string; weight: number; remaining: number };
export type Prize = {
  id: string;
  pool: string;
  tier: string;
  serial: number;
  name: string | null;
  owner: string | null;
  available: boolean;
  registry?: string;
  declaredValue?: string;
};
export type Draw = {
  provider?: 'magicblock' | 'orao' | 'ecvrf';
  replayRule?: 'magicblock-1' | 'orao-1' | 'ecvrf-1';
  ecvrf?: { admission: EcvrfAdmission; candidates: EcvrfCandidate[]; settlement: EcvrfDelivery | null };
  queue?: string;
  root?: string;
  availableBefore?: string[];
  weights?: number[];
  selectionInventory?: string;
  seed?: string;
  id: string;
  pool: string;
  buyer: string;
  sequence: number;
  requestId: string;
  randomness: string | null;
  status: 'pending' | 'fulfilled' | 'settled' | 'refunded' | 'boughtBack';
  output: string | null;
  asset: string | null;
  oddsVersion?: string;
  deadlineSlot?: string;
  buybackAmount?: string;
  claim?: { recipient: string; payment: Payment; refunded: boolean; signature?: string; slot?: number };
  payment: Payment;
  requestSlot: number;
  updatedSlot: number;
  signature: string;
};
export type Redemption = {
  id: string;
  pool: string;
  buyer: string;
  draw: string;
  payment: Payment;
  slot: number;
};
export type User = { id: string };
type MarketData<K extends MarketEvent['kind']> = Extract<MarketEvent, { kind: K }>;
type OrderStatus = 'open' | 'expired' | 'cancelled' | 'filled';
export type Listing = MarketData<'Listed' | 'ListingUpdated'> & {
  id: string;
  tier: string | null;
  status: OrderStatus;
};
export type Offer = Omit<MarketData<'OfferMade'>, 'asset' | 'collection'> & {
  id: string;
  asset: string | null;
  collection: string | null;
  status: OrderStatus;
};
export type Sale = MarketData<'Sold'> & { id: string; slot: number; signature: string; tier: string | null };
export type WalletActivity = {
  id: string;
  slot: number;
  signature: string;
  kind: MarketEvent['kind'];
  order: string;
  buyer: string | null;
  seller: string | null;
  asset: string | null;
};
export type PriceHistory = {
  sales: Page<Sale>;
  references: { kind: 'declared-value'; asset: string; mint: string; amount: string }[];
  nextReference: string | null;
};
export type Entities = {
  market: MarketData<'ConfigUpdated'> & { id: string };
  identity: { id: string; collection: string; design: string };
  listing: Listing;
  offer: Offer;
  sale: Sale;
  activity: WalletActivity;
  pool: Pool;
  tier: Tier;
  prize: Prize;
  draw: Draw;
  buyback: Redemption & { signature?: string };
  refund: Redemption;
  user: User;
};
export type Kind = keyof Entities;
export type Head = { slot: number; hash: string };
export type StreamChange = {
  cursor: number;
  slot: number;
  action: 'update' | 'rollback';
  keys: Partial<Record<Kind, string[]>>;
};
export type Snapshot<T> = { head: Head | null; finalized: Head | null; cursor: number; data: T };
export type Page<T> = { items: T[]; next: string | null };

export type TierOdds = Tier & { numerator: number; denominator: number };
export type ResetEvent = { action: 'reset' };
