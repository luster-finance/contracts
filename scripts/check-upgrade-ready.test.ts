import { BN, Program } from '@anchor-lang/core';
import { type Connection, Keypair, PublicKey } from '@solana/web3.js';
import { expect, test } from 'bun:test';
import idl from '../client/idl/gacha.json';
import { nativeMint } from '../client/payments.mjs';
import type { Gacha } from '../client/types/gacha';
import { upgradeReadiness } from './check-upgrade-ready.ts';

const coder = new Program<Gacha>(idl as Gacha, { connection: {} as Connection }).coder.accounts;
const key = () => Keypair.generate().publicKey;
const buyer = key();

type State = 'pending' | 'won' | 'refunded';
async function ticket(state: State, claimed: boolean, paymentMint: PublicKey = nativeMint) {
  const data = await coder.encode('ticket', {
    pool: key(),
    buyer,
    requestId: Array(16).fill(0),
    bump: 255,
    oddsVersion: new BN(1),
    seed: Array(32).fill(0),
    randomness: key(),
    deadlineSlot: new BN(1),
    paymentMint,
    amount: new BN(120_000),
    treasury: key(),
    claimed,
    state: { [state]: {} },
    asset: key(),
    tier: 0,
    position: 0,
    declaredValue: new BN(0),
    buybackAmount: new BN(0),
    buybackUntil: new BN(0),
    availableBefore: Array(4).fill(new BN(0)),
    weights: Array(4).fill(0),
  });
  return { pubkey: key(), account: { data } };
}

const clock = Buffer.alloc(40);
clock.writeBigInt64LE(1_000n, 32);

function read(tickets: Awaited<ReturnType<typeof ticket>>[], buyerBalance = 0, lastExpiry = 999) {
  const connection = {
    getAccountInfoAndContext: async (_: PublicKey, commitment: string) => {
      expect(commitment).toBe('finalized');
      return { context: { slot: 7 }, value: { data: clock } };
    },
    getProgramAccounts: async (_: PublicKey, options: { commitment: string; minContextSlot: number }) => {
      expect(options).toMatchObject({ commitment: 'finalized', minContextSlot: 7 });
      return tickets;
    },
    getMinimumBalanceForRentExemption: async () => 329_600,
    getBalance: async () => buyerBalance,
  } as unknown as Connection;
  return upgradeReadiness(connection, lastExpiry);
}

test('an upgrade can start when every purchase is settled and every refund is paid', async () => {
  const settled = [await ticket('won', false), await ticket('won', true), await ticket('refunded', true)];
  expect(await read(settled)).toMatchObject({ ready: true, tickets: 3, pending: [], unpaidRefunds: [] });
});

test('an upgrade waits until the finalized clock has passed the newest quote', async () => {
  expect(await read([], 0, 999)).toMatchObject({ ready: true, chainTime: 1_000 });
  expect(await read([], 0, 1_000)).toMatchObject({ ready: false });
});

test('an upgrade waits for a pending purchase', async () => {
  const open = await ticket('pending', false);
  expect(await read([open])).toMatchObject({ ready: false, pending: [open.pubkey.toBase58()] });
});

test('an unpaid refund is explained only by a SOL wallet below the minimum', async () => {
  const refund = [await ticket('refunded', false)];
  const row = { ticket: refund[0].pubkey.toBase58(), buyer: buyer.toBase58(), amount: '120000' };
  const low = await read(refund, 209_599);
  expect(low).toMatchObject({ ready: true, unpaidRefunds: [{ ...row, belowMinimum: true }] });
  const enough = await read(refund, 209_600);
  expect(enough).toMatchObject({ ready: false, unpaidRefunds: [{ ...row, belowMinimum: false }] });
  const token = await read([await ticket('refunded', false, key())], 0);
  expect(token).toMatchObject({ ready: false, unpaidRefunds: [{ belowMinimum: false }] });
});
