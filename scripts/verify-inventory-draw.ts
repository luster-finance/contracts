import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { utils } from '@anchor-lang/core';
import { z } from 'zod';
import {
  Connection,
  Ed25519Program,
  type ParsedInstruction,
  type PartiallyDecodedInstruction,
  PublicKey,
} from '@solana/web3.js';
import { coreProgram } from '../client/payments.mjs';
import {
  assetAddress,
  collectionAddress,
  digest,
  inventoryProgram,
  inventorySize,
  oracleAddress,
  oraoProgram,
  poolAddress,
  readPool,
  readReceipt,
  readOracleOutput,
  readMagicResult,
  magicResultAddress,
  receiptAddress,
  selectSerial,
  appendInventoryHash,
} from '../client/inventory-draw.mjs';
import networks from '../client/clusters.json' with { type: 'json' };

// A read-only replay of a finalized draw, including its provider's individual signatures.
const [manifestPath, receiptKey] = process.argv.slice(2);
if (!manifestPath || !receiptKey) {
  console.error(
    'Usage: bun scripts/verify-inventory-draw.ts <deployment manifest.json> <Devnet receipt address>',
  );
  process.exit(2);
}
const file = Bun.file(manifestPath);
if (!(await file.exists())) {
  console.error(
    'Missing deployment manifest: ' + manifestPath + '. Supply the manifest from the target deployment.',
  );
  process.exit(2);
}
const manifest = z
  .object({
    genesisHash: z.literal(networks.devnet.genesisHash),
    program: z.literal(inventoryProgram.toBase58()),
    pool: z.literal(poolAddress.toBase58()),
    collection: z.literal(collectionAddress.toBase58()),
    inventoryHash: z.string().regex(/^[a-f\d]{64}$/),
    assets: z
      .array(
        z.object({
          serial: z.number().int(),
          asset: z.string(),
          name: z.string(),
          mintSignature: z.string(),
          metadataSha256: z.string().regex(/^[a-f\d]{64}$/),
        }),
      )
      .length(inventorySize),
    beforeFirstDraw: z.object({ slot: z.number().int().nonnegative() }),
    oracleNetwork: z.object({ authorities: z.array(z.string()).min(1) }),
  })
  .parse(await file.json());
let root = Buffer.alloc(32);
for (const [i, row] of manifest.assets.entries()) {
  assert.equal(row.serial, i + 1);
  assert.equal(assetAddress(row.serial).toString(), row.asset);
  root = appendInventoryHash(root, row.serial, Buffer.from(row.metadataSha256, 'hex'));
}
assert.equal(
  root.toString('hex'),
  manifest.inventoryHash,
  'Manifest root differs from the current inventory commitment. Use the verifier from the deployment commit.',
);
const address = new PublicKey(receiptKey);
const c = new Connection(process.env.DEVNET_READ_RPC || networks.devnet.rpc, 'finalized');
assert.equal(await c.getGenesisHash(), manifest.genesisHash);
const pool = await readPool(c),
  receipt = await readReceipt(c, address);
assert.ok(pool, 'Pool is missing');
assert.ok(receipt && receipt.serial > 0, 'The requested receipt is pending or missing');
assert.ok(receiptAddress(receipt.buyer, Uint8Array.from(receipt.requestId)).equals(address));
assert.deepEqual(Buffer.from(pool.root), root);
assert.deepEqual(Buffer.from(receipt.root), root);
const { seed, randomness } = oracleAddress(root, address);
assert.deepEqual(Buffer.from(receipt.seed), seed);
assert.ok(receipt.randomness.equals(randomness));
assert.ok(pool.queue[receipt.sequence].equals(address));
const output = await readOracleOutput(c, receipt);
assert.ok(output);

let mask = (1n << BigInt(manifest.assets.length)) - 1n;
for (const previous of pool.queue.slice(0, receipt.sequence)) {
  const sidecar = await c.getAccountInfo(magicResultAddress(previous));
  if (sidecar?.owner.equals(inventoryProgram)) {
    const result = await readMagicResult(c, previous);
    assert.ok(result.receipt.equals(previous) && result.acceptedSlot);
    assert.deepEqual(Buffer.from(result.root), root);
    assert.equal(result.selectionInventory?.toString(), mask.toString());
    const serial = selectSerial(Uint8Array.from(result.output), mask);
    mask &= ~(1n << BigInt(serial - 1));
    continue;
  }
  const earlier = await readReceipt(c, previous);
  assert.ok(earlier);
  const earlierOutput = await readOracleOutput(c, earlier);
  assert.ok(earlierOutput);
  const serial = selectSerial(earlierOutput, mask);
  assert.equal(earlier.serial, serial);
  mask &= ~(1n << BigInt(serial - 1));
}
assert.equal(receipt.before.toString(), mask.toString());
const serial = selectSerial(output, mask);
assert.equal(serial, receipt.serial);
const item = manifest.assets[serial - 1];
const parsed = async (sig: string) => {
  const tx = await c.getParsedTransaction(sig, {
    commitment: 'finalized',
    maxSupportedTransactionVersion: 0,
  });
  assert.ok(tx && tx.meta && tx.meta.err === null, 'Finalized transaction unavailable: ' + sig);
  return tx;
};
const tag = (
  ix: ParsedInstruction | PartiallyDecodedInstruction,
  program: PublicKey,
  disc: Uint8Array,
): ix is PartiallyDecodedInstruction =>
  ix.programId.equals(program) &&
  'data' in ix &&
  Buffer.from(utils.bytes.bs58.decode(ix.data)).subarray(0, disc.length).equals(disc);
const discriminator = (name: string) => digest('global:' + name).subarray(0, 8);
const coreCpis = (tx: Awaited<ReturnType<typeof parsed>>, outer: number, disc: number) =>
  tx.meta?.innerInstructions
    ?.find((x) => x.index === outer)
    ?.instructions.filter((ix): ix is PartiallyDecodedInstruction =>
      tag(ix, coreProgram, Buffer.from([disc])),
    ) ?? [];
const creation = await parsed(item.mintSignature);
const seedI = creation.transaction.message.instructions.findIndex(
  (ix) =>
    tag(ix, inventoryProgram, discriminator('seed')) && ix.accounts.some((k) => k.toString() === item.asset),
);
assert.ok(seedI >= 0);
const minted = coreCpis(creation, seedI, 20);
assert.equal(minted.length, 1);
assert.equal(minted[0].accounts[0].toString(), item.asset);
assert.ok(minted[0].accounts[1].equals(collectionAddress));
assert.ok(minted[0].accounts[4].equals(poolAddress));
const signatures = async (key: PublicKey) =>
  (await c.getSignaturesForAddress(key, { limit: 100 }, 'finalized')).filter((s) => !s.err);
const history = await signatures(address);
let requestSignature, settleSignature, requestSlot, settleSlot;
for (const entry of history) {
  const tx = await parsed(entry.signature);
  const instructions = tx.transaction.message.instructions;
  const matches = (name: string) =>
    instructions.findIndex(
      (ix) => tag(ix, inventoryProgram, discriminator(name)) && ix.accounts.some((k) => k.equals(address)),
    );
  const req = matches('request'),
    settle = matches('settle');
  if (req >= 0) {
    assert.ok(
      tx.meta?.innerInstructions
        ?.find((x) => x.index === req)
        ?.instructions.some(
          (ix) =>
            tag(ix, oraoProgram, discriminator('request_v2')) &&
            ix.accounts.some((k) => k.equals(randomness)),
        ),
    );
    requestSignature = entry.signature;
    requestSlot = tx.slot;
  }
  if (settle >= 0) {
    const transfer = coreCpis(tx, settle, 14);
    assert.equal(transfer.length, 1);
    const [asset, collection, , authority, buyer] = transfer[0].accounts;
    assert.equal(asset.toString(), item.asset);
    assert.ok(collection.equals(collectionAddress));
    assert.ok(authority.equals(poolAddress));
    assert.ok(buyer.equals(receipt.buyer));
    assert.equal(coreCpis(tx, settle, 20).length, 0);
    settleSignature = entry.signature;
    settleSlot = tx.slot;
  }
  if (requestSignature && settleSignature) break;
}
assert.ok(
  requestSignature &&
    settleSignature &&
    creation.slot <= manifest.beforeFirstDraw.slot &&
    requestSlot !== undefined &&
    settleSlot !== undefined &&
    manifest.beforeFirstDraw.slot <= requestSlot &&
    requestSlot <= settleSlot,
);
const authorities = new Set(manifest.oracleNetwork.authorities);
const contributions = new Map();
const combined = Buffer.alloc(64);
for (const entry of await signatures(randomness)) {
  if (entry.signature === requestSignature) continue;
  const tx = await parsed(entry.signature);
  const instructions = tx.transaction.message.instructions;
  for (const [i, ix] of instructions.entries()) {
    if (!tag(ix, oraoProgram, discriminator('fulfill_v2')) || !ix.accounts.some((k) => k.equals(randomness)))
      continue;
    const ed = instructions[i - 1];
    assert.ok(ed?.programId.equals(Ed25519Program.programId) && 'data' in ed);
    const data = Buffer.from(utils.bytes.bs58.decode(ed.data));
    const offset = (n: number) => data.readUInt16LE(2 + n * 2);
    assert.equal(data[0], 1);
    for (const n of [1, 3, 6]) assert.equal(offset(n), 65535);
    const pubkey = new PublicKey(data.subarray(offset(2), offset(2) + 32)),
      signature = data.subarray(offset(0), offset(0) + 64);
    assert.equal(offset(5), 32);
    assert.deepEqual(data.subarray(offset(4), offset(4) + 32), seed);
    const key = pubkey.toString();
    assert.ok(authorities.has(key), 'Unrecognized provider authority in captured epoch');
    assert.ok(!contributions.has(key));
    const spki = createPublicKey({
      format: 'der',
      type: 'spki',
      key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pubkey.toBuffer()]),
    });
    assert.ok(verify(null, seed, spki, signature));
    contributions.set(key, {
      authority: key,
      signature: signature.toString('hex'),
      transaction: entry.signature,
    });
    for (let j = 0; j < 64; j++) combined[j] ^= signature[j];
  }
}
assert.ok(contributions.size >= Math.floor((authorities.size * 2) / 3) + 1);
assert.deepEqual(combined, output);
console.log(
  JSON.stringify(
    {
      cluster: 'devnet',
      receipt: address.toString(),
      buyer: receipt.buyer.toString(),
      requestId: Buffer.from(receipt.requestId).toString('hex'),
      sequence: receipt.sequence,
      inventoryHash: root.toString('hex'),
      availableBefore: mask.toString(),
      mintSignature: item.mintSignature,
      mintSlot: creation.slot,
      requestSignature,
      requestSlot,
      randomness: randomness.toString(),
      seed: seed.toString('hex'),
      output: output.toString('hex'),
      providerResponses: [...contributions.values()],
      settleSignature,
      settleSlot,
      serial,
      asset: item.asset,
      name: item.name,
      paymentMint: receipt.paymentMint.toString(),
      amount: receipt.amount.toString(),
    },
    null,
    2,
  ),
);
