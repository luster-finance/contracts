import { TOKEN_2022_PROGRAM_ID } from '@solana/spl-token';
import { passed } from './outcomes';
import { testMachines } from './machines';
import { testTokenReservations } from './inventory-payments';
import payments from '../../client/idl/payments.json';
import assert from 'node:assert/strict';
import * as views from './draw-views';
import { readFileSync } from 'node:fs';
import { createPrivateKey, sign } from 'node:crypto';
import {
  Connection,
  Keypair,
  ComputeBudgetProgram,
  PublicKey,
  Transaction,
  TransactionInstruction,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  Ed25519Program,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  initializePaidInstruction,
  nativeMint,
  readPaidConfig,
  updatePaidConfigInstruction,
} from '../../client/payments.mjs';
import {
  inventorySize,
  oracleNetwork,
  oraoProgram,
  initializeInventory,
  seedInstruction,
  requestInstructions,
  readPool,
  readReceipt,
  nextSettlement,
  readOracleOutput,
  selectSerial,
  digest,
  encodeInventoryQuote,
  poolAddress,
  assetAddress,
  collectionAddress,
} from '../../client/inventory-draw.mjs';
import { deserializeAssetV1, MPL_CORE_PROGRAM_ID } from '@metaplex-foundation/mpl-core';
import { publicKey, lamports } from '@metaplex-foundation/umi';

const rpc = process.env.ANCHOR_PROVIDER_URL;
assert.ok(rpc);
assert.equal(new URL(rpc).hostname, '127.0.0.1');
const c = new Connection(rpc, 'confirmed');
const admin = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(process.env.ANCHOR_WALLET!, 'utf8'))),
);
const buyer = Keypair.generate(),
  oracle = Keypair.generate(),
  treasury = Keypair.generate();
let confirmation = { signature: '', at: 0 };
const send = (payer: Keypair, ...ix: TransactionInstruction[]) =>
  sendAndConfirmTransaction(
    c,
    new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }), ...ix),
    [payer],
    { commitment: 'confirmed' },
  ).then((signature) => {
    confirmation = { signature, at: performance.now() };
    return signature;
  });
const signBytes = (key: Keypair, data: Uint8Array) =>
  sign(
    null,
    data,
    createPrivateKey({
      format: 'der',
      type: 'pkcs8',
      key: Buffer.concat([
        Buffer.from('302e020100300506032b657004220420', 'hex'),
        key.secretKey.subarray(0, 32),
      ]),
    }),
  );
const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({
  pubkey,
  isWritable,
  isSigner,
});
const oracleIx = (name: string, keys: ReturnType<typeof meta>[], args = Buffer.alloc(0)) =>
  new TransactionInstruction({
    programId: oraoProgram,
    keys,
    data: Buffer.concat([digest('global:' + name).subarray(0, 8), args]),
  });
await send(
  admin,
  ...[buyer, treasury].map((k) =>
    SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: k.publicKey, lamports: 1e9 }),
  ),
);
const args = Buffer.alloc(77);
args.writeBigUInt64LE(300000n);
admin.publicKey.toBuffer().copy(args, 8);
args.writeUInt32LE(1, 40);
oracle.publicKey.toBuffer().copy(args, 44);
await send(
  admin,
  oracleIx(
    'init_network',
    [
      meta(admin.publicKey, true, true),
      meta(oracleNetwork, true),
      meta(treasury.publicKey),
      meta(SystemProgram.programId),
    ],
    args,
  ),
);
async function fulfillOracle(seed: Uint8Array, randomness: PublicKey) {
  const sig = signBytes(oracle, Buffer.from(seed));
  await send(
    admin,
    Ed25519Program.createInstructionWithPublicKey({
      publicKey: oracle.publicKey.toBytes(),
      message: Uint8Array.from(seed),
      signature: sig,
    }),
    oracleIx('fulfill_v2', [
      meta(admin.publicKey, true, true),
      meta(SYSVAR_INSTRUCTIONS_PUBKEY),
      meta(oracleNetwork, true),
      meta(randomness, true),
      meta(buyer.publicKey, true),
      meta(SystemProgram.programId),
    ]),
  );
  return sig;
}
await testMachines(c, admin, buyer, treasury.publicKey, fulfillOracle);
// A regular wallet cannot initialize either singleton or fund its accounts.
await assert.rejects(send(buyer, await initializeInventory(c, buyer.publicKey)), /ConstraintRaw/);
assert.equal(await readPool(c), null);
assert.equal(await c.getAccountInfo(collectionAddress), null);
await assert.rejects(
  send(buyer, await initializePaidInstruction(c, buyer.publicKey, oracle.publicKey, treasury.publicKey)),
  /Unauthorized/,
);
assert.equal(await readPaidConfig(c), null);
await send(
  admin,
  await initializeInventory(c, admin.publicKey),
  await initializePaidInstruction(c, admin.publicKey, oracle.publicKey, admin.publicKey),
);
const initialConfig = await readPaidConfig(c);
assert.ok(initialConfig);
// Confirm the rejection on-chain. The signing wallet pays the network fee.
const block = await c.getLatestBlockhash('confirmed');
const rotate = await updatePaidConfigInstruction(c, buyer.publicKey, buyer.publicKey, buyer.publicKey);
const rejected = await c.sendTransaction(
  new Transaction({ ...block, feePayer: buyer.publicKey }).add(rotate),
  [buyer],
  { skipPreflight: true },
);
const result = await c.confirmTransaction({ ...block, signature: rejected }, 'confirmed');
const unauthorized = payments.errors.find((error) => error.name === 'Unauthorized');
assert.ok(unauthorized);
assert.deepEqual(result.value.err, { InstructionError: [0, { Custom: unauthorized.code }] });
assert.deepEqual(await readPaidConfig(c), initialConfig);
await send(admin, await updatePaidConfigInstruction(c, admin.publicKey, admin.publicKey, treasury.publicKey));
const configured = await readPaidConfig(c);
assert.ok(configured);
assert.ok(configured.admin.equals(admin.publicKey));
assert.ok(configured.quoteSigner.equals(admin.publicKey) && configured.treasury.equals(treasury.publicKey));
const unseeded = await readPool(c);
await assert.rejects(
  send(buyer, await seedInstruction(c, buyer.publicKey, 1, 'Coin 1', digest('1'))),
  /ConstraintHasOne/,
);
assert.deepEqual(await readPool(c), unseeded);
assert.equal(await c.getAccountInfo(assetAddress(1)), null);
for (let i = 1; i <= inventorySize; i += 5) {
  await send(
    admin,
    ...(await Promise.all(
      Array.from({ length: 5 }, (_, j) =>
        seedInstruction(c, admin.publicKey, i + j, 'Coin ' + (i + j), digest(String(i + j))),
      ),
    )),
  );
}
assert.equal((await readPool(c))?.available.toString(), ((1n << 100n) - 1n).toString());
async function readAsset(serial: number) {
  const asset = assetAddress(serial),
    info = await c.getAccountInfo(asset);
  assert.ok(info);
  return deserializeAssetV1({
    publicKey: publicKey(asset.toString()),
    owner: MPL_CORE_PROGRAM_ID,
    data: info.data,
    lamports: lamports(info.lamports),
    executable: false,
  });
}
const ids = [crypto.randomUUID(), crypto.randomUUID()].map((s) => Buffer.from(s.replaceAll('-', ''), 'hex'));
const quoteFields = {
  buyer: buyer.publicKey,
  mint: nativeMint,
  amount: 15000n,
  treasury: treasury.publicKey,
  expiresAt: Math.floor(Date.now() / 1000) + 600,
  requestId: ids[1],
};
const quote = encodeInventoryQuote(quoteFields);
const paid = { quote, signature: signBytes(admin, quote), quoteSigner: admin.publicKey };
const requests = await Promise.all(
  ids.map((id, i) => requestInstructions(c, buyer.publicKey, id, i ? paid : null)),
);
const baseline = await c.getBalance(treasury.publicKey);
const expired = encodeInventoryQuote({ ...quoteFields, expiresAt: 0 });
const expiredRequest = await requestInstructions(c, buyer.publicKey, ids[1], {
  quote: expired,
  signature: signBytes(admin, expired),
  quoteSigner: admin.publicKey,
});
await assert.rejects(send(buyer, ...expiredRequest), /QuoteExpired/);
await assert.rejects(send(buyer, requests[1][1]), /MissingQuoteSignature/);
assert.equal((await readPool(c))?.queue.length, 0);
assert.equal(await c.getBalance(treasury.publicKey), baseline);
const [, competing] = await Promise.all([
  send(buyer, ...requests[0]),
  Promise.allSettled(
    [1, 2].map((microLamports) =>
      send(buyer, ComputeBudgetProgram.setComputeUnitPrice({ microLamports }), ...requests[1]),
    ),
  ),
]);
assert.equal(competing.filter((r) => r.status === 'fulfilled').length, 1);
const duplicate = competing.find((r) => r.status === 'rejected');
assert.match(String(duplicate?.reason), /already in use|InstructionError.*"Custom":0/);
const pool = await readPool(c);
assert.ok(pool);
assert.equal(pool.queue.length, 2);
assert.equal(await c.getBalance(treasury.publicKey), baseline + 615000);
assert.equal(await nextSettlement(c, admin.publicKey), null);
for (const address of pool.queue.toReversed()) {
  const observe = await views.observeFulfillment(address.toBase58());
  const receipt = await readReceipt(c, address);
  assert.ok(receipt);
  const sig = await fulfillOracle(Uint8Array.from(receipt.seed), receipt.randomness);
  assert.deepEqual(await readOracleOutput(c, receipt), sig);
  if (address.equals(pool.queue[1])) assert.equal(await nextSettlement(c, admin.publicKey), null);
  const expected = address.equals(pool.queue[0])
    ? assetAddress(selectSerial(sig, pool.available)).toBase58()
    : null;
  await observe(confirmation, sig.toString('hex'), expected);
}
const winners = new Set<string>();
for (const address of pool.queue) {
  const settlement = await nextSettlement(c, admin.publicKey);
  assert.ok(settlement);
  const { receipt, serial, asset, instruction } = settlement;
  assert.ok(receipt.equals(address));
  const before = await readAsset(serial);
  assert.equal(before.owner, poolAddress.toString());
  assert.equal(before.updateAuthority.address, collectionAddress.toString());
  const signature = await send(admin, instruction);
  await views.checkSettlement(address.toBase58(), signature, asset.toBase58(), buyer.publicKey.toBase58());
  const after = await readAsset(serial);
  assert.equal(after.owner, buyer.publicKey.toString());
  assert.equal(after.name, before.name);
  const saved = await readReceipt(c, address);
  assert.ok(saved);
  const output = await readOracleOutput(c, saved);
  assert.ok(output);
  assert.equal(selectSerial(output, saved.before), serial);
  await assert.rejects(
    send(admin, ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 2 }), instruction),
  );
  passed(saved.amount.isZero() ? 'free inventory draw' : 'SOL inventory draw', signature);
  winners.add(asset.toString());
}
assert.equal(winners.size, 2);
assert.equal(await nextSettlement(c, admin.publicKey), null);
// Reserve every remaining ticket; the 101st request must fail before the oracle fee.
const tokenReservations = await testTokenReservations(c, admin, buyer, treasury.publicKey, (quote) =>
  signBytes(admin, quote),
);
for (let i = winners.size + tokenReservations.length; i < inventorySize; i += 3) {
  const batch = await Promise.all(
    Array.from({ length: Math.min(3, inventorySize - i) }, () =>
      requestInstructions(c, buyer.publicKey, crypto.getRandomValues(new Uint8Array(16))),
    ),
  );
  await send(buyer, ...batch.flat());
}
const before = await c.getBalance(treasury.publicKey);
await assert.rejects(
  send(buyer, ...(await requestInstructions(c, buyer.publicKey, crypto.getRandomValues(new Uint8Array(16))))),
);
assert.equal((await readPool(c))?.queue.length, 100);
await views.checkInventory(poolAddress.toBase58(), buyer.publicKey.toBase58(), winners);
assert.equal(await c.getBalance(treasury.publicKey), before);
console.log(
  'Inventory minted 100, validated concurrent free/paid reservations, reverse oracle fulfillment, FIFO transfer, retry and exhaustion.',
);

for (const { receipt: splReceipt, tokenProgram } of tokenReservations) {
  const pending = await readReceipt(c, splReceipt);
  assert.ok(pending);
  await fulfillOracle(Uint8Array.from(pending.seed), pending.randomness);
  const splSettlement = await nextSettlement(c, admin.publicKey);
  assert.ok(splSettlement && splSettlement.receipt.equals(splReceipt));
  const splSignature = await send(admin, splSettlement.instruction);
  const settled = await readReceipt(c, splReceipt);
  assert.ok(settled && settled.serial === splSettlement.serial);
  assert.equal((await readAsset(splSettlement.serial)).owner, buyer.publicKey.toBase58());
  await views.checkSettlement(
    splReceipt.toBase58(),
    splSignature,
    splSettlement.asset.toBase58(),
    buyer.publicKey.toBase58(),
  );
  passed(
    tokenProgram.equals(TOKEN_2022_PROGRAM_ID) ? 'Token-2022 inventory draw' : 'SPL inventory draw',
    splSignature,
  );
}
