import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Program } from '@anchor-lang/core';
import { Connection, Ed25519Program, Keypair, PublicKey } from '@solana/web3.js';
import {
  claimTicketInstruction,
  classifyEcvrfPurchaseError,
  closeEcvrfTicketInstruction,
  encodeBuybackOffer,
  encodeEcvrfQuote,
  readEcvrfDraw,
  readEcvrfProof,
  restoreEcvrfProof,
  readFixedEcvrfAdmission,
  requestEcvrfInstructions,
  settleEcvrfInstruction,
  refundEcvrfInstruction,
  readEcvrfSlotHash,
  verifyEcvrfDelivery,
  verifyEcvrfFinalizedAward,
  verifyEcvrfFinalizedDelivery,
  verifyEcvrfProof,
  type EcvrfAdmission,
  type EcvrfCandidate,
  type EcvrfDelivery,
  initializeInventory,
  seedInstruction,
} from '../../client/gacha.mjs';
import idl from '../../client/idl/gacha.json';
import { initializePaidInstruction, updatePaidConfigInstruction } from '../../client/payments.mjs';
import type { Gacha } from '../../client/types/gacha';
import { proveEcvrfAdmission } from '../../scripts/ecvrf-prover';
import { inventoryHash, type PoolPlan } from '../../scripts/gacha-pool';

// Rust supplies the scenario, signs the transaction and checks the finalized result.
const [, , action, payload] = process.argv;
const args: Record<string, unknown> = JSON.parse(payload);
const rpc = new URL(process.env.ANCHOR_PROVIDER_URL!);
assert.equal(rpc.hostname, '127.0.0.1');
const connection = new Connection(rpc.href, 'confirmed');
const program = new Program<Gacha>(idl, { connection });
const publicKey = (field: string) => new PublicKey(String(args[field]));

function quoteFields() {
  assert.ok(Array.isArray(args.requestId));
  return {
    buyer: publicKey('buyer'),
    mint: publicKey('mint'),
    requestId: Uint8Array.from(args.requestId),
    amount: BigInt(String(args.amount)),
    expiresAt: BigInt(String(args.expiresAt)),
  };
}

function signed(quote: Buffer) {
  const signer = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(readFileSync(process.env.ANCHOR_WALLET!, 'utf8'))),
  );
  const instruction = Ed25519Program.createInstructionWithPrivateKey({
    privateKey: signer.secretKey,
    message: quote,
  });
  const offset = instruction.data.readUInt16LE(2);
  return {
    quote,
    signature: instruction.data.subarray(offset, offset + 64),
    quoteSigner: signer.publicKey,
    tokenProgram: args.tokenProgram ? publicKey('tokenProgram') : undefined,
  };
}

const builders = {
  'ecvrf classify rejection': async () => {
    assert.equal(classifyEcvrfPurchaseError(args.meta), args.reason);
    return [];
  },
  'ecvrf read draw': async () => {
    assert.ok(args.draw && typeof args.draw === 'object');
    const { sequence, ...expected } = args.draw as Record<string, unknown>;
    assert.equal(typeof sequence, 'number');
    const ticket = new PublicKey(String(expected.id));
    const purchase = {
      ticket,
      purchaseSignature: (expected.ecvrf as { admission: EcvrfAdmission }).admission.signature,
    };
    const { data } = await readEcvrfDraw(connection, purchase);
    const saved = {
      ...purchase,
      settlementSignature: data.status === 'settled' ? data.signature : undefined,
      refundSignature: data.status === 'refunded' ? data.signature : undefined,
      claimSignature: data.claim?.signature,
    };
    assert.deepEqual(data, expected);
    for (const known of [{ ticket }, saved]) {
      const draw = await readEcvrfDraw(connection, known);
      assert.deepEqual(draw.data, expected);
      assert.ok(draw.finalized.slot >= Math.max(data.updatedSlot, data.claim?.slot ?? 0));
    }
    return [];
  },
  'ecvrf read admission': async () => {
    assert.deepEqual(await readFixedEcvrfAdmission(connection), args.admission);
    return [];
  },
  'ecvrf purchase': async () => {
    const fields = quoteFields();
    const pool = publicKey('pool');
    const quote = await encodeEcvrfQuote(connection, pool, fields);
    return requestEcvrfInstructions(connection, pool, fields.buyer, fields.requestId, signed(quote));
  },
  'ecvrf delivery': async () => {
    const proof = Buffer.from(String(args.proof), 'hex');
    const instruction = await settleEcvrfInstruction(
      connection,
      publicKey('payer'),
      publicKey('receipt'),
      proof,
    );
    return instruction ? [instruction] : [];
  },
  'ecvrf refund': async () => [
    await refundEcvrfInstruction(connection, publicKey('pool'), publicKey('receipt')),
  ],
  'ecvrf close': async () => [
    await closeEcvrfTicketInstruction(connection, publicKey('receipt'), publicKey('buyer')),
  ],
  'ecvrf replay': async () => {
    const { admission, candidates, settlement } = args.ecvrf as {
      admission: EcvrfAdmission;
      candidates: EcvrfCandidate[];
      settlement: EcvrfDelivery | null;
    };
    if (!settlement) {
      const proof = await proveEcvrfAdmission(connection, admission, Buffer.alloc(32, 79));
      assert.equal(Buffer.from(proof).toString('hex'), args.proof);
    } else {
      assert.equal(
        (await verifyEcvrfFinalizedDelivery(connection, admission, settlement, candidates)).asset,
        settlement.asset,
      );
      const { award, candidateInventory } = await verifyEcvrfFinalizedAward(
        connection,
        admission,
        settlement,
      );
      assert.equal(award.asset, settlement.asset);
      assert.equal(candidateInventory, 'unavailable');
      await assert.rejects(
        verifyEcvrfFinalizedAward(connection, admission, { ...settlement, signature: admission.signature }),
        /differs from finalized receipt and transaction/,
      );
      await assert.rejects(
        verifyEcvrfFinalizedDelivery(connection, admission, settlement, []),
        /Incomplete snapshot candidates/,
      );
      assert.throws(() =>
        verifyEcvrfDelivery(admission, { ...settlement, proof: '00'.repeat(80) }, candidates),
      );
      assert.throws(() =>
        verifyEcvrfDelivery(admission, { ...settlement, output: '00'.repeat(64) }, candidates),
      );
      assert.throws(() =>
        verifyEcvrfDelivery(admission, { ...settlement, commitment: '00'.repeat(32) }, candidates),
      );
      assert.throws(() =>
        verifyEcvrfDelivery(admission, { ...settlement, slotHash: '00'.repeat(32) }, candidates),
      );
      await assert.rejects(
        verifyEcvrfFinalizedAward(connection, admission, { ...settlement, slotHash: '00'.repeat(32) }),
        /Invalid RFC 9381 proof/,
      );
      // Two addresses of the one local validator stand in for independent RPC sources.
      const sources = ['127.0.0.1', 'localhost'].map((name) => {
        const url = new URL(rpc);
        url.hostname = name;
        return { name, connection: new Connection(url.href) };
      });
      const check = await readEcvrfSlotHash(sources, admission.acceptedSlot, settlement.slotHash);
      assert.equal(check.status, 'found', JSON.stringify(check));
      assert.throws(() =>
        verifyEcvrfDelivery(admission, { ...settlement, asset: admission.buyer }, candidates),
      );
      assert.throws(() => verifyEcvrfDelivery(admission, { ...settlement, position: 128 }, candidates));
      assert.throws(() => verifyEcvrfDelivery(admission, settlement, candidates.slice(1)));
      for (const field of ['seed', 'snapshot', 'publicKey'] as const)
        assert.throws(() =>
          verifyEcvrfDelivery({ ...admission, [field]: '00'.repeat(32) }, settlement, candidates),
        );
      assert.throws(() =>
        verifyEcvrfDelivery({ ...admission, quoteSignature: '00'.repeat(64) }, settlement, candidates),
      );
    }
    return [];
  },
  'claim ticket': async () => [await claimTicketInstruction(connection, publicKey('receipt'))],
  'initialize inventory and payments': async () => [
    await initializeInventory(connection, publicKey('admin')),
    await initializePaidInstruction(
      connection,
      publicKey('admin'),
      publicKey('quoteSigner'),
      publicKey('treasury'),
    ),
  ],
  'rotate payments': async () => [
    await updatePaidConfigInstruction(
      connection,
      publicKey('admin'),
      publicKey('quoteSigner'),
      publicKey('treasury'),
    ),
  ],
  'seed inventory': async () => {
    assert.ok(Array.isArray(args.metadataHash));
    return [
      await seedInstruction(
        connection,
        publicKey('admin'),
        Number(args.serial),
        String(args.name),
        Uint8Array.from(args.metadataHash),
      ),
    ];
  },
  'buyback quote': async () => {
    const receipt = publicKey('receipt');
    const ticket = await program.account.ticket.fetch(receipt);
    const quote = encodeBuybackOffer(receipt, ticket, publicKey('mint'), BigInt(String(args.expiresAt)));
    const { quoteSigner, signature } = signed(quote);
    return [
      Ed25519Program.createInstructionWithPublicKey({
        publicKey: quoteSigner.toBytes(),
        message: quote,
        signature,
      }),
    ];
  },
};

if (action === 'ecvrf capture proof' || action === 'ecvrf restore proof') {
  const accountReadsUnavailable = new Connection(rpc.href, {
    fetchMiddleware: (input, options, fetch) => {
      const { method } = JSON.parse(String(options?.body));
      assert.doesNotMatch(method, /Account/);
      fetch(input, options);
    },
  });
  assert(typeof args.purchaseSignature === 'string');
  const expected = { ticket: publicKey('receipt'), purchaseSignature: args.purchaseSignature };
  const options = { ...expected, closeSignature: args.closeSignature as string | undefined };
  const proof =
    action === 'ecvrf capture proof'
      ? await readEcvrfProof(accountReadsUnavailable, options)
      : await restoreEcvrfProof(accountReadsUnavailable, options);
  assert.deepEqual(await verifyEcvrfProof(accountReadsUnavailable, proof, expected), { status: 'verified' });
  console.log(JSON.stringify(proof));
  process.exit(0);
}

if (action === 'inventory root') {
  console.log(JSON.stringify(inventoryHash(args.coins as PoolPlan['coins'])));
  process.exit(0);
}

assert.ok(Object.hasOwn(builders, action));
const instructions = await builders[action as keyof typeof builders]();
console.log(
  JSON.stringify(
    instructions.map(({ programId, keys, data }) => ({
      program: programId.toBase58(),
      accounts: keys.map(({ pubkey, isWritable, isSigner }) => ({
        address: pubkey.toBase58(),
        isWritable,
        isSigner,
      })),
      data: data.toString('base64'),
    })),
  ),
);
