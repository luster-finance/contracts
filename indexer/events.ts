// Anchor event layouts from LUS-42 inventory_draw IDL at 9fd5bfa.
import bs58 from 'bs58';

export class Reader {
  private offset = 8;
  constructor(private readonly data: Buffer) {}
  private take(n: number) {
    const at = this.offset;
    this.offset += n;
    if (this.offset > this.data.length) throw Error('Short event');
    return this.data.subarray(at, this.offset);
  }
  pubkey() {
    return bs58.encode(this.take(32));
  }
  u64() {
    return this.take(8).readBigUInt64LE().toString();
  }
  i64() {
    return this.take(8).readBigInt64LE().toString();
  }
  u128() {
    const b = this.take(16);
    return ((b.readBigUInt64LE(8) << 64n) | b.readBigUInt64LE(0)).toString();
  }
  u32() {
    return this.take(4).readUInt32LE();
  }
  u16() {
    return this.take(2).readUInt16LE();
  }
  u8() {
    return this.take(1)[0];
  }
  bool() {
    const n = this.u8();
    if (n > 1) throw Error('Invalid Borsh boolean');
    return n === 1;
  }
  bytes(n: number) {
    return this.take(n).toString('hex');
  }
  finish() {
    if (this.offset !== this.data.length) throw Error('Unexpected event suffix');
  }
}

export function decodeEvent(data: Buffer) {
  const r = new Reader(data);
  let event;
  switch (data.subarray(0, 8).toString('hex')) {
    case '6ad264104270369f':
      event = {
        kind: 'EcvrfConfigured' as const,
        pool: r.pubkey(),
        deployment: r.bytes(32),
        publicKey: r.bytes(32),
      };
      break;
    case 'b354d7c87e6208db':
      event = {
        kind: 'EcvrfBound' as const,
        receipt: r.pubkey(),
        deployment: r.bytes(32),
        publicKey: r.bytes(32),
        root: r.bytes(32),
        snapshot: r.bytes(32),
        masks: Array.from({ length: 4 }, () => r.u128()),
        weights: Array.from({ length: 4 }, () => r.u32()),
        quoteBinding: r.bytes(32),
        quoteDigest: r.bytes(32),
        acceptedSlot: r.u64(),
        timeout: r.u64(),
        proceeds: r.pubkey(),
        poolMint: r.pubkey(),
        poolPrice: r.u64(),
        quoteSigner: r.pubkey(),
      };
      break;
    case '0fe0d901582d8820':
      event = {
        kind: 'EcvrfDelivered' as const,
        receipt: r.pubkey(),
        asset: r.pubkey(),
        prize: r.pubkey(),
        tier: r.u8(),
        position: r.u8(),
        proof: r.bytes(80),
        output: r.bytes(64),
        commitment: r.bytes(32),
      };
      break;
    case 'ebdc9026d081b827':
      event = {
        kind: 'MagicDelivery' as const,
        randomness: r.pubkey(),
        receipt: r.pubkey(),
        output: r.bytes(32),
        accepted: r.bool(),
      };
      break;
    case '831d93338314c06c':
      event = {
        kind: 'MagicBound' as const,
        pool: r.pubkey(),
        receipt: r.pubkey(),
        queue: r.pubkey(),
        root: r.bytes(32),
        available: Array.from({ length: 4 }, () => r.u128()),
        weights: Array.from({ length: 4 }, () => r.u32()),
      };
      break;
    case '61ce2587008defce':
      event = {
        kind: 'MagicFixedSettled' as const,
        pool: r.pubkey(),
        receipt: r.pubkey(),
        asset: r.pubkey(),
        before: r.u128(),
        serial: r.u8(),
      };
      break;
    case '966d9d0a7c1826bd':
      event = {
        kind: 'BuybackExecuted' as const,
        pool: r.pubkey(),
        receipt: r.pubkey(),
        buyer: r.pubkey(),
        prize: r.pubkey(),
        asset: r.pubkey(),
        tier: r.u8(),
        position: r.u8(),
        declared_value: r.u64(),
        currency_mint: r.pubkey(),
        amount: r.u64(),
        version: r.u64(),
      };
      break;
    case '8a2450ef678adcde':
      event = {
        kind: 'DrawFulfilled' as const,
        pool: r.pubkey(),
        receipt: r.pubkey(),
        buyer: r.pubkey(),
        seed: r.bytes(32),
        randomness: r.pubkey(),
        odds_version: r.u64(),
        version: r.u64(),
        tier: r.u8(),
        position: r.u8(),
        prize: r.pubkey(),
        asset: r.pubkey(),
        declared_value: r.u64(),
        buyback_amount: r.u64(),
        available_before: Array.from({ length: 4 }, () => r.u128()),
      };
      break;
    case '7942d69a691efa42':
      event = {
        kind: 'DrawRefunded' as const,
        pool: r.pubkey(),
        receipt: r.pubkey(),
        buyer: r.pubkey(),
        randomness: r.pubkey(),
        seed: r.bytes(32),
        payment_mint: r.pubkey(),
        amount: r.u64(),
        deadline_slot: r.u64(),
      };
      break;
    case '3bacdb2a1c5e5d4b':
      event = {
        kind: 'DrawRequested' as const,
        pool: r.pubkey(),
        receipt: r.pubkey(),
        buyer: r.pubkey(),
        request_id: r.bytes(16),
        seed: r.bytes(32),
        randomness: r.pubkey(),
        version: r.u64(),
        payment_mint: r.pubkey(),
        amount: r.u64(),
        ticket_price: r.u64(),
        deadline_slot: r.u64(),
      };
      break;
    case 'ee5688fee5d93f50':
      event = {
        kind: 'PaymentClaimed' as const,
        pool: r.pubkey(),
        receipt: r.pubkey(),
        buyer: r.pubkey(),
        recipient: r.pubkey(),
        payment_mint: r.pubkey(),
        amount: r.u64(),
        refunded: r.bool(),
      };
      break;
    case 'ca2c295868dc9d52':
      event = {
        kind: 'PoolCreated' as const,
        pool: r.pubkey(),
        pool_id: r.u64(),
        admin: r.pubkey(),
        quote_signer: r.pubkey(),
        treasury: r.pubkey(),
        currency_mint: r.pubkey(),
        decimals: r.u8(),
        ticket_price: r.u64(),
        weights: Array.from({ length: 4 }, () => r.u32()),
        buyback_bps: r.u16(),
        timeout_slots: r.u64(),
        version: r.u64(),
        paused: r.bool(),
      };
      break;
    case 'da2bd2e77fd648f5':
      event = {
        kind: 'PoolUpdated' as const,
        pool: r.pubkey(),
        admin: r.pubkey(),
        quote_signer: r.pubkey(),
        treasury: r.pubkey(),
        weights: Array.from({ length: 4 }, () => r.u32()),
        buyback_bps: r.u16(),
        timeout_slots: r.u64(),
        version: r.u64(),
        paused: r.bool(),
      };
      break;
    case 'fb1653f799578a1e':
      event = {
        kind: 'PriceChanged' as const,
        pool: r.pubkey(),
        admin: r.pubkey(),
        currency_mint: r.pubkey(),
        old_price: r.u64(),
        ticket_price: r.u64(),
        version: r.u64(),
      };
      break;
    case '9ff5f28f6f1d34e1':
      event = {
        kind: 'PrizeRegistered' as const,
        pool: r.pubkey(),
        prize: r.pubkey(),
        asset: r.pubkey(),
        admin: r.pubkey(),
        tier: r.u8(),
        position: r.u8(),
        declared_value: r.u64(),
        version: r.u64(),
      };
      break;
    case '19ca1f18cb323adc':
      event = {
        kind: 'PrizeRemoved' as const,
        pool: r.pubkey(),
        prize: r.pubkey(),
        asset: r.pubkey(),
        admin: r.pubkey(),
        tier: r.u8(),
        position: r.u8(),
        declared_value: r.u64(),
        version: r.u64(),
      };
      break;
    case '8fb59da9579baa2e':
      event = {
        kind: 'TreasuryWithdrawn' as const,
        pool: r.pubkey(),
        admin: r.pubkey(),
        treasury: r.pubkey(),
        currency_mint: r.pubkey(),
        amount: r.u64(),
      };
      break;
    default:
      throw Error('Unknown inventory event ' + data.subarray(0, 8).toString('hex'));
  }
  r.finish();
  return event;
}
export type MachineEvent = ReturnType<typeof decodeEvent>;
