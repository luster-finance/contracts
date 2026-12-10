import { assetAddress, selectSerial, digest } from '../client/inventory-draw.mjs';
import { PublicKey } from '@solana/web3.js';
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
function v2Serial(pool: Pool, slot: number, buyer: string, requestId: string) {
  const mask = ~(pool.issuedMask ?? 0) >>> 0;
  const slotBytes = Buffer.alloc(8),
    maskBytes = Buffer.alloc(4);
  slotBytes.writeBigUInt64LE(BigInt(slot));
  maskBytes.writeUInt32LE(mask);
  const hash = digest(slotBytes, new PublicKey(buyer).toBytes(), Buffer.from(requestId, 'hex'), maskBytes);
  const available = Array.from({ length: 32 }, (_, i) => i + 1).filter((s) => mask & (1 << (s - 1)));
  return available[hash.readUInt32LE(0) % available.length];
}

export function project(db: Store, slot: number, signature: string, f: Fact, position: string) {
  switch (f.kind) {
    case 'market':
      return projectMarket(db, slot, signature, position, f.event);
    case 'paidConfig':
      db.put(slot, 'pool', {
        ...db.require('pool', f.pool),
        paidConfig: { quoteSigner: f.quoteSigner, treasury: f.treasury },
      });
      break;
    case 'machine':
      return projectMachine(db, slot, signature, f.event);
    case 'initialize': {
      const v2 = f.version === 'v2';
      db.put(slot, 'pool', {
        id: f.id,
        version: f.version,
        capacity: v2 ? 32 : 100,
        seeded: v2 ? 32 : 0,
        requested: 0,
        settled: 0,
        remaining: v2 ? 32 : 0,
        open: v2,
        ticket: null,
      });
      db.put(slot, 'tier', { id: f.id + ':uniform', pool: f.id, weight: 1, remaining: v2 ? 32 : 0 });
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
    case 'instant':
    case 'request': {
      const pool = db.require('pool', f.pool);
      const instant = f.kind === 'instant';
      const draw: Draw = {
        id: f.id,
        buyer: f.buyer,
        pool: f.pool,
        sequence: pool.requested,
        requestId: f.requestId,
        randomness: f.randomness,
        output: null,
        payment: f.payment,
        status: instant ? 'settled' : 'pending',
        asset: f.asset,
        requestSlot: slot,
        updatedSlot: slot,
        signature,
      };
      db.put(slot, 'user', { id: f.buyer });
      db.put(slot, 'draw', draw);
      let issuedMask = pool.issuedMask;
      if (instant && f.asset) {
        const tier = db.require('tier', f.pool + ':uniform');
        const serial = v2Serial(pool, slot, f.buyer, f.requestId);
        issuedMask = ((issuedMask ?? 0) | (1 << (serial - 1))) >>> 0;
        db.put(slot, 'prize', {
          id: f.asset,
          pool: f.pool,
          tier: tier.id,
          serial,
          name: null,
          owner: f.buyer,
          available: false,
        });
        db.put(slot, 'tier', { ...tier, remaining: tier.remaining - 1 });
      }
      db.put(slot, 'pool', {
        ...pool,
        issuedMask,
        requested: pool.requested + 1,
        settled: pool.settled + Number(instant),
        remaining: pool.remaining - Number(instant),
        open: pool.requested + 1 < pool.capacity,
      });
      break;
    }
    case 'fulfill': {
      const draw = db.lookup('draw', 'randomness', f.randomness);
      if (!draw || draw.status !== 'pending') return;
      db.put(slot, 'draw', { ...draw, status: 'fulfilled', output: f.output, signature, updatedSlot: slot });
      const pool = db.require('pool', draw.pool);
      if (pool.version === 'v3') preview(db, slot, pool);
      else if (pool.version === 'weighted')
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
