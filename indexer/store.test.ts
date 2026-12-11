import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import bs58 from 'bs58';
import { decodeTransaction, type Fact } from './decode';
import { Store } from './store';
import { api } from './api';
import idl from '../client/idl/inventory_draw.json';
import fixtures from './fixtures/machine-events.json';

const calls: Record<string, string> = {
  PoolCreated: 'create_machine',
  PoolUpdated: 'update_machine',
  PriceChanged: 'set_ticket_price',
  PrizeRegistered: 'register_prize',
  PrizeRemoved: 'remove_prize',
  BuybackExecuted: 'buyback',
  DrawRequested: 'request_ticket',
  DrawFulfilled: 'fulfill_ticket',
  DrawRefunded: 'refund_ticket',
  PaymentClaimed: 'claim_payment',
  TreasuryWithdrawn: 'withdraw_treasury',
};
function fixture(n: number) {
  const f = fixtures[n];
  return {
    transaction: {
      signatures: ['recording'],
      message: {
        accountKeys: [idl.address],
        instructions: [
          {
            programIdIndex: 0,
            accounts: [],
            data: bs58.encode(
              createHash('sha256')
                .update('global:' + calls[f.name])
                .digest()
                .subarray(0, 8),
            ),
          },
        ],
      },
    },
    meta: {
      err: null,
      innerInstructions: [],
      logMessages: [
        'Program ' + idl.address + ' invoke [1]',
        'Program data: ' + f.base64,
        'Program ' + idl.address + ' success',
      ],
    },
  };
}
test.each(['orao', 'magicblock'])('%s draw, claim and buyback history', async (provider) => {
  const db = new Store(':memory:', 'unit', 1);
  const read = api(db, () => true);
  let pool = '';
  for (let i = 0; i < fixtures.length; i++) {
    const facts = decodeTransaction(fixture(i));
    const f = facts[0];
    if (f.kind !== 'machine') throw Error('Expected machine event');
    expect(fixtures[i].name).toBe(f.event.kind);
    if (f.event.kind === 'MagicDelivery') throw Error('Unexpected provider');
    pool = f.event.pool;
    if (f.event.kind === 'DrawRequested' && provider === 'magicblock') {
      facts.push({
        kind: 'machine',
        event: {
          kind: 'MagicBound',
          pool,
          receipt: f.event.receipt,
          queue: 'queue',
          root: 'root',
          available: [],
          weights: [],
        },
      });
    }
    if (f.event.kind === 'DrawFulfilled') {
      const receipt = f.event.receipt;
      const oracleFact: Fact = { kind: 'fulfill', randomness: f.event.randomness, output: '01'.repeat(64) };
      // Source delivers the ORAO result before the separate settlement transaction.
      const slot = i + 1;
      db.apply({
        slot,
        hash: 'oracle',
        parent: { slot: i, hash: String(i) },
        transactions: [{ signature: 'oracle', facts: [oracleFact] }],
      });
      expect(db.require('draw', receipt)).toMatchObject({ status: 'fulfilled', asset: f.event.asset });
      db.rollback(i);
    }
    const block = {
      slot: i + 1,
      hash: String(i + 1),
      parent: { slot: i, hash: String(i) },
      transactions: [{ signature: String(i), facts }],
    };
    db.apply(block);
    const cursor = db.cursor();
    db.apply(block);
    expect(db.cursor()).toBe(cursor);
    if (i === 5) {
      const odds = await read(new Request('http://local/pools/' + pool + '/odds')).json();
      expect(
        odds.data.map((t: { numerator: number; denominator: number }) => [t.numerator, t.denominator]),
      ).toEqual([
        [5, 8],
        [3, 8],
        [0, 8],
        [0, 8],
      ]);
      expect(db.require('pool', pool).open).toBe(false);
      const tier = await read(new Request('http://local/tiers/' + encodeURIComponent(pool + ':0'))).json();
      expect(tier.data.id).toBe(pool + ':0');
      expect(read(new Request('http://local/tiers/%E0%A4%A')).status).toBe(400);
    }
  }
  const final = db.require('pool', pool);
  expect(final).toMatchObject({
    remaining: 1,
    settled: 1,
    requested: 2,
    refunded: 1,
    open: true,
    config: { withdrawn: '500' },
    ticket: { amount: '200' },
  });
  const bought = db.page('buyback', 1, '').items[0];
  expect(bought).toMatchObject(provider === 'magicblock' ? { signature: '8', slot: 9 } : { slot: 9 });
  expect(db.require('draw', bought.draw)).toMatchObject({
    ...(provider === 'magicblock' ? { signature: '6', updatedSlot: 7 } : { signature: '8', updatedSlot: 9 }),
    status: 'boughtBack',
    claim: {
      ...(provider === 'magicblock' ? { signature: '7', slot: 8 } : {}),
      refunded: false,
      payment: { amount: '500' },
    },
  });
  expect(db.require('draw', db.page('refund', 1, '').items[0].draw).status).toBe('refunded');
  db.db.close();
});
test('only committed invocations count and missing events stop the cursor', () => {
  const tx = fixture(0);
  const other = '11111111111111111111111111111111';
  const nested = {
    ...tx,
    transaction: {
      ...tx.transaction,
      message: {
        accountKeys: [idl.address, other],
        instructions: [{ programIdIndex: 1, data: '', accounts: [] }],
      },
    },
    meta: {
      err: null,
      innerInstructions: [{ index: 0, instructions: tx.transaction.message.instructions }],
      logMessages: [
        'Program ' + other + ' invoke [1]',
        'Program ' + idl.address + ' invoke [2]',
        'Program data: invalid',
        'Program ' + idl.address + ' failed: test',
        'Program ' + other + ' success',
      ],
    },
  };
  expect(decodeTransaction(nested)).toEqual([]);
  tx.meta.logMessages.splice(1, 1);
  expect(() => decodeTransaction(tx)).toThrow('Missing machine event');
});
test('restart, atomic block failure, fork replacement and finality floor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'luster-index-'));
  try {
    const path = join(dir, 'index.sqlite');
    let db = new Store(path, 'unit', 1);
    const append = (slot: number, hash: string, parent: string, facts: Fact[]) =>
      db.apply({
        slot,
        hash,
        parent: { slot: slot - 1, hash: parent },
        transactions: [{ signature: hash, facts }],
      });
    append(1, 'a', 'genesis', [{ kind: 'initialize', id: 'pool' }]);
    db.finalize({ slot: 1, hash: 'a' });
    append(2, 'b', 'a', [{ kind: 'seed', pool: 'pool', asset: 'old', serial: 1, name: 'old' }]);
    const before = db.cursor();
    db.db.close();
    db = new Store(path, 'unit', 1);
    expect(db.head()).toEqual({ slot: 2, hash: 'b' });
    expect(db.changesSince(before)).toBeNull();
    expect(db.changesSince(db.cursor() - 1)).toBeNull();
    const reopened = db.cursor();
    expect(reopened).toBeGreaterThan(before);
    db.rollback(1);
    expect(db.changesSince(reopened)?.[0].action).toBe('rollback');
    expect(db.get('prize', 'old')).toBeNull();
    expect(db.require('pool', 'pool').seeded).toBe(0);
    expect(() =>
      append(2, 'c', 'a', [
        { kind: 'seed', pool: 'pool', asset: 'new', serial: 1, name: 'new' },
        { kind: 'settle', id: 'absent', asset: 'new' },
      ]),
    ).toThrow();
    expect(db.get('prize', 'new')).toBeNull();
    expect(db.head()?.hash).toBe('a');
    append(2, 'c', 'a', [{ kind: 'seed', pool: 'pool', asset: 'new', serial: 1, name: 'new' }]);
    expect(db.require('prize', 'new').owner).toBe('pool');
    expect(() => db.rollback(0)).toThrow('finalized');
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a fixed draw keeps the refund transaction after payment is claimed', () => {
  const db = new Store(':memory:', 'unit', 1);
  const pool = 'pool',
    receipt = 'draw',
    buyer = 'buyer';
  const payment = { mint: 'currency', amount: '100' };
  const events: Fact[][] = [
    [{ kind: 'initialize', id: pool }],
    [
      {
        kind: 'request',
        pool,
        id: receipt,
        buyer,
        requestId: 'id',
        randomness: 'result',
        asset: null,
        payment,
      },
      {
        kind: 'machine',
        event: {
          kind: 'MagicBound',
          pool,
          receipt,
          queue: 'queue',
          root: 'root',
          available: ['1'],
          weights: [],
        },
      },
    ],
    [
      {
        kind: 'machine',
        event: {
          kind: 'DrawRefunded',
          pool,
          receipt,
          buyer,
          seed: 'seed',
          randomness: 'result',
          payment_mint: payment.mint,
          amount: payment.amount,
          deadline_slot: '3',
        },
      },
    ],
    [
      {
        kind: 'machine',
        event: {
          kind: 'PaymentClaimed',
          pool,
          receipt,
          buyer,
          recipient: buyer,
          payment_mint: payment.mint,
          amount: payment.amount,
          refunded: true,
        },
      },
    ],
  ];
  for (const [i, facts] of events.entries()) {
    db.apply({
      slot: i + 1,
      hash: String(i + 1),
      parent: { slot: i, hash: String(i) },
      transactions: [{ signature: 'tx' + (i + 1), facts }],
    });
  }
  expect(db.require('draw', receipt)).toMatchObject({
    signature: 'tx3',
    updatedSlot: 3,
    claim: { signature: 'tx4', slot: 4 },
  });
  db.db.close();
});
