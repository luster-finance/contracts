import { digest } from '../client/inventory-draw.mjs';
import type { Store } from './store';
import type { MachineEvent } from './events';
import type { Pool } from './model';

export function projectMachine(
  db: Store,
  slot: number,
  signature: string,
  e: Exclude<MachineEvent, { kind: 'MagicDelivery' | 'MagicBound' | 'MagicFixedSettled' }>,
) {
  const id = e.pool;
  function weights(values: number[]) {
    values.forEach((weight, i) => {
      const tier = id + ':' + i;
      db.put(slot, 'tier', { id: tier, pool: id, weight, remaining: db.get('tier', tier)?.remaining ?? 0 });
    });
  }
  function save(pool: Pool) {
    const active = db
      .page('tier', 4, '', { field: 'pool', value: id })
      .items.some((t) => t.weight > 0 && t.remaining > 0);
    db.put(slot, 'pool', {
      ...pool,
      open: !pool.config!.paused && active && pool.requested === pool.settled + (pool.refunded ?? 0),
    });
  }
  if (e.kind === 'PoolCreated') {
    weights(e.weights);
    save({
      id,
      kind: 'weighted',
      capacity: 512,
      seeded: 0,
      requested: 0,
      settled: 0,
      remaining: 0,
      open: false,
      ticket: { mint: e.currency_mint, amount: e.ticket_price },
      config: {
        number: e.pool_id,
        admin: e.admin,
        quoteSigner: e.quote_signer,
        treasury: e.treasury,
        decimals: e.decimals,
        paused: e.paused,
        oddsVersion: e.version,
        timeoutSlots: e.timeout_slots,
        buybackBps: e.buyback_bps,
        withdrawn: '0',
      },
    });
    return;
  }
  const pool = db.require('pool', id),
    config = pool.config;
  if (!config) throw Error('Expected weighted pool');
  switch (e.kind) {
    case 'PoolUpdated':
      weights(e.weights);
      save({
        ...pool,
        config: {
          ...config,
          admin: e.admin,
          quoteSigner: e.quote_signer,
          treasury: e.treasury,
          oddsVersion: e.version,
          timeoutSlots: e.timeout_slots,
          buybackBps: e.buyback_bps,
          paused: e.paused,
        },
      });
      break;
    case 'PriceChanged':
      save({
        ...pool,
        ticket: { mint: e.currency_mint, amount: e.ticket_price },
        config: { ...config, oddsVersion: e.version },
      });
      break;
    case 'PrizeRegistered':
    case 'PrizeRemoved':
    case 'BuybackExecuted':
    case 'DrawFulfilled': {
      const tier = db.require('tier', id + ':' + e.tier);
      const available = e.kind === 'PrizeRegistered' || e.kind === 'BuybackExecuted';
      const prior = db.get('prize', e.asset);
      db.put(slot, 'prize', {
        id: e.asset,
        registry: e.prize,
        serial: e.position,
        name: prior?.name ?? null,
        owner: available ? id : e.kind === 'PrizeRemoved' ? e.admin : e.buyer,
        declaredValue: e.declared_value,
        pool: id,
        tier: tier.id,
        available,
      });
      const delta = Number(available) - Number(prior?.available ?? false);
      db.put(slot, 'tier', { ...tier, remaining: tier.remaining + delta });
      const added = Number(e.kind === 'PrizeRegistered');
      save({
        ...pool,
        remaining: pool.remaining + delta,
        seeded: pool.seeded + added,
        settled: pool.settled + Number(e.kind === 'DrawFulfilled'),
        config: { ...config, oddsVersion: e.version },
      });
      if (e.kind === 'DrawFulfilled') {
        const draw = db.require('draw', e.receipt);
        if (draw.asset && draw.asset !== e.asset)
          throw Error('Weighted VRF prediction differs from settlement');
        db.put(slot, 'draw', {
          ...draw,
          updatedSlot: slot,
          signature,
          asset: e.asset,
          status: 'settled',
          oddsVersion: e.odds_version,
          buybackAmount: e.buyback_amount,
        });
      }
      if (e.kind === 'BuybackExecuted') {
        db.put(slot, 'draw', {
          ...db.require('draw', e.receipt),
          status: 'boughtBack',
          updatedSlot: slot,
          signature,
        });
        db.put(slot, 'buyback', {
          id: e.receipt,
          pool: id,
          buyer: e.buyer,
          draw: e.receipt,
          slot,
          payment: { mint: e.currency_mint, amount: e.amount },
        });
      }
      break;
    }
    case 'DrawRequested':
      db.put(slot, 'user', { id: e.buyer });
      db.put(slot, 'draw', {
        id: e.receipt,
        pool: id,
        buyer: e.buyer,
        sequence: pool.requested,
        requestId: e.request_id,
        seed: e.seed,
        provider: 'orao',
        replayRule: 'orao-1',
        randomness: e.randomness,
        output: null,
        asset: null,
        status: 'pending',
        requestSlot: slot,
        updatedSlot: slot,
        signature,
        deadlineSlot: e.deadline_slot,
        oddsVersion: e.version,
        payment: { mint: e.payment_mint, amount: e.amount },
      });
      save({ ...pool, requested: pool.requested + 1 });
      break;
    case 'DrawRefunded': {
      const draw = db.require('draw', e.receipt);
      db.put(slot, 'draw', { ...draw, status: 'refunded', updatedSlot: slot, signature });
      db.put(slot, 'refund', {
        id: e.receipt,
        pool: id,
        buyer: e.buyer,
        draw: e.receipt,
        slot,
        payment: { mint: e.payment_mint, amount: e.amount },
      });
      save({ ...pool, refunded: (pool.refunded ?? 0) + 1 });
      break;
    }
    case 'PaymentClaimed': {
      const draw = db.require('draw', e.receipt);
      db.put(slot, 'draw', {
        ...draw,
        updatedSlot: slot,
        signature,
        claim: {
          recipient: e.recipient,
          refunded: e.refunded,
          payment: { mint: e.payment_mint, amount: e.amount },
        },
      });
      break;
    }
    case 'TreasuryWithdrawn':
      save({
        ...pool,
        config: { ...config, withdrawn: (BigInt(config.withdrawn) + BigInt(e.amount)).toString() },
      });
      break;
  }
}

// The machine locks registry and odds updates from request through resolution (LUS-42).
export function weightedWinner(db: Store, pool: string, hex: string): string | null {
  function sample(domain: string, n: number) {
    const bound = BigInt(n),
      threshold = (1n << 64n) % bound;
    let hash = digest('luster-machine/select', domain, Buffer.from(hex, 'hex'));
    for (;;) {
      for (let i = 0; i < 32; i += 8) {
        const value = hash.readBigUInt64LE(i);
        if (value >= threshold) return Number(value % bound);
      }
      if (hex.length !== 64) return null;
      hash = digest('luster-machine/magic-retry', hash);
    }
  }
  const active = db.page('tier', 4, '', { field: 'pool', value: pool }).items.filter((t) => t.remaining > 0);
  let roll = sample(
    'tier',
    active.reduce((n, t) => n + t.weight, 0),
  );
  if (roll === null) return null;
  for (const t of active) {
    if (roll < t.weight) {
      const prizes = db.available(t.id);
      if (prizes.length !== t.remaining) throw Error('Active prize registry differs from tier count');
      const rank = sample('position', prizes.length);
      return rank === null ? null : prizes[rank].id;
    }
    roll -= t.weight;
  }
  throw Error('No active tier');
}
