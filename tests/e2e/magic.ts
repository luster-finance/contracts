import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import bs58 from 'bs58';
import { BN, Program } from '@anchor-lang/core';
import {
  Connection,
  ComputeBudgetProgram,
  Ed25519Program,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  createMint,
  getAccount,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from '@solana/spl-token';
import {
  deserializeAssetV1,
  getCreateV2InstructionDataSerializer,
  MPL_CORE_PROGRAM_ID,
} from '@metaplex-foundation/mpl-core';
import { lamports, publicKey } from '@metaplex-foundation/umi';
import type { InventoryDraw } from '../../client/types/inventory_draw';
import idl from '../../client/idl/inventory_draw.json';
import {
  associatedTokenAddress,
  coreProgram,
  initializePaidInstruction,
  nativeMint,
} from '../../client/payments.mjs';
import {
  assetAddress,
  claimTicketInstruction,
  digest,
  encodeMagicQuote,
  encodeBuybackOffer,
  fulfillMagicInstruction,
  initializeInventory,
  inventoryProgram,
  machineAddress,
  machinePrize,
  machineTicket,
  magicProgram,
  magicResultAddress,
  nextSettlement,
  poolAddress,
  readMagicResult,
  readPool,
  readReceipt,
  requestInstructions,
  refundMagicInstruction,
  replayMachineDraw,
  requestMagicInstructions,
  seedInstruction,
  selectSerial,
} from '../../client/inventory-draw.mjs';
import type { Draw, Entities } from '../../indexer/model';
import { waitForSnapshot } from './indexer';
import { startOrao } from './orao';

const rpc = process.env.ANCHOR_PROVIDER_URL!;
assert.equal(new URL(rpc).hostname, '127.0.0.1');
const c = new Connection(rpc, 'confirmed');
const admin = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(process.env.ANCHOR_WALLET!, 'utf8'))),
);
const buyer = Keypair.generate(),
  merchant = Keypair.generate();
const owner = admin.publicKey,
  wallet = buyer.publicKey,
  treasury = merchant.publicKey;
const program = new Program<InventoryDraw>(idl, { connection: c });
const systemProgram = SystemProgram.programId;
const queue = PublicKey.findProgramAddressSync(
  [Buffer.from('queue'), owner.toBytes(), Buffer.of(0)],
  magicProgram,
)[0];
const hostEnv = { ...process.env };
for (const k of ['VRF_ORACLE_HTTP_PORT', 'LASERSTREAM_API_KEY', 'LASERSTREAM_ENDPOINT']) delete hostEnv[k];
const secret = bs58.encode(admin.secretKey);
const cli = (...args: string[]) =>
  execFileSync('.demo/vrf/oracle/debug/vrf-cli', ['--rpc-url', rpc, ...args], {
    env: { ...hostEnv, KEYPAIR_BASE58: secret },
    encoding: 'utf8',
  });
cli('initialize');
const key = /Derived pubkey.*\s(\S+)/.exec(cli('derive-pubkey'))?.[1];
assert.ok(key);
cli('add-oracle', '--identity', owner.toString(), '--oracle-pubkey', key);
cli('initialize-oracle-queue', '--identity', owner.toString(), '--index', '0');
const start = () =>
  Bun.spawn(
    [
      '.demo/vrf/oracle/debug/vrf-oracle',
      '--rpc-url',
      rpc,
      '--websocket-url',
      rpc.replace('http:', 'ws:').replace(/:\d+$/, ':' + (Number(new URL(rpc).port) + 1)),
    ],
    {
      env: { ...hostEnv, VRF_ORACLE_IDENTITY: secret, RUST_LOG: 'info' },
      stdout: 'ignore',
      stderr: 'inherit',
    },
  );
let oracle: ReturnType<typeof start> | null = null;
async function stop() {
  if (oracle) {
    assert.equal(oracle.exitCode, null, 'official oracle exited unexpectedly');
    oracle.kill('SIGTERM');
    await oracle.exited;
    oracle = null;
  }
}
let nonce = 0;
const send = (signers: Keypair[], ...ix: TransactionInstruction[]) =>
  sendAndConfirmTransaction(
    c,
    new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 1_000_000 - ++nonce }), ...ix),
    signers,
    { commitment: 'confirmed', preflightCommitment: 'confirmed' },
  );
async function finalized(sig: string) {
  assert.equal((await c.confirmTransaction(sig, 'finalized')).value.err, null);
  const tx = await c.getTransaction(sig, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
  assert.ok(tx?.meta && tx.meta.err === null);
  return tx;
}
const balance = async (key: PublicKey) => BigInt(await c.getBalance(key, 'finalized'));
async function ownerOf(asset: PublicKey) {
  const info = await c.getAccountInfo(asset, 'finalized');
  assert.ok(info && info.owner.equals(coreProgram));
  return deserializeAssetV1({
    publicKey: publicKey(asset.toString()),
    owner: MPL_CORE_PROGRAM_ID,
    data: info.data,
    lamports: lamports(info.lamports),
    executable: false,
  }).owner.toString();
}
const machine = machineAddress(91n);
const price = 120_000n;
await send(
  [admin],
  ...[wallet, treasury].map((toPubkey) =>
    SystemProgram.transfer({ fromPubkey: owner, toPubkey, lamports: 2e9 }),
  ),
  await initializeInventory(c, owner),
  await initializePaidInstruction(c, owner, owner, treasury),
);
const mint = await createMint(c, admin, owner, null, 6);
const token22 = await createMint(c, admin, owner, null, 6, undefined, undefined, TOKEN_2022_PROGRAM_ID);
const mintProgram = (m: PublicKey) => (m.equals(token22) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID);
async function ata(m: PublicKey, who: PublicKey) {
  return (
    await getOrCreateAssociatedTokenAccount(
      c,
      admin,
      m,
      who,
      true,
      'confirmed',
      { commitment: 'confirmed' },
      mintProgram(m),
    )
  ).address;
}
for (const m of [mint, token22]) {
  const dest = await ata(m, wallet);
  await mintTo(c, admin, m, dest, admin, price * 10n, [], { commitment: 'confirmed' }, mintProgram(m));
  await ata(m, treasury);
}
await send(
  [admin],
  await program.methods
    .createMachine(new BN(91), owner, owner, treasury, new BN(price.toString()), {
      weights: [1, 1, 1, 1],
      buybackBps: 2500,
      timeoutSlots: new BN(87),
    })
    .accountsStrict({
      payer: owner,
      authority: owner,
      pool: machine,
      program: inventoryProgram,
      programData: PublicKey.findProgramAddressSync(
        [inventoryProgram.toBytes()],
        new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'),
      )[0],
      currencyMint: mint,
      systemProgram,
    })
    .instruction(),
);
await send(
  [admin],
  await program.methods
    .updateMachine(
      owner,
      owner,
      treasury,
      { weights: [1, 1, 1, 1], buybackBps: 2500, timeoutSlots: new BN(87) },
      false,
    )
    .accountsStrict({ pool: machine, admin: owner })
    .instruction(),
);
const vault = await ata(mint, machine);
await mintTo(c, admin, mint, vault, admin, 50_000n, [], { commitment: 'confirmed' });
const assets: PublicKey[] = [];
for (let pos = 0; pos < 2; pos++) {
  const asset = Keypair.generate();
  const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({
    pubkey,
    isWritable,
    isSigner,
  });
  await send(
    [admin, asset],
    new TransactionInstruction({
      programId: coreProgram,
      keys: [
        meta(asset.publicKey, true, true),
        meta(coreProgram),
        meta(coreProgram),
        meta(owner, true, true),
        meta(owner),
        meta(machine),
        meta(systemProgram),
        meta(coreProgram),
      ],
      data: Buffer.from(
        getCreateV2InstructionDataSerializer().serialize({
          name: 'Draw prize',
          uri: 'https://example.org/prize',
        }),
      ),
    }),
    await program.methods
      .registerPrize(0, pos, new BN(200000))
      .accountsStrict({
        payer: owner,
        admin: owner,
        pool: machine,
        prize: machinePrize(machine, 0, pos),
        core: { asset: asset.publicKey, coreProgram, collection: null },
        systemProgram,
      })
      .instruction(),
  );
  assets.push(asset.publicKey);
}
for (let i = 1; i <= 100; i += 5)
  await send(
    [admin],
    ...(await Promise.all(
      Array.from({ length: 5 }, (_, offset) =>
        seedInstruction(c, owner, i + offset, 'Coin ' + (i + offset), digest(String(i + offset))),
      ),
    )),
  );

async function preparePurchase(pool: PublicKey, m: PublicKey, quoteSigner = admin) {
  const requestId = randomBytes(16),
    receipt = machineTicket(pool, wallet, requestId),
    result = magicResultAddress(receipt);
  if (!m.equals(nativeMint)) await ata(m, receipt);
  const quote = await encodeMagicQuote(c, pool, queue, {
    buyer: wallet,
    requestId,
    mint: m,
    amount: price,
    expiresAt: Math.floor(Date.now() / 1000) + 300,
  });
  const signed = Ed25519Program.createInstructionWithPrivateKey({
    privateKey: quoteSigner.secretKey,
    message: quote,
  });
  const signature = signed.data.subarray(signed.data.readUInt16LE(2), signed.data.readUInt16LE(2) + 64);
  const ix = await requestMagicInstructions(c, pool, wallet, requestId, queue, {
    quote,
    quoteSigner: quoteSigner.publicKey,
    signature,
    tokenProgram: mintProgram(m),
  });
  return { pool, m, receipt, result, ix };
}
async function purchase(pool: PublicKey, m: PublicKey) {
  const order = await preparePurchase(pool, m);
  return { ...order, request: await send([buyer], ...order.ix) };
}
type Order = Awaited<ReturnType<typeof purchase>>;
const accountBalance = (m: PublicKey, who: PublicKey) =>
  m.equals(nativeMint)
    ? balance(who)
    : getAccount(c, associatedTokenAddress(who, m, mintProgram(m)), 'finalized', mintProgram(m)).then(
        (x) => x.amount,
      );
async function checkPurchase(o: Order) {
  const tx = await finalized(o.request);
  const keys = tx.transaction.message.staticAccountKeys;
  const delta = (k: PublicKey) => {
    const i = keys.findIndex((x) => x.equals(k));
    assert.ok(i >= 0);
    return tx.meta!.postBalances[i] - tx.meta!.preBalances[i];
  };
  assert.equal(delta(queue), 500000);
  const receiptRent = await c.getMinimumBalanceForRentExemption(
    (await c.getAccountInfo(o.receipt))!.data.length,
  );
  const resultRent = await c.getMinimumBalanceForRentExemption(
    (await c.getAccountInfo(o.result))!.data.length,
  );
  assert.equal(delta(o.result), resultRent);
  assert.equal(delta(o.receipt), receiptRent + (o.m.equals(nativeMint) ? Number(price) : 0));
  assert.equal(
    -delta(wallet),
    tx.meta!.fee + 500000 + receiptRent + resultRent + (o.m.equals(nativeMint) ? Number(price) : 0),
  );
  if (!o.m.equals(nativeMint)) assert.equal(await accountBalance(o.m, o.receipt), price);
  assert.ok(tx.meta!.logMessages?.some((line) => line === 'Program ' + magicProgram + ' success'));
  const t = await program.account.ticket.fetch(o.receipt, 'finalized'),
    r = await readMagicResult(c, o.receipt);
  assert.ok(
    t.buyer.equals(wallet) &&
      t.pool.equals(o.pool) &&
      t.paymentMint.equals(o.m) &&
      t.randomness.equals(o.result) &&
      r.queue.equals(queue) &&
      r.receipt.equals(o.receipt),
  );
  assert.deepEqual(t.seed, r.seed);
  const timeout = o.pool.equals(poolAddress)
    ? 96
    : (await program.account.machine.fetch(o.pool)).policy.timeoutSlots.toNumber();
  assert.equal(t.deadlineSlot.toNumber(), tx.slot + timeout);
  assert.equal(r.deadlineSlot.toNumber(), t.deadlineSlot.toNumber());
  assert.equal(t.amount.toString(), price.toString());
  console.log(
    'Finalized request',
    o.request,
    o.receipt.toString(),
    JSON.stringify({
      mint: o.m.toString(),
      principal: price.toString(),
      oracleFee: 500000,
      networkFee: tx.meta!.fee,
      receiptRent,
      resultRent,
    }),
  );
  return t;
}
async function delivery(o: Order, accepted: boolean) {
  const timeout = AbortSignal.timeout(90000);
  while (!timeout.aborted) {
    const sigs = await c.getSignaturesForAddress(o.result, { limit: 15 }, 'finalized');
    for (const entry of sigs.filter((x) => !x.err && x.signature !== o.request)) {
      const tx = await c.getTransaction(entry.signature, {
        commitment: 'finalized',
        maxSupportedTransactionVersion: 0,
      });
      const logs = tx?.meta?.logMessages ?? [];
      if (!logs.includes('Program log: Instruction: RecordMagic')) continue;
      assert.ok(tx && tx.meta && logs.includes('Program ' + magicProgram + ' success'));
      const keys = tx.transaction.message.staticAccountKeys,
        i = keys.findIndex((k) => k.equals(queue));
      assert.ok(i >= 0);
      assert.equal(tx.meta.postBalances[i] - tx.meta.preBalances[i], -500000);
      const result = await program.account.magicResult.fetch(o.result, 'finalized');
      assert.equal(result.acceptedSlot !== null, accepted);
      assert.equal(
        accepted ? entry.slot < result.deadlineSlot.toNumber() : entry.slot >= result.deadlineSlot.toNumber(),
        true,
      );
      console.log(
        'Finalized callback',
        entry.signature,
        'accepted',
        accepted,
        'slot',
        entry.slot,
        'deadline',
        result.deadlineSlot.toString(),
      );
      return result;
    }
    await Bun.sleep(300);
  }
  throw Error('No finalized official callback for ' + o.receipt);
}
async function untilDeadline(orders: Order[]) {
  const deadlines = await Promise.all(
    orders.map((o) => program.account.ticket.fetch(o.receipt).then((t) => t.deadlineSlot.toNumber())),
  );
  const end = AbortSignal.timeout(75000);
  while ((await c.getSlot('confirmed')) < Math.max(...deadlines)) {
    end.throwIfAborted();
    await Bun.sleep(300);
  }
}
async function claim(o: Order, recipient: PublicKey, refunded: boolean, outcomeSignature: string) {
  const ix = await claimTicketInstruction(c, o.receipt);
  const native = o.m.equals(nativeMint);
  const before = native ? await balance(o.receipt) : await accountBalance(o.m, recipient);
  const signature = await send([admin], ix);
  const [tx, outcome] = await Promise.all([finalized(signature), finalized(outcomeSignature)]);
  assert.notEqual(signature, outcomeSignature);
  if (native) {
    const index = tx.transaction.message.staticAccountKeys.findIndex((k) => k.equals(recipient));
    assert.ok(index >= 0);
    assert.equal(BigInt(tx.meta!.postBalances[index] - tx.meta!.preBalances[index]), price);
    assert.equal(before - (await balance(o.receipt)), price);
  } else {
    assert.equal((await accountBalance(o.m, recipient)) - before, price);
    assert.equal(
      await c.getAccountInfo(associatedTokenAddress(o.receipt, o.m, mintProgram(o.m)), 'finalized'),
      null,
    );
  }
  const indexed = await waitForSnapshot<Draw>(
    '/draws/' + o.receipt,
    (d) => d.claim?.signature === signature,
    tx.slot,
  );
  assert.equal(indexed.status, refunded ? 'refunded' : 'settled');
  assert.equal(indexed.signature, outcomeSignature);
  assert.equal(indexed.updatedSlot, outcome.slot);
  assert.deepEqual(indexed.claim, {
    signature,
    slot: tx.slot,
    recipient: recipient.toBase58(),
    refunded,
    payment: { mint: o.m.toBase58(), amount: price.toString() },
  });
  await assert.rejects(send([admin], ix), /InvalidState|AccountNotInitialized/);
  console.log(
    'Finalized principal',
    signature,
    o.m.toBase58(),
    recipient.toBase58(),
    price.toString(),
    refunded ? 'refund' : 'proceeds',
    'claim slot',
    tx.slot,
    'draw transaction',
    outcomeSignature,
    'slot',
    outcome.slot,
  );
  return indexed;
}

try {
  const fulfillOrao = await startOrao(admin, Keypair.generate(), wallet, treasury, (payer, ...ix) =>
    send([payer], ...ix),
  );
  const buyerQuote = await preparePurchase(poolAddress, nativeMint, buyer);
  await assert.rejects(send([buyer], ...buyerQuote.ix), /WrongQuoteSigner/);
  assert.equal(await c.getAccountInfo(buyerQuote.receipt), null);
  const prepared = await preparePurchase(poolAddress, nativeMint);
  await send([buyer], ...(await requestInstructions(c, wallet, randomBytes(16))));
  const occupied = await readPool(c);
  assert.ok(occupied && occupied.queue.length === 1);
  const predecessor = occupied.queue[0];
  const oraoReceipt = await readReceipt(c, predecessor);
  assert.ok(oraoReceipt);
  const funds = await c.getBalance(wallet);
  await assert.rejects(preparePurchase(poolAddress, nativeMint), /pending ORAO/);
  await assert.rejects(send([buyer], ...prepared.ix), /WaitForHead/);
  assert.equal(await c.getBalance(wallet), funds);
  assert.equal(await c.getAccountInfo(prepared.receipt), null);
  assert.equal(await c.getAccountInfo(prepared.result), null);
  assert.deepEqual((await readPool(c))?.queue, occupied.queue);
  await fulfillOrao(Uint8Array.from(oraoReceipt.seed), oraoReceipt.randomness);
  const head = await nextSettlement(c, owner);
  assert.ok(head && head.receipt.equals(predecessor));
  await finalized(await send([admin], head.instruction));
  assert.equal(await ownerOf(head.asset), wallet.toString());
  console.log(
    'ORAO predecessor settled; blocked MagicBlock purchase preserved buyer funds and queue',
    predecessor.toString(),
  );
  oracle = start();
  const fixed = await purchase(poolAddress, nativeMint),
    weighted = await purchase(machine, mint);
  await Promise.all([checkPurchase(fixed), checkPurchase(weighted)]);
  const [rf, rw] = await Promise.all([delivery(fixed, true), delivery(weighted, true)]);
  for (const o of [fixed, weighted]) {
    const r = await readMagicResult(c, o.receipt);
    const draw = await waitForSnapshot<Draw>('/draws/' + o.receipt, (d) => d.status === 'fulfilled');
    assert.equal(draw.provider, 'magicblock');
    assert.equal(draw.replayRule, 'magicblock-1');
    assert.equal(draw.output, Buffer.from(r.output).toString('hex'));
  }
  const snapshot = await readPool(c);
  assert.ok(snapshot);
  const serial = selectSerial(Uint8Array.from(rf.output), snapshot.available);
  const win = await nextSettlement(c, owner);
  assert.ok(win && win.receipt.equals(fixed.receipt) && win.serial === serial);
  const wt = await program.account.ticket.fetch(weighted.receipt);
  const pick = replayMachineDraw(Uint8Array.from(rw.output), wt, 'magicblock');
  assert.equal(pick.tier, 0);
  const wAsset = assets[pick.position],
    fAsset = assetAddress(serial);
  assert.deepEqual(await Promise.all([ownerOf(fAsset), ownerOf(wAsset)]), [
    poolAddress.toString(),
    machine.toString(),
  ]);
  await untilDeadline([fixed, weighted]);
  for (const o of [fixed, weighted])
    await assert.rejects(send([admin], await refundMagicInstruction(c, o.pool, o.receipt)), /InvalidState/);
  const wix = await fulfillMagicInstruction(c, owner, weighted.receipt, null);
  const fSig = await send([admin], win.instruction),
    wSig = await send([admin], wix);
  await Promise.all([finalized(fSig), finalized(wSig)]);
  assert.deepEqual(await Promise.all([ownerOf(fAsset), ownerOf(wAsset)]), [
    wallet.toString(),
    wallet.toString(),
  ]);
  assert.equal(
    (await readMagicResult(c, fixed.receipt)).selectionInventory!.toString(),
    snapshot.available.toString(),
  );
  await assert.rejects(send([admin], win.instruction), /WaitForHead|InvalidState/);
  await assert.rejects(send([admin], wix), /InvalidState|AccountNotInitialized/);
  const drain = () => Bun.spawnSync(['bun', 'scripts/check-magic-drain.ts']);
  const blocked = drain();
  assert.equal(blocked.exitCode, 1);
  assert.deepEqual(
    JSON.parse(blocked.stdout.toString()).pendingOrUnclaimedMagicTickets.sort(),
    [fixed.receipt.toString(), weighted.receipt.toString()].sort(),
  );
  const [, paidWin] = await Promise.all([
    claim(fixed, treasury, false, fSig),
    claim(weighted, treasury, false, wSig),
  ]);
  console.log('Finalized delivery', fSig, wSig, fAsset.toString(), wAsset.toString());
  await stop();
  const fixedToken = await purchase(poolAddress, token22),
    fixedSol = await purchase(poolAddress, nativeMint),
    weightedToken = await purchase(machine, token22);
  const stalled = [fixedToken, fixedSol, weightedToken];
  await Promise.all(stalled.map(checkPurchase));
  const beforeInventory = await readPool(c),
    beforeMachine = await program.account.machine.fetch(machine);
  assert.ok(beforeInventory && beforeMachine.pending?.equals(weightedToken.receipt));
  assert.deepEqual(
    beforeInventory.queue.slice(-2).map((k) => k.toString()),
    [fixedToken.receipt.toString(), fixedSol.receipt.toString()],
  );
  const remainingAsset = assets[1 - pick.position];
  assert.equal(await ownerOf(remainingAsset), machine.toString());
  for (const o of stalled) {
    const d = await waitForSnapshot<Draw>('/draws/' + o.receipt, (x) => x.status === 'pending');
    assert.equal(d.output, null);
    assert.equal((await readMagicResult(c, o.receipt)).acceptedSlot, null);
    await assert.rejects(send([admin], await refundMagicInstruction(c, o.pool, o.receipt)), /InvalidState/);
  }
  await untilDeadline(stalled);
  async function refund(o: Order) {
    const ix = await refundMagicInstruction(c, o.pool, o.receipt),
      sig = await send([admin], ix);
    await finalized(sig);
    await assert.rejects(send([admin], ix), /InvalidState/);
    await claim(o, wallet, true, sig);
  }
  // Leave the FIFO head expired but unrefunded, and refund the later reservation first.
  await Promise.all([refund(fixedSol), refund(weightedToken)]);
  const prior = await c.getMultipleAccountsInfo(
    stalled.flatMap((o) => [o.receipt, o.result]),
    'finalized',
  );
  oracle = start();
  await Promise.all(stalled.map((o) => delivery(o, false)));
  const after = await c.getMultipleAccountsInfo(
    stalled.flatMap((o) => [o.receipt, o.result]),
    'finalized',
  );
  assert.deepEqual(after, prior);
  const newOrder = await purchase(poolAddress, nativeMint);
  await checkPurchase(newOrder);
  await delivery(newOrder, true);
  assert.equal(await nextSettlement(c, owner), null);
  await refund(fixedToken);
  const afterInventory = await readPool(c),
    afterMachine = await program.account.machine.fetch(machine, 'finalized');
  assert.ok(afterInventory);
  assert.equal(afterInventory.available.toString(), beforeInventory.available.toString());
  assert.deepEqual(afterInventory.queue, [...beforeInventory.queue.slice(0, -2), newOrder.receipt]);
  assert.equal(afterMachine.pending, null);
  assert.deepEqual(afterMachine.available, beforeMachine.available);
  assert.equal(await ownerOf(remainingAsset), machine.toString());
  assert.equal(await ownerOf(fAsset), wallet.toString());
  const available = await waitForSnapshot<import('../../indexer/model').Pool>(
    '/pools/' + poolAddress,
    (p) => p.refunded === 2,
  );
  assert.equal(available.remaining, 98);
  assert.equal(available.open, true);
  const weightedPool = await waitForSnapshot<import('../../indexer/model').Pool>(
    '/pools/' + machine,
    (p) => p.refunded === 1,
  );
  assert.equal(weightedPool.remaining, 1);
  assert.equal(weightedPool.open, true);
  const next = await nextSettlement(c, owner);
  assert.ok(next && next.receipt.equals(newOrder.receipt));
  const nextSig = await send([admin], next.instruction);
  await finalized(nextSig);
  assert.equal(await ownerOf(next.asset), wallet.toString());
  await claim(newOrder, treasury, false, nextSig);
  const ticket = await program.account.ticket.fetch(weighted.receipt, 'finalized');
  const amount = BigInt(ticket.buybackAmount.toString());
  assert.equal(amount, 50000n);
  assert.equal(await accountBalance(mint, machine), amount);
  const beforeBuyback = await accountBalance(mint, wallet);
  const signedOffer = Ed25519Program.createInstructionWithPrivateKey({
    privateKey: admin.secretKey,
    message: encodeBuybackOffer(weighted.receipt, ticket, mint, BigInt(ticket.buybackUntil.toString())),
  });
  const buybackIx = await program.methods
    .buyback(pick.position, ticket.buybackUntil)
    .accountsStrict({
      buyer: wallet,
      pool: machine,
      receipt: weighted.receipt,
      prize: machinePrize(machine, pick.tier, pick.position),
      core: { asset: wAsset, coreProgram, collection: null },
      systemProgram,
      payout: {
        currencyMint: mint,
        vault,
        destination: associatedTokenAddress(wallet, mint, TOKEN_PROGRAM_ID),
        tokenProgram: TOKEN_PROGRAM_ID,
      },
      instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
    })
    .instruction();
  const buybackSig = await send([buyer], signedOffer, buybackIx);
  const bought = await finalized(buybackSig);
  assert.equal(await ownerOf(wAsset), machine.toString());
  assert.equal((await accountBalance(mint, wallet)) - beforeBuyback, amount);
  const drawAfterBuyback = await waitForSnapshot<Draw>(
    '/draws/' + weighted.receipt,
    (d) => d.status === 'boughtBack',
    bought.slot,
  );
  assert.deepEqual(drawAfterBuyback, { ...paidWin, status: 'boughtBack' });
  const indexedBuyback = await waitForSnapshot<Entities['buyback']>(
    '/buybacks/' + weighted.receipt,
    (b) => b.signature === buybackSig,
    bought.slot,
  );
  assert.equal(indexedBuyback.slot, bought.slot);
  assert.deepEqual(indexedBuyback.payment, { mint: mint.toString(), amount: amount.toString() });
  assert.notEqual(buybackSig, paidWin.signature);
  assert.notEqual(buybackSig, paidWin.claim?.signature);
  console.log(
    'Finalized weighted buyback',
    buybackSig,
    'slot',
    bought.slot,
    'win',
    paidWin.signature,
    'slot',
    paidWin.updatedSlot,
    'claim',
    paidWin.claim?.signature,
    'slot',
    paidWin.claim?.slot,
  );
  const drained = drain();
  assert.equal(drained.exitCode, 0, drained.stderr.toString());
  assert.deepEqual(JSON.parse(drained.stdout.toString()), {
    fixedReservations: [],
    pendingOrUnclaimedMagicTickets: [],
  });
  console.log(
    'E2E PASS MagicBlock fixed and weighted purchases, delayed claims, outage refunds and late official callbacks',
  );
} finally {
  await stop();
}
