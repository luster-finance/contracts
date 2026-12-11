import { assetAddress, selectSerial } from '../client/inventory-draw.mjs';
import { projectMarket } from './market';
import { projectMachine, weightedWinner } from './machine';
import type { Store } from './store';
import type { Fact } from './decode';
import type { Draw, Pool } from './model';

function preview(db: Store, slot: number, pool: Pool) {
  let mask = 0n;
  for (const prize of db.page('prize', pool.capacity, '', { field: 'pool', value: pool.id }).items) {
    if (prize.available) mask |= 1n << BigInt(prize.serial - 1);
  }
  for (let seq = pool.settled; seq < pool.requested; seq++) {
    const draw = db.lookup('draw', 'sequence', seq, pool.id);
    if (draw?.status === 'settled' || draw?.status === 'refunded') continue;
    if (!draw?.output) break;
    const serial = selectSerial(Buffer.from(draw.output, 'hex'), mask);
    mask &= ~(1n << BigInt(serial - 1));
    if (!draw.asset)
      db.put(slot, 'draw', { ...draw, asset: assetAddress(serial).toBase58(), updatedSlot: slot });
  }
}
export function project(db: Store, slot: number, signature: string, f: Fact, position: string) {
  switch (f.kind) {
    case 'market':
      return projectMarket(db, slot, signature, position, f.event);
    case 'machine': {
      const e = f.event;
      if (e.kind === 'MagicDelivery') {
        if (e.accepted)
          project(
            db,
            slot,
            signature,
            { kind: 'fulfill', randomness: e.randomness, output: e.output },
            position,
          );
        return;
      }
      if (e.kind === 'MagicBound') {
        const draw = db.require('draw', e.receipt);
        db.put(slot, 'draw', {
          ...draw,
          provider: 'magicblock',
          replayRule: 'magicblock-1',
          queue: e.queue,
          root: e.root,
          availableBefore: e.available,
          weights: e.weights,
        });
        return;
      }
      if (e.kind === 'MagicFixedSettled') {
        project(db, slot, signature, { kind: 'settle', id: e.receipt, asset: e.asset }, position);
        db.put(slot, 'draw', { ...db.require('draw', e.receipt), selectionInventory: e.before });
        return;
      }
      if (e.kind === 'PaymentClaimed') {
        const draw = db.require('draw', e.receipt);
        const claim = {
          recipient: e.recipient,
          refunded: e.refunded,
          payment: { mint: e.payment_mint, amount: e.amount },
        };
        db.put(
          slot,
          'draw',
          draw.provider === 'magicblock'
            ? { ...draw, claim: { ...claim, signature, slot } }
            : { ...draw, signature, updatedSlot: slot, claim },
        );
        return;
      }
      if (e.kind !== 'PoolCreated' && db.get('pool', e.pool)?.kind === 'inventory') {
        const pool = db.require('pool', e.pool);
        if (e.kind === 'DrawRequested') {
          project(
            db,
            slot,
            signature,
            {
              kind: 'request',
              pool: e.pool,
              id: e.receipt,
              buyer: e.buyer,
              requestId: e.request_id,
              randomness: e.randomness,
              asset: null,
              payment: { mint: e.payment_mint, amount: e.amount },
            },
            position,
          );
          db.put(slot, 'draw', {
            ...db.require('draw', e.receipt),
            deadlineSlot: e.deadline_slot,
            seed: e.seed,
          });
        } else if (e.kind === 'DrawRefunded') {
          const draw = db.require('draw', e.receipt),
            refunded = (pool.refunded ?? 0) + 1;
          db.put(slot, 'draw', { ...draw, status: 'refunded', signature, updatedSlot: slot });
          db.put(slot, 'refund', {
            id: e.receipt,
            pool: e.pool,
            buyer: e.buyer,
            draw: e.receipt,
            slot,
            payment: draw.payment,
          });
          const updated = { ...pool, refunded, open: pool.requested - refunded < pool.capacity };
          db.put(slot, 'pool', updated);
          preview(db, slot, updated);
        }
        return;
      }
      return projectMachine(db, slot, signature, e);
    }
    case 'initialize': {
      db.put(slot, 'pool', {
        id: f.id,
        kind: 'inventory',
        capacity: 100,
        seeded: 0,
        requested: 0,
        settled: 0,
        remaining: 0,
        open: false,
        ticket: null,
      });
      db.put(slot, 'tier', { id: f.id + ':uniform', pool: f.id, weight: 1, remaining: 0 });
      break;
    }
    case 'seed': {
      const pool = db.require('pool', f.pool),
        tier = db.require('tier', f.pool + ':uniform');
      db.put(slot, 'prize', {
        id: f.asset,
        pool: f.pool,
        tier: tier.id,
        name: f.name,
        serial: f.serial,
        owner: f.pool,
        available: true,
      });
      db.put(slot, 'tier', { ...tier, remaining: tier.remaining + 1 });
      db.put(slot, 'pool', {
        ...pool,
        seeded: pool.seeded + 1,
        remaining: pool.remaining + 1,
        open: f.serial === pool.capacity,
      });
      break;
    }
    case 'request': {
      const pool = db.require('pool', f.pool);
      const draw: Draw = {
        id: f.id,
        buyer: f.buyer,
        pool: f.pool,
        sequence: pool.requested,
        requestId: f.requestId,
        provider: 'orao',
        replayRule: 'orao-1',
        randomness: f.randomness,
        output: null,
        payment: f.payment,
        status: 'pending',
        asset: f.asset,
        requestSlot: slot,
        updatedSlot: slot,
        signature,
      };
      db.put(slot, 'user', { id: f.buyer });
      db.put(slot, 'draw', draw);
      db.put(slot, 'pool', {
        ...pool,
        requested: pool.requested + 1,
        open: pool.requested + 1 - (pool.refunded ?? 0) < pool.capacity,
      });
      break;
    }
    case 'fulfill': {
      const draw = db.lookup('draw', 'randomness', f.randomness);
      if (!draw || draw.status !== 'pending') return;
      db.put(slot, 'draw', { ...draw, status: 'fulfilled', output: f.output, signature, updatedSlot: slot });
      const pool = db.require('pool', draw.pool);
      if (pool.kind === 'inventory') preview(db, slot, pool);
      else if (pool.kind === 'weighted')
        db.put(slot, 'draw', {
          ...db.require('draw', draw.id),
          asset: weightedWinner(db, pool.id, f.output),
        });
      break;
    }
    case 'settle': {
      const draw = db.require('draw', f.id),
        prize = db.require('prize', f.asset);
      const pool = db.require('pool', draw.pool),
        tier = db.require('tier', prize.tier);
      if (draw.asset && draw.asset !== f.asset) throw Error('VRF prediction and settlement differ');
      db.put(slot, 'draw', { ...draw, asset: f.asset, status: 'settled', updatedSlot: slot, signature });
      db.put(slot, 'prize', { ...prize, owner: draw.buyer, available: false });
      db.put(slot, 'tier', { ...tier, remaining: tier.remaining - 1 });
      const updated = { ...pool, remaining: pool.remaining - 1, settled: pool.settled + 1 };
      db.put(slot, 'pool', updated);
      preview(db, slot, updated);
      break;
    }
    case 'owner': {
      const prize = db.get('prize', f.asset);
      if (!prize || prize.owner === f.owner) return;
      db.put(slot, 'prize', { ...prize, owner: f.owner });
      if (f.owner) db.put(slot, 'user', { id: f.owner });
      break;
    }
  }
}
