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
  refunded?: number;
  issuedMask?: number;
  paidConfig?: { quoteSigner: string; treasury: string };
  id: string;
  version: 'v2' | 'v3' | 'weighted';
  capacity: number;
  seeded: number;
  requested: number;
  settled: number;
  remaining: number;
  open: boolean;
  ticket: Payment | null;
};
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
  claim?: { recipient: string; payment: Payment; refunded: boolean };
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
export type Entities = {
  pool: Pool;
  tier: Tier;
  prize: Prize;
  draw: Draw;
  buyback: Redemption;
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
