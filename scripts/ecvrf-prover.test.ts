import { expect, spyOn, test } from 'bun:test';
import { BN, BorshCoder, type Idl } from '@anchor-lang/core';
import { publicKeyFromSeed, verifyVRF } from '@collectorcrypt/ecvrf';
import {
  type AccountInfo,
  Connection,
  Ed25519Program,
  PublicKey,
  SYSVAR_SLOT_HASHES_PUBKEY,
  TransactionMessage,
} from '@solana/web3.js';
import { createHash } from 'node:crypto';
import {
  ecvrfConfigAddress,
  ecvrfInput,
  ecvrfRecordAddress,
  gachaProgram,
  settleEcvrfInstruction,
  verifyEcvrfFinalizedAward,
  type EcvrfAdmission,
} from '../client/gacha.mjs';
import idl from '../client/idl/gacha.json';
import recorded from '../tests/fixtures/ecvrf-localnet-proof.json';
import { proveEcvrfAdmission } from './ecvrf-prover';

const proverSeed = Buffer.alloc(32, 79);
const { settlement } = recorded;
const admission: EcvrfAdmission = { ...recorded.admission, kind: 'weighted' };
const accepted = Number(admission.acceptedSlot);
const pool = new PublicKey(admission.pool);
const ticketAddress = new PublicKey(admission.ticket);
const recordAddress = ecvrfRecordAddress(ticketAddress);
const hex = (value: string) => Array.from(Buffer.from(value, 'hex'));

function account(data: Buffer, owner = gachaProgram): AccountInfo<Buffer> {
  return { data, owner, executable: false, lamports: 1, rentEpoch: 0 };
}

/** The accounts of the pending purchase, or of its settlement when `slotHash` is given. */
async function accounts(slotHash?: string) {
  const coder = new BorshCoder(idl as unknown as Idl).accounts;
  const ticket = await coder.encode('Ticket', {
    pool,
    buyer: new PublicKey(admission.buyer),
    request_id: hex(admission.nonce),
    bump: 255,
    odds_version: new BN(admission.oddsVersion),
    seed: hex(admission.seed),
    randomness: recordAddress,
    deadline_slot: new BN(admission.deadlineSlot),
    payment_mint: new PublicKey(admission.currency),
    amount: new BN(admission.amount),
    treasury: new PublicKey(admission.proceeds),
    claimed: false,
    state: slotHash ? { Won: {} } : { Pending: {} },
    asset: slotHash ? new PublicKey(settlement.asset) : PublicKey.default,
    tier: slotHash ? settlement.tier : 0,
    position: slotHash ? settlement.position : 0,
    declared_value: new BN(0),
    buyback_amount: new BN(0),
    buyback_until: new BN(0),
    available_before: admission.masks.map((mask) => new BN(mask)),
    weights: admission.weights,
  });
  const record = await coder.encode('EcvrfRecord', {
    receipt: ticketAddress,
    deployment: hex(admission.deployment),
    public_key: hex(admission.publicKey),
    root: hex(admission.root),
    snapshot: hex(admission.snapshot),
    quote_digest: hex(admission.quoteDigest),
    accepted_slot: new BN(admission.acceptedSlot),
    timeout: new BN(admission.timeout),
    pool_mint: new PublicKey(admission.poolMint),
    pool_price: new BN(admission.poolPrice),
    settlement: slotHash
      ? {
          proof: hex(settlement.proof),
          output: hex(settlement.output),
          commitment: hex(settlement.commitment),
          prize: new PublicKey(settlement.prize),
          slot: new BN(settlement.slot),
          slot_hash: hex(slotHash),
        }
      : null,
  });
  const config = await coder.encode('EcvrfConfig', {
    deployment: hex(admission.deployment),
    public_key: hex(admission.publicKey),
  });
  return { ticket: account(ticket), record: account(record), config: account(config) };
}

/** SlotHashes as of `slot`, whose newest row is the parent slot. */
function slotHashes(slot: number, skipped: number[] = []) {
  const data = Buffer.alloc(20_488);
  const slots = Array.from({ length: 512 + skipped.length }, (_, i) => slot - 1 - i)
    .filter((n) => n >= 0 && !skipped.includes(n))
    .slice(0, 512);
  data.writeBigUInt64LE(BigInt(slots.length));
  slots.forEach((n, row) => {
    data.writeBigUInt64LE(BigInt(n), 8 + row * 40);
    data.write(n === accepted ? settlement.slotHash : 'cc'.repeat(32), 16 + row * 40, 'hex');
  });
  return account(data, new PublicKey('Sysvar1111111111111111111111111111111111111'));
}

function purchase() {
  const quote = Buffer.from(admission.quote, 'hex');
  const length = Buffer.alloc(4);
  length.writeUInt32LE(quote.length);
  const tag = createHash('sha256').update('global:request_ecvrf').digest().subarray(0, 8);
  const buyer = new PublicKey(admission.buyer);
  const message = new TransactionMessage({
    payerKey: buyer,
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: [
      Ed25519Program.createInstructionWithPublicKey({
        publicKey: new PublicKey(admission.quoteSigner).toBytes(),
        message: quote,
        signature: Buffer.from(admission.quoteSignature, 'hex'),
      }),
      {
        programId: gachaProgram,
        keys: [buyer, ticketAddress, recordAddress].map((pubkey) => ({
          pubkey,
          isSigner: pubkey.equals(buyer),
          isWritable: true,
        })),
        data: Buffer.concat([tag, pool.toBuffer(), Buffer.from(admission.nonce, 'hex'), length, quote]),
      },
    ],
  }).compileToV0Message();
  return { slot: accepted, transaction: { message, signatures: [] }, meta: { err: null } };
}

function delivery() {
  const tag = createHash('sha256').update('global:settle_ecvrf').digest().subarray(0, 8);
  const keys = Array.from({ length: 9 }, () => PublicKey.unique());
  keys[1] = ticketAddress;
  keys[2] = recordAddress;
  keys[6] = new PublicKey(settlement.prize);
  keys[8] = new PublicKey(settlement.asset);
  const message = new TransactionMessage({
    payerKey: keys[0],
    recentBlockhash: PublicKey.default.toBase58(),
    instructions: [
      {
        programId: gachaProgram,
        keys: keys.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })),
        data: Buffer.concat([tag, Buffer.from(settlement.proof, 'hex')]),
      },
    ],
  }).compileToV0Message();
  return { slot: settlement.slot, transaction: { message, signatures: [] }, meta: { err: null } };
}

/** An RPC whose finalized slot follows `slots`, one per account read. */
async function rpc(slots: number[], sysvar = (slot: number) => slotHashes(slot)) {
  const { ticket, record, config } = await accounts();
  const connection = new Connection('http://127.0.0.1:1');
  let slot = slots[0];
  const read = spyOn(connection, 'getMultipleAccountsInfoAndContext').mockImplementation(async (keys) => {
    slot = slots.shift() ?? slot;
    const known = new Map([
      [ticketAddress.toBase58(), ticket],
      [recordAddress.toBase58(), record],
      [ecvrfConfigAddress(pool).toBase58(), config],
      [SYSVAR_SLOT_HASHES_PUBKEY.toBase58(), sysvar(slot)],
    ]);
    return { context: { slot }, value: keys.map((key) => known.get(key.toBase58()) ?? null) };
  });
  spyOn(connection, 'getTransaction').mockResolvedValue(purchase() as never);
  spyOn(connection, 'getSlot').mockImplementation(async () => slot + 1);
  return { connection, read };
}

test('the prover reads the ticket and the slot hash in one finalized response', async () => {
  const { connection, read } = await rpc([accepted + 1]);
  const proof = await proveEcvrfAdmission(connection, admission, proverSeed);
  expect(Buffer.from(proof).toString('hex')).toBe(settlement.proof);
  expect(read).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith(
    [ticketAddress, recordAddress, ecvrfConfigAddress(pool), SYSVAR_SLOT_HASHES_PUBKEY],
    'finalized',
  );
  const input = ecvrfInput(admission.seed, settlement.slotHash);
  expect(verifyVRF(publicKeyFromSeed(proverSeed), input, proof)).toBe(true);
});

test('the prover waits while the finalized block is the admission block itself', async () => {
  const { connection, read } = await rpc([accepted, accepted, accepted + 1]);
  const proof = await proveEcvrfAdmission(connection, admission, proverSeed);
  expect(Buffer.from(proof).toString('hex')).toBe(settlement.proof);
  expect(read).toHaveBeenCalledTimes(3);
});

test('the prover does not trust a hash from a response at or before the admission slot', async () => {
  const deadline = Number(admission.deadlineSlot);
  const early = () => slotHashes(accepted + 1);
  const { connection } = await rpc([accepted], early);
  spyOn(connection, 'getSlot')
    .mockResolvedValueOnce(accepted + 1)
    .mockResolvedValueOnce(deadline);
  await expect(proveEcvrfAdmission(connection, admission, proverSeed)).rejects.toThrow('no longer pending');
});

test('waiting for the slot hash stops at the deadline', async () => {
  const { connection } = await rpc([accepted]);
  const deadline = Number(admission.deadlineSlot);
  spyOn(connection, 'getSlot')
    .mockResolvedValueOnce(accepted + 1)
    .mockResolvedValueOnce(deadline);
  await expect(proveEcvrfAdmission(connection, admission, proverSeed)).rejects.toThrow('no longer pending');
});

test('a missing row or an unreadable sysvar fails without a proof', async () => {
  const missing = await rpc([accepted + 2], (slot) => slotHashes(slot, [accepted]));
  await expect(proveEcvrfAdmission(missing.connection, admission, proverSeed)).rejects.toThrow(
    'Admission slot hash is missing',
  );
  const malformed = await rpc([accepted + 2], () => account(Buffer.alloc(8)));
  await expect(proveEcvrfAdmission(malformed.connection, admission, proverSeed)).rejects.toThrow(
    'Admission slot hash is malformed',
  );
});

test('a settlement is not built before the slot hash is final or for a proof of another hash', async () => {
  const proof = Buffer.from(settlement.proof, 'hex');
  const early = await rpc([accepted]);
  await expect(settleEcvrfInstruction(early.connection, pool, ticketAddress, proof)).rejects.toThrow(
    'ECVRF admission slot hash is pending',
  );
  const other = (slot: number) => {
    const rows = slotHashes(slot);
    rows.data.fill(1, 16 + (slot - 1 - accepted) * 40, 48 + (slot - 1 - accepted) * 40);
    return rows;
  };
  const changed = await rpc([accepted + 1], other);
  await expect(settleEcvrfInstruction(changed.connection, pool, ticketAddress, proof)).rejects.toThrow(
    'Invalid RFC 9381 proof',
  );
});

test('an award is refused when the record holds another slot hash', async () => {
  const settled = async (slotHash: string) => {
    const { connection } = await rpc([settlement.slot]);
    const { ticket, record, config } = await accounts(slotHash);
    spyOn(connection, 'getMultipleAccountsInfoAndContext').mockResolvedValue({
      context: { slot: settlement.slot },
      value: [ticket, record, config],
    });
    spyOn(connection, 'getTransaction').mockImplementation(
      async (signature: string) => (signature === settlement.signature ? delivery() : purchase()) as never,
    );
    return verifyEcvrfFinalizedAward(connection, admission, settlement);
  };
  expect((await settled(settlement.slotHash)).award.asset).toBe(settlement.asset);
  await expect(settled('cc'.repeat(32))).rejects.toThrow('ECVRF delivery differs from finalized receipt');
});
