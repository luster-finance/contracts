/** The settlement worker's Service Binding interface. All times are Unix seconds. */

export type StopReason =
  /** A settlement landed 73 or more slots after its purchase. */
  | 'late'
  /** A purchase missed its deadline and was refunded. */
  | 'refunded'
  /** The fee payer cannot cover another purchase. */
  | 'funds'
  /** A transaction of an accepted purchase failed too often. */
  | 'limit';

export type Stop = { state: 'stopped'; since: number; reason: StopReason };

/** The worker cannot answer, or refuses the arguments. Do not sign a quote. */
export type Unknown = { state: 'unavailable' };

export type ReserveInput = {
  /** Address of the pool in base58. */
  pool: string;
  /**
   * Identifies one purchase: the first 16 bytes of the digest of its ticket address, as 32 lowercase
   * hexadecimal digits. Different quotes of one buyer for one ticket share a reservation. A repeated call with the same ID keeps one reservation and its later expiry. */
  requestId: string;
  /** When the quote expires. At most 120 seconds from now. */
  expiresAt: number;
};

export interface SettlerApi {
  /** Whether new purchases are accepted. It creates no reservation. */
  status(pool: string): Promise<{ state: 'open' } | Stop | Unknown>;
  /**
   * Reserve settlement for one purchase before its quote is signed. An unused reservation ends 30 seconds
   * after `expiresAt`. Sign the quote only when the result is `reserved`.
   */
  reserve(input: ReserveInput): Promise<{ state: 'reserved'; expiresAt: number } | Stop | Unknown>;
}
