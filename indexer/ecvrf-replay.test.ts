import { ed25519 } from '@noble/curves/ed25519';
import { PublicKey } from '@solana/web3.js';
import { afterEach, expect, test } from 'bun:test';
import {
  assetAddress,
  ecvrfReplayRule,
  ecvrfRecordAddress,
  type EcvrfAdmission,
  type EcvrfDelivery,
} from '../client/gacha.mjs';
import contracts from '../tests/fixtures/ecvrf-contract.json';
import recorded from '../tests/fixtures/ecvrf-localnet-proof.json';
import type { Fact } from './decode';
import type { MachineEvent } from './events';
import { Store } from './store';

let db: Store;
afterEach(() => db.db.close());

function open() {
  db = new Store(':memory:', 'unit', 1);
  let head = { slot: 0, hash: 'genesis' };
  return (slot: number, signature: string, ...facts: Fact[]) => {
    const block = { slot, hash: 'block ' + slot, parent: head, transactions: [{ signature, facts }] };
    db.apply(block);
    head = { slot, hash: block.hash };
  };
}

const machine = (event: Exclude<MachineEvent, { kind: 'EcvrfBound' }>): Fact => ({ kind: 'machine', event });

function purchase(draw: EcvrfAdmission): Fact[] {
  return [
    machine({
      kind: 'DrawRequested',
      pool: draw.pool,
      receipt: draw.ticket,
      buyer: draw.buyer,
      request_id: draw.nonce,
      seed: draw.seed,
      randomness: ecvrfRecordAddress(new PublicKey(draw.ticket)).toBase58(),
      version: draw.oddsVersion,
      payment_mint: draw.currency,
      amount: draw.amount,
      ticket_price: draw.poolPrice,
      deadline_slot: draw.deadlineSlot,
    }),
    {
      kind: 'ecvrfAdmission',
      event: {
        kind: 'EcvrfBound',
        receipt: draw.ticket,
        deployment: draw.deployment,
        publicKey: draw.publicKey,
        root: draw.root,
        snapshot: draw.snapshot,
        masks: draw.masks,
        weights: draw.weights,
        quoteBinding: draw.quoteBinding,
        quoteDigest: draw.quoteDigest,
        acceptedSlot: draw.acceptedSlot,
        timeout: draw.timeout,
        proceeds: draw.proceeds,
        poolMint: draw.poolMint,
        poolPrice: draw.poolPrice,
        quoteSigner: draw.quoteSigner,
      },
      quote: draw.quote,
      quoteSignature: draw.quoteSignature,
    },
  ];
}

function delivery(draw: EcvrfAdmission, won: Omit<EcvrfDelivery, 'record' | 'signature' | 'slot'>): Fact {
  const { tier, position, prize, asset, proof, output, commitment, slotHash } = won;
  return machine({
    kind: 'EcvrfDelivered',
    receipt: draw.ticket,
    tier,
    position,
    prize,
    asset,
    proof,
    output,
    commitment,
    slotHash,
  });
}

function refund(draw: EcvrfAdmission): Fact {
  return machine({
    kind: 'DrawRefunded',
    pool: draw.pool,
    receipt: draw.ticket,
    buyer: draw.buyer,
    randomness: ecvrfRecordAddress(new PublicKey(draw.ticket)).toBase58(),
    seed: draw.seed,
    payment_mint: draw.currency,
    amount: draw.amount,
    deadline_slot: draw.deadlineSlot,
  });
}

function claim(draw: EcvrfAdmission, refunded: boolean): Fact {
  return machine({
    kind: 'PaymentClaimed',
    pool: draw.pool,
    receipt: draw.ticket,
    buyer: draw.buyer,
    recipient: refunded ? draw.buyer : draw.proceeds,
    payment_mint: draw.currency,
    amount: draw.amount,
    refunded,
  });
}

function fixedPurchase() {
  const fixture = contracts.find((draw) => draw.kind === 'inventory')!;
  const signer = Buffer.alloc(32, 7);
  const draw: EcvrfAdmission = {
    ...fixture,
    kind: 'inventory',
    deadlineSlot: String(Number(fixture.acceptedSlot) + Number(fixture.timeout)),
    quoteSigner: new PublicKey(ed25519.getPublicKey(signer)).toBase58(),
    quoteSignature: Buffer.from(ed25519.sign(Buffer.from(fixture.quote, 'hex'), signer)).toString('hex'),
    signature: 'purchase',
  };
  const mask = BigInt(draw.masks[0]);
  const live = Array.from({ length: 100 }, (_, i) => i + 1).filter((n) => mask & (1n << BigInt(n - 1)));
  const apply = open();
  apply(
    1,
    'setup',
    { kind: 'initialize', id: draw.pool },
    machine({
      kind: 'EcvrfConfigured',
      pool: draw.pool,
      deployment: draw.deployment,
      publicKey: draw.publicKey,
    }),
    ...live.map((serial) => ({
      kind: 'seed' as const,
      pool: draw.pool,
      asset: assetAddress(serial).toBase58(),
      serial,
      name: 'Coin ' + serial,
    })),
  );
  apply(Number(draw.acceptedSlot), 'purchase', ...purchase(draw));
  return { apply, draw, fixture, live: live.length };
}

test('a fixed ECVRF draw replays delivery and the proceeds claim', () => {
  const { apply, draw, fixture, live } = fixedPurchase();
  expect(db.require('draw', draw.ticket)).toMatchObject({
    provider: 'ecvrf',
    replayRule: ecvrfReplayRule,
    status: 'pending',
    asset: null,
  });
  const slot = Number(draw.acceptedSlot) + 1;
  expect(() => apply(slot, 'forged', delivery(draw, { ...fixture, output: fixture.invalid.output }))).toThrow(
    'ECVRF result does not match delivered prize',
  );
  expect(() =>
    apply(slot, 'forged', delivery(draw, { ...fixture, slotHash: fixture.invalid.slotHash })),
  ).toThrow('Invalid RFC 9381 proof');
  apply(slot, 'delivery', delivery(draw, fixture));
  const uniform = draw.pool + ':uniform';
  expect(db.require('prize', fixture.asset)).toMatchObject({ owner: draw.buyer, available: false });
  expect(db.require('tier', uniform).remaining).toBe(live - 1);
  expect(db.require('pool', draw.pool)).toMatchObject({ remaining: live - 1, settled: 1, requested: 1 });
  apply(slot + 1, 'claim', claim(draw, false));
  expect(db.require('draw', draw.ticket)).toMatchObject({
    status: 'settled',
    asset: fixture.asset,
    output: fixture.output,
    signature: 'delivery',
    updatedSlot: slot,
    ecvrf: {
      settlement: {
        signature: 'delivery',
        slot,
        slotHash: fixture.slotHash,
        commitment: fixture.commitment,
      },
    },
    claim: { recipient: draw.proceeds, refunded: false, signature: 'claim', slot: slot + 1 },
  });
});

test('a fixed ECVRF refund keeps the stock and returns the principal', () => {
  const { apply, draw, live } = fixedPurchase();
  const slot = Number(draw.deadlineSlot);
  apply(slot, 'refund', refund(draw));
  apply(slot + 1, 'claim', claim(draw, true));
  expect(db.require('pool', draw.pool)).toMatchObject({ remaining: live, settled: 0, refunded: 1 });
  expect(db.require('refund', draw.ticket).payment).toEqual({ mint: draw.currency, amount: draw.amount });
  expect(db.require('draw', draw.ticket)).toMatchObject({
    status: 'refunded',
    asset: null,
    ecvrf: { settlement: null },
    claim: { recipient: draw.buyer, refunded: true, signature: 'claim' },
  });
});

test('a weighted ECVRF draw replays delivery, the proceeds claim and buyback', () => {
  const draw: EcvrfAdmission = { ...recorded.admission, kind: 'weighted' };
  const { settlement, candidates } = recorded;
  const policy = {
    pool: draw.pool,
    admin: 'admin',
    quote_signer: draw.quoteSigner,
    treasury: draw.proceeds,
    weights: draw.weights,
    buyback_bps: 2500,
    timeout_slots: draw.timeout,
  };
  const apply = open();
  apply(
    1,
    'setup',
    machine({
      ...policy,
      kind: 'PoolCreated',
      pool_id: '91',
      currency_mint: draw.poolMint,
      decimals: 6,
      ticket_price: draw.poolPrice,
      version: '1',
      paused: true,
    }),
    machine({ ...policy, kind: 'PoolUpdated', version: '2', paused: false }),
    ...candidates.map((candidate, i) =>
      machine({
        ...candidate,
        kind: 'PrizeRegistered',
        pool: draw.pool,
        admin: 'admin',
        declared_value: '200000',
        version: String(3 + i),
      }),
    ),
    machine({
      kind: 'EcvrfConfigured',
      pool: draw.pool,
      deployment: draw.deployment,
      publicKey: draw.publicKey,
    }),
  );
  apply(Number(draw.acceptedSlot), draw.signature, ...purchase(draw));
  expect(db.require('draw', draw.ticket).ecvrf).toEqual({ admission: draw, candidates, settlement: null });

  const { asset, prize, tier, position } = settlement;
  const award = {
    pool: draw.pool,
    receipt: draw.ticket,
    buyer: draw.buyer,
    prize,
    asset,
    tier,
    position,
    declared_value: '200000',
  };
  apply(
    settlement.slot,
    settlement.signature,
    machine({
      ...award,
      kind: 'DrawFulfilled',
      seed: draw.seed,
      randomness: settlement.record,
      odds_version: draw.oddsVersion,
      version: '5',
      buyback_amount: '50000',
      available_before: draw.masks,
    }),
    delivery(draw, settlement),
  );
  apply(settlement.slot + 1, 'claim', claim(draw, false));
  expect(db.require('draw', draw.ticket)).toMatchObject({
    status: 'settled',
    asset,
    ecvrf: { settlement },
    claim: { recipient: draw.proceeds, signature: 'claim' },
  });
  expect(db.require('pool', draw.pool)).toMatchObject({ remaining: 1, settled: 1 });

  apply(
    settlement.slot + 2,
    'buyback',
    machine({
      ...award,
      kind: 'BuybackExecuted',
      currency_mint: draw.poolMint,
      amount: '50000',
      version: '6',
    }),
  );
  expect(db.require('pool', draw.pool).remaining).toBe(2);
  expect(db.require('prize', asset)).toMatchObject({ owner: draw.pool, available: true });
  expect(db.require('buyback', draw.ticket)).toMatchObject({
    signature: 'buyback',
    payment: { amount: '50000' },
  });
  expect(db.require('draw', draw.ticket)).toMatchObject({
    status: 'boughtBack',
    signature: settlement.signature,
    ecvrf: { settlement },
  });
});
