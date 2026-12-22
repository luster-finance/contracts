import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BorshInstructionCoder, Program } from '@anchor-lang/core';
import { Connection, Ed25519Program, Keypair, PublicKey } from '@solana/web3.js';
import {
  claimTicketInstruction,
  classifyEcvrfPurchaseError,
  closeFixedOracleRequestsInstruction,
  encodeBuybackOffer,
  encodeEcvrfQuote,
  readEcvrfDraw,
  readFixedEcvrfAdmission,
  requestEcvrfInstructions,
  settleEcvrfInstruction,
  refundEcvrfInstruction,
  verifyEcvrfDelivery,
  verifyEcvrfFinalizedAward,
  verifyEcvrfFinalizedDelivery,
  type EcvrfAdmission,
  type EcvrfCandidate,
  type EcvrfDelivery,
  encodeInventoryQuote,
  encodeMachineQuote,
  encodeMagicQuote,
  fulfillMagicInstruction,
  initializeInventory,
  nextSettlement,
  refundMagicInstruction,
  requestInstructions,
  requestMagicInstructions,
  seedInstruction,
} from '../../client/gacha.mjs';
import idl from '../../client/idl/gacha.json';
import previousIdl from '../../client/idl/inventory_draw.json';
import { inventoryProgram, nextSettlement as previousSettlement } from '../../client/inventory-draw.mjs';
import { initializePaidInstruction, updatePaidConfigInstruction } from '../../client/payments.mjs';
import type { Gacha } from '../../client/types/gacha';
import { proveEcvrfAdmission } from '../../scripts/ecvrf-prover';
import type { InventoryDraw } from '../../client/types/inventory_draw';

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

async function magicRequest() {
  const fields = quoteFields();
  const pool = publicKey('pool');
  const queue = publicKey('queue');
  const quote = await encodeMagicQuote(connection, pool, queue, fields);
  return requestMagicInstructions(connection, pool, fields.buyer, fields.requestId, queue, signed(quote));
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
  'close fixed oracle requests': async () => [
    await closeFixedOracleRequestsInstruction(connection, publicKey('admin')),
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
        verifyEcvrfDelivery(admission, { ...settlement, asset: admission.buyer }, candidates),
      );
      assert.throws(() => verifyEcvrfDelivery(admission, { ...settlement, position: 128 }, candidates));
      assert.throws(() => verifyEcvrfDelivery(admission, settlement, candidates.slice(1)));
      for (const field of ['input', 'snapshot', 'publicKey'] as const)
        assert.throws(() =>
          verifyEcvrfDelivery({ ...admission, [field]: '00'.repeat(32) }, settlement, candidates),
        );
      assert.throws(() =>
        verifyEcvrfDelivery({ ...admission, quoteSignature: '00'.repeat(64) }, settlement, candidates),
      );
    }
    return [];
  },
  'magic purchase': magicRequest,
  'magic rejects pending ORAO': async () => {
    await assert.rejects(magicRequest(), /pending ORAO/);
    return [];
  },
  'weighted magic delivery': async () => [
    await fulfillMagicInstruction(connection, publicKey('payer'), publicKey('receipt'), null),
  ],
  'magic refund': async () => [
    await refundMagicInstruction(connection, publicKey('pool'), publicKey('receipt')),
  ],
  'claim ticket': async () => [await claimTicketInstruction(connection, publicKey('receipt'))],
  'fixed settlement': async () => {
    const settlement = await nextSettlement(connection, publicKey('payer'));
    if (!settlement) return [];
    assert.equal(settlement.receipt.toBase58(), args.receipt);
    assert.equal(settlement.serial, args.serial);
    assert.equal(settlement.asset.toBase58(), args.asset);
    if (args.oraoRandomness) {
      const previous = new Program<InventoryDraw>(previousIdl, { connection });
      assert.ok(previous.programId.equals(inventoryProgram));
      const receipt = await previous.account.receipt.fetch(settlement.receipt);
      assert.equal(receipt.randomness.toBase58(), args.oraoRandomness);
      assert.equal(receipt.serial, 0);
      const instruction = new BorshInstructionCoder(previous.idl).decode(settlement.instruction.data);
      assert.equal(instruction?.name, 'settle');
      assert.deepEqual(await previousSettlement(connection, publicKey('payer')), settlement);
    }
    return [settlement.instruction];
  },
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
  'orao purchase': async () => {
    const fields = quoteFields();
    const paid = args.paid
      ? signed(encodeInventoryQuote({ ...fields, treasury: publicKey('treasury') }))
      : null;
    return requestInstructions(connection, fields.buyer, fields.requestId, paid);
  },
  'orao machine quote': async () => {
    const pool = publicKey('pool');
    const quote = encodeMachineQuote(pool, await program.account.machine.fetch(pool), quoteFields());
    const { quoteSigner, signature } = signed(quote);
    return [
      Ed25519Program.createInstructionWithPublicKey({
        publicKey: quoteSigner.toBytes(),
        message: quote,
        signature,
      }),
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
