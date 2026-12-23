import { expect, test } from 'bun:test';
import { ecvrfReplayRule, type EcvrfAdmission } from '../client/gacha.mjs';
import type { Draw, Snapshot } from '../indexer/model';
import recorded from '../tests/fixtures/ecvrf-localnet-proof.json';
import { createEcvrfSettlement, type FinalizedTicket } from './ecvrf-settlement';

const { admission: recordedAdmission, candidates, settlement } = recorded;
const { kind } = recordedAdmission;
if (kind !== 'inventory' && kind !== 'weighted') throw new Error('Unexpected recorded pool kind');
const admission: EcvrfAdmission = { ...recordedAdmission, kind };
const receipt = admission.ticket;
const registered = { pool: admission.pool, deployment: admission.deployment };

function fixture() {
  const requestSlot = Number(admission.acceptedSlot);
  const snapshot: Snapshot<Draw> = {
    head: { slot: requestSlot, hash: 'recorded-head' },
    finalized: { slot: requestSlot, hash: 'recorded-head' },
    cursor: 1,
    data: {
      id: receipt,
      pool: admission.pool,
      buyer: admission.buyer,
      sequence: 0,
      requestId: admission.nonce,
      provider: 'ecvrf',
      replayRule: ecvrfReplayRule,
      ecvrf: { admission, candidates, settlement: null },
      randomness: settlement.record,
      status: 'pending',
      output: null,
      asset: null,
      deadlineSlot: admission.deadlineSlot,
      payment: { mint: admission.currency, amount: admission.amount },
      requestSlot,
      updatedSlot: requestSlot,
      signature: admission.signature,
    },
  };
  const state = {
    ticket: {
      pool: admission.pool,
      buyer: admission.buyer,
      deadlineSlot: admission.deadlineSlot,
      status: 'pending',
      asset: null,
    } as FinalizedTicket,
    slot: requestSlot + 1,
    height: 100,
    loseReply: false,
    slotAfterPrepare: null as number | null,
    reads: 0,
    sent: 0,
  };
  const submit = createEcvrfSettlement(registered, {
    async readDraw(id) {
      expect(id).toBe(receipt);
      return snapshot;
    },
    async readFinalizedTicket(witness) {
      expect(witness).toEqual(admission);
      state.reads++;
      return state.ticket;
    },
    async confirmedSlot() {
      return state.slot;
    },
    async finalizedBlockHeight() {
      return state.height;
    },
    async prepare(witness) {
      expect(witness).toEqual(admission);
      state.slot = state.slotAfterPrepare ?? state.slot;
      return {
        signature: 'first-party-submission',
        lastValidBlockHeight: state.height + 4,
        async send() {
          state.sent++;
          if (state.loseReply) throw new Error('transport reply lost');
        },
      };
    },
  });
  return { state, snapshot, submit };
}

test('a finalized admission settles to the recorded buyer and repeated calls send once', async () => {
  const { state, submit } = fixture();
  const [first, parallel] = await Promise.all([submit(receipt), submit(receipt)]);
  expect(first).toEqual({ status: 'submitted', signature: 'first-party-submission' });
  expect(parallel).toEqual(first);
  expect((await submit(receipt)).status).toBe('awaiting-finality');
  state.ticket = { ...state.ticket, status: 'settled', asset: settlement.asset };
  expect(await submit(receipt)).toEqual({
    status: 'settled',
    buyer: admission.buyer,
    asset: settlement.asset,
  });
  expect((await submit(receipt)).status).toBe('settled');
  expect(state.sent).toBe(1);
});

test('an unknown submission is reconciled with finalized delivery', async () => {
  const { state, submit } = fixture();
  state.loseReply = true;
  expect((await submit(receipt)).status).toBe('awaiting-finality');
  expect((await submit(receipt)).status).toBe('awaiting-finality');
  state.ticket = { ...state.ticket, status: 'settled', asset: settlement.asset };
  expect((await submit(receipt)).status).toBe('settled');
  expect(state.sent).toBe(1);
});

test('a retry requires finalized expiry of the prior submission and a fresh pending ticket', async () => {
  const { state, submit } = fixture();
  state.loseReply = true;
  await submit(receipt);
  state.height = 104;
  expect((await submit(receipt)).status).toBe('awaiting-finality');
  expect(state.sent).toBe(1);
  state.height++;
  state.loseReply = false;
  const readsBeforeRetry = state.reads;
  expect((await submit(receipt)).status).toBe('submitted');
  expect(state.reads).toBeGreaterThan(readsBeforeRetry);
  expect(state.sent).toBe(2);
});

test('a previously delivered or refunded ticket sends nothing, including after a claim', async () => {
  const { state, snapshot, submit } = fixture();
  state.ticket = { ...state.ticket, status: 'boughtBack', asset: settlement.asset };
  expect((await submit(receipt)).status).toBe('settled');
  state.ticket = { ...state.ticket, status: 'refunded', asset: null };
  expect((await submit(receipt)).status).toBe('refunded');
  snapshot.data.claim = { recipient: admission.buyer, refunded: true, payment: snapshot.data.payment };
  expect((await submit(receipt)).status).toBe('refunded');
  expect(state.sent).toBe(0);
});

test('nothing is sent at or after the deadline', async () => {
  const { state, submit } = fixture();
  state.slot = Number(admission.deadlineSlot);
  expect((await submit(receipt)).status).toBe('expired');
  expect(state.sent).toBe(0);
});

test('a prepared settlement is discarded if it reaches the deadline before broadcast', async () => {
  const { state, submit } = fixture();
  state.slotAfterPrepare = Number(admission.deadlineSlot);
  expect((await submit(receipt)).status).toBe('expired');
  expect(state.sent).toBe(0);
});

test('an unregistered pool or a projection ahead of finality sends nothing', async () => {
  const { state, snapshot, submit } = fixture();
  snapshot.data.pool = admission.buyer;
  expect((await submit(receipt)).status).toBe('unverified');
  snapshot.data.pool = admission.pool;
  snapshot.finalized = { slot: Number(admission.acceptedSlot) - 1, hash: 'earlier' };
  expect((await submit(receipt)).status).toBe('unverified');
  expect(state.reads).toBe(0);
  expect(state.sent).toBe(0);
});

test('an authoritative recipient mismatch sends nothing', async () => {
  const { state, submit } = fixture();
  state.ticket = { ...state.ticket, buyer: admission.pool };
  expect((await submit(receipt)).status).toBe('unverified');
  expect(state.sent).toBe(0);
});
