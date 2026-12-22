import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyVRF, vrfProofToHash } from '@collectorcrypt/ecvrf';
import { PublicKey } from '@solana/web3.js';
import { test } from 'bun:test';
import { verifyEcvrfDelivery, type EcvrfAdmission } from '../../client/gacha.mjs';
import tickets from '../fixtures/ecvrf-contract.json';
import recorded from '../fixtures/ecvrf-localnet-proof.json';
import vectors from '../fixtures/ecvrf-probe/rfc9381-appendix-b3.json';

const hex = (value: string) => Buffer.from(value, 'hex');
const key = (value: string) => new PublicKey(value).toBuffer();
const le = (value: string | number, length: number) => {
  const n = BigInt(value);
  assert(n >= 0n && n < 1n << BigInt(length * 8));
  return hex(n.toString(16).padStart(length * 2, '0')).reverse();
};
const hash = (domain: string, ...fields: Uint8Array[]) => {
  const state = createHash('sha256').update(domain);
  for (const field of fields) state.update(field);
  return state.digest();
};
const domain = (name: string) => `luster/gacha/ecvrf/${name}/1`;

for (const { label, pk, alpha, proof, beta } of vectors) {
  test(`${label} matches the reference verifier and rejects changed input`, () => {
    assert(verifyVRF(hex(pk), hex(alpha), hex(proof)));
    assert.equal(Buffer.from(vrfProofToHash(hex(proof))).toString('hex'), beta);
    assert(!verifyVRF(hex(pk), hex(alpha + '00'), hex(proof)));
  });
}
const positions = (mask: bigint, count: number) =>
  Array.from({ length: count }, (_, i) => i).filter((i) => (mask >> BigInt(i)) & 1n);

function sample(size: number, width: number, first: Buffer, retry: (digest: Buffer) => Buffer) {
  assert(size > 0);
  const modulus = BigInt(size);
  const threshold = (1n << BigInt(width * 8)) % modulus;
  for (let digest = first; ; digest = retry(digest)) {
    for (let offset = 0; offset < digest.length; offset += width) {
      const word = BigInt(
        `0x${Buffer.from(digest.subarray(offset, offset + width))
          .reverse()
          .toString('hex')}`,
      );
      if (word >= threshold) return Number(word % modulus);
    }
  }
}

type Ticket = (typeof tickets)[number];

function winner({ kind, masks, weights, output }: Ticket) {
  const seed = hash(domain('selection'), hex(output));
  const available = masks.map(BigInt);
  if (kind === 'inventory') {
    const live = positions(available[0], 100);
    let round = 0;
    const next = () => hash('luster-inventory/select', seed, le(round++, 4));
    return [0, live[sample(live.length, 4, next(), next)] + 1];
  }
  const byTier = available.map((bits, tier) => (bits === 0n ? 0 : weights[tier]));
  const draw = (role: string, count: number) =>
    sample(count, 8, hash('luster-machine/select', Buffer.from(role), seed), (digest) =>
      hash('luster-machine/magic-retry', digest),
    );
  let remaining = draw(
    'tier',
    byTier.reduce((sum, weight) => sum + weight, 0),
  );
  for (const [tier, weight] of byTier.entries()) {
    if (remaining < weight) {
      const live = positions(available[tier], 128);
      return [tier, live[draw('position', live.length)]];
    }
    remaining -= weight;
  }
  throw new Error('Weighted draw has no winning tier');
}

function replay(draw: Ticket) {
  const fixed = draw.kind === 'inventory';
  const program = new PublicKey(draw.program);
  const ticket = PublicKey.findProgramAddressSync(
    [Buffer.from('ticket'), key(draw.pool), key(draw.buyer), hex(draw.nonce)],
    program,
  )[0];
  assert.equal(ticket.toBase58(), draw.ticket, 'ticket');
  const snapshot = hash(
    domain('snapshot'),
    le(fixed ? 0 : 1, 1),
    hex(draw.root),
    le(draw.oddsVersion, 8),
    ...draw.masks.map((mask) => le(mask, 16)),
    ...draw.weights.map((weight) => le(weight, 4)),
  );
  assert.equal(snapshot.toString('hex'), draw.snapshot, 'snapshot');
  const binding = hash(
    domain('quote'),
    program.toBuffer(),
    hex(draw.deployment),
    key(draw.pool),
    ticket.toBuffer(),
    key(draw.buyer),
    hex(draw.nonce),
    hex(draw.publicKey),
    snapshot,
    key(draw.proceeds),
    le(draw.timeout, 8),
    key(draw.poolMint),
    le(draw.poolPrice, 8),
  );
  assert.equal(binding.toString('hex'), draw.quoteBinding, 'quote binding');
  const quote = hex(draw.quote);
  assert.equal(quote.length, 168, 'quote length');
  assert.deepEqual(
    quote.subarray(0, 152),
    Buffer.concat([
      Buffer.from('LUSQUOTE'),
      program.toBuffer(),
      key(draw.buyer),
      key(draw.currency),
      le(draw.amount, 8),
      ticket.toBuffer(),
      le(draw.quoteExpiresAt, 8),
    ]),
    'quote terms',
  );
  assert.deepEqual(quote.subarray(152), binding.subarray(0, 16), 'quote route');
  const quoteDigest = hash('', quote);
  assert.equal(quoteDigest.toString('hex'), draw.quoteDigest, 'quote digest');
  const input = hash(domain('input'), binding, quoteDigest, le(draw.acceptedSlot, 8));
  assert.equal(input.toString('hex'), draw.input, 'input');
  assert.deepEqual(winner(draw), [draw.tier, draw.position], 'winner');
  const prize = PublicKey.findProgramAddressSync(
    fixed
      ? [Buffer.from('coin'), le(draw.position, 1)]
      : [Buffer.from('prize'), key(draw.pool), le(draw.tier, 1), le(draw.position, 1)],
    program,
  )[0].toBase58();
  assert.equal(prize, draw.prize, 'prize');
  if (fixed) assert.equal(prize, draw.asset, 'asset');
  const commitment = hash(
    domain('commit'),
    program.toBuffer(),
    hex(draw.deployment),
    key(draw.pool),
    ticket.toBuffer(),
    hex(draw.publicKey),
    input,
    snapshot,
    hex(draw.proof),
    hex(draw.output),
    le(draw.tier, 1),
    le(draw.position, 1),
    key(draw.asset),
  );
  assert.equal(commitment.toString('hex'), draw.commitment, 'commitment');
}

for (const draw of tickets) {
  test(`ECVRF ${draw.kind} fixture replays the quote, snapshot, winner and commitment`, () => {
    replay(draw);
    for (const [field, value] of Object.entries(draw.invalid)) {
      assert.throws(() => replay({ ...draw, [field]: value }), assert.AssertionError, field);
    }
    assert.throws(() => replay({ ...draw, position: (draw.position + 1) % 128 }), /winner/);
  });
}

test('the recorded weighted wire payload replays independently of its local validator', () => {
  const { admission, candidates, settlement } = recorded;
  const draw: EcvrfAdmission = { ...admission, kind: 'weighted' };
  assert.equal(verifyEcvrfDelivery(draw, settlement, candidates).asset, settlement.asset);
  assert.throws(() => verifyEcvrfDelivery(draw, { ...settlement, commitment: '00'.repeat(32) }, candidates));
  assert.throws(() => verifyEcvrfDelivery(draw, settlement, candidates.slice(1)));
});
