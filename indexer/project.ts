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
    case 'machine':
      return projectMachine(db, slot, signature, f.event);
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
        open: pool.requested + 1 < pool.capacity,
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
