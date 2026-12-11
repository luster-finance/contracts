import { upgradeInventory } from './upgrade';
import { passed } from './outcomes';
import { waitForSnapshot } from './indexer';
import type { Draw, Redemption } from '../../indexer/model';
import assert from 'node:assert/strict';
import { BN, EventParser, Program } from '@anchor-lang/core';
import {
  deserializeAssetV1,
  getCreateV2InstructionDataSerializer,
  MPL_CORE_PROGRAM_ID,
} from '@metaplex-foundation/mpl-core';
import { lamports, publicKey } from '@metaplex-foundation/umi';
import {
  createMint,
  getOrCreateAssociatedTokenAccount,
  getAccount,
  mintTo,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from '@solana/spl-token';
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
import { coreProgram, nativeMint } from '../../client/payments.mjs';
import {
  encodeBuybackOffer,
  encodeMachineQuote,
  inventoryProgram,
  machineAddress,
  machineOracle,
  machinePrize,
  machineTicket,
  oracleNetwork,
  oraoProgram,
  readOracleOutput,
  replayMachineDraw,
} from '../../client/inventory-draw.mjs';
import marketIdl from '../../client/idl/marketplace.json' with { type: 'json' };
import type { Marketplace } from '../../client/types/marketplace';
import type { InventoryDraw } from '../../client/types/inventory_draw';
import idl from '../../client/idl/inventory_draw.json' with { type: 'json' };

export async function testMachines(
  c: Connection,
  admin: Keypair,
  buyer: Keypair,
  treasury: PublicKey,
  fulfillOracle: (seed: Uint8Array, randomness: PublicKey) => Promise<unknown>,
) {
  assert.equal(new URL(c.rpcEndpoint).hostname, '127.0.0.1');
  const program = new Program<InventoryDraw>(idl, { connection: c });
  const parser = new EventParser(inventoryProgram, program.coder);
  const cu = new Map<string, number[]>();
  const owner = admin.publicKey,
    wallet = buyer.publicKey,
    systemProgram = SystemProgram.programId;
  const key = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
  let seq = 0;
  async function send(signers: Keypair[], ...ix: TransactionInstruction[]) {
    const tx = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 - ++seq }),
      ...ix,
    );
    return sendAndConfirmTransaction(c, tx, signers, { commitment: 'confirmed' });
  }
  async function recorded(event: string, signers: Keypair[], ...ix: TransactionInstruction[]) {
    const signature = await send(signers, ...ix);
    const tx = await c.getTransaction(signature, {
      commitment: 'confirmed',
      maxSupportedTransactionVersion: 0,
    });
    assert.ok(tx?.meta && !tx.meta.err);
    const events = [...parser.parseLogs(tx.meta.logMessages ?? [])];
    assert.deepEqual(
      events.map((e) => e.name),
      [event],
    );
    const units = tx.meta.computeUnitsConsumed;
    assert.ok(units && units < 200_000);
    cu.set(event, [...(cu.get(event) ?? []), units]);
    return { data: events[0].data, signature };
  }
  const reject = async (message: RegExp, signers: Keypair[], ...ix: TransactionInstruction[]) =>
    assert.rejects(send(signers, ...ix), message);
  const currencyMint = await createMint(c, admin, owner, null, 6);
  const ata = async (mint: PublicKey, who: PublicKey, tokenProgram = TOKEN_PROGRAM_ID) =>
    (
      await getOrCreateAssociatedTokenAccount(
        c,
        admin,
        mint,
        who,
        true,
        'confirmed',
        { commitment: 'confirmed' },
        tokenProgram,
      )
    ).address;
  const amount = async (address: PublicKey, tokenProgram = TOKEN_PROGRAM_ID) =>
    (await getAccount(c, address, 'confirmed', tokenProgram)).amount;
  const pool = machineAddress(42n);
  const policy = { weights: [80, 15, 4, 1], buybackBps: 8500, timeoutSlots: new BN(35) };
  const programData = PublicKey.findProgramAddressSync(
    [inventoryProgram.toBuffer()],
    new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'),
  )[0];
  const create = (id: bigint, authority: PublicKey) =>
    program.methods
      .createMachine(new BN(id.toString()), owner, owner, treasury, new BN(5_000_000), policy)
      .accountsStrict({
        payer: authority,
        authority,
        pool: machineAddress(id),
        program: inventoryProgram,
        programData,
        currencyMint,
        systemProgram,
      })
      .instruction();
  await reject(/ConstraintRaw/, [buyer], await create(42n, wallet));
  await recorded('poolCreated', [admin], await create(42n, owner));
  await recorded('poolCreated', [admin], await create(43n, owner));
  assert.ok((await program.account.machine.fetch(pool)).paused);
  const manage = { pool, admin: owner };
  const configure = (paused: boolean, weights = policy.weights) =>
    program.methods
      .updateMachine(owner, owner, treasury, { ...policy, weights }, paused)
      .accountsStrict(manage)
      .instruction();
  await reject(/InvalidPolicy/, [admin], await configure(false, [0, 15, 4, 1]));
  await recorded('poolUpdated', [admin], await configure(false));
  const setPrice = (price: number, authority = owner) =>
    program.methods.setTicketPrice(new BN(price)).accountsStrict({ pool, admin: authority }).instruction();
  await reject(/ConstraintHasOne/, [buyer], await setPrice(1, wallet));
  await reject(/InvalidPolicy/, [admin], await setPrice(0));
  await recorded('priceChanged', [admin], await setPrice(4_000_000));
  const core = (asset: PublicKey) => ({ asset, coreProgram, collection: null });
  async function makeAsset(updateAuthority: PublicKey) {
    const asset = Keypair.generate();
    const ix = new TransactionInstruction({
      programId: coreProgram,
      keys: [
        key(asset.publicKey, true, true),
        key(coreProgram),
        key(coreProgram),
        key(owner, true, true),
        key(owner),
        key(updateAuthority),
        key(systemProgram),
        key(coreProgram),
      ],
      data: Buffer.from(
        getCreateV2InstructionDataSerializer().serialize({
          name: 'Inventory test',
          uri: 'https://example.org/coin',
        }),
      ),
    });
    await send([admin, asset], ix);
    return asset.publicKey;
  }
  const readOwner = async (asset: PublicKey) => {
    const info = await c.getAccountInfo(asset);
    assert.ok(info);
    return deserializeAssetV1({
      publicKey: publicKey(asset.toString()),
      owner: MPL_CORE_PROGRAM_ID,
      data: info.data,
      lamports: lamports(info.lamports),
      executable: false,
    }).owner;
  };
  const register = (asset: PublicKey, tier: number, pos: number, value: number) =>
    program.methods
      .registerPrize(tier, pos, new BN(value))
      .accountsStrict({
        payer: owner,
        ...manage,
        prize: machinePrize(pool, tier, pos),
        core: core(asset),
        systemProgram,
      })
      .instruction();
  const asset = await makeAsset(pool),
    other = await makeAsset(owner);
  const tier = 3,
    pos = 127,
    prize = machinePrize(pool, tier, pos);
  await reject(/UnsafeAsset/, [admin], await register(other, tier, pos, 10));
  await recorded('prizeRegistered', [admin], await register(asset, tier, pos, 10_000_000));
  assert.equal(await readOwner(asset), pool.toString());
  const remove = (assetKey: PublicKey, slot: PublicKey, sponsor: PublicKey) =>
    program.methods
      .removePrize()
      .accountsStrict({
        payer: owner,
        ...manage,
        prize: slot,
        rentPayer: sponsor,
        core: core(assetKey),
        systemProgram,
      })
      .instruction();
  await reject(/InvalidPrize/, [admin], await remove(other, prize, owner));
  await recorded('prizeRemoved', [admin], await remove(asset, prize, owner));
  assert.equal(await readOwner(asset), owner.toString());
  await recorded('prizeRegistered', [admin], await register(asset, tier, pos, 10_000_000));
  const buyerCurrency = await ata(currencyMint, wallet),
    vault = await ata(currencyMint, pool);
  const treasuryCurrency = await ata(currencyMint, treasury);
  await mintTo(c, admin, currencyMint, buyerCurrency, admin, 20_000_000);
  const payout = { currencyMint, vault, destination: buyerCurrency, tokenProgram: TOKEN_PROGRAM_ID };
  const testToken = await createMint(
    c,
    admin,
    owner,
    null,
    9,
    undefined,
    { commitment: 'confirmed' },
    TOKEN_2022_PROGRAM_ID,
  );
  const buyerToken = await ata(testToken, wallet, TOKEN_2022_PROGRAM_ID);
  await mintTo(
    c,
    admin,
    testToken,
    buyerToken,
    admin,
    20_000_000,
    [],
    { commitment: 'confirmed' },
    TOKEN_2022_PROGRAM_ID,
  );
  async function order(mint: PublicKey, value: bigint, id = crypto.getRandomValues(new Uint8Array(16))) {
    const state = await program.account.machine.fetch(pool);
    const receipt = machineTicket(pool, wallet, id);
    const { seed, randomness } = machineOracle(receipt, BigInt(state.version.toString()));
    const quote = encodeMachineQuote(pool, state, {
      buyer: wallet,
      requestId: id,
      mint,
      amount: value,
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    });
    const native = mint.equals(nativeMint);
    const tokenProgram = mint.equals(testToken) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
    const escrowToken = native ? null : await ata(mint, receipt, tokenProgram);
    const terms = {
      paymentMint: native ? null : mint,
      escrowToken,
      tokenProgram: native ? null : tokenProgram,
    };
    const ix = await program.methods
      .requestTicket(Array.from(id), quote)
      .accountsStrict({
        pool,
        receipt,
        buyer: wallet,
        randomness,
        network: oracleNetwork,
        oracleTreasury: treasury,
        vrfProgram: oraoProgram,
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
        systemProgram,
        ...terms,
        buyerToken: native ? null : await ata(mint, wallet, tokenProgram),
      })
      .instruction();
    const signed = Ed25519Program.createInstructionWithPrivateKey({
      privateKey: admin.secretKey,
      message: quote,
    });
    const refund = () =>
      program.methods.refundTicket().accountsStrict({ pool, receipt, randomness }).instruction();
    const claim = async (recipient: PublicKey) =>
      program.methods
        .claimPayment()
        .accountsStrict({
          pool,
          receipt,
          buyer: wallet,
          recipient,
          ...terms,
          recipientToken: native ? null : await ata(mint, recipient, tokenProgram),
        })
        .instruction();
    return { receipt, randomness, seed, ix, signed, refund, claim, escrowToken };
  }
  const cheap = await order(currencyMint, 1n);
  await reject(/InvalidPayment/, [buyer], cheap.signed, cheap.ix);
  const stale = await order(nativeMint, 15_000n);
  await recorded('priceChanged', [admin], await setPrice(4_000_000));
  await reject(/WrongRequest/, [buyer], stale.signed, stale.ix);
  const concurrent = await order(nativeMint, 15_000n);
  const paid = await order(currencyMint, 4_000_000n);
  await reject(/MissingQuoteSignature/, [buyer], paid.ix);
  await reject(/InvalidState/, [buyer], paid.signed, paid.ix, await paid.refund());
  await recorded('drawRequested', [buyer], paid.signed, paid.ix);
  await upgradeInventory(c, [pool, paid.receipt, prize]);
  await reject(/DrawInProgress/, [buyer], concurrent.signed, concurrent.ix);
  assert.equal(await amount(paid.escrowToken!), 4_000_000n);
  await reject(/DrawInProgress/, [admin], await setPrice(1));
  await reject(/DrawInProgress/, [admin], await remove(asset, prize, owner));
  const fulfill = (coreAsset: PublicKey) =>
    program.methods
      .fulfillTicket()
      .accountsStrict({
        payer: owner,
        pool,
        receipt: paid.receipt,
        buyer: wallet,
        randomness: paid.randomness,
        prize,
        rentPayer: owner,
        core: core(coreAsset),
        systemProgram,
      })
      .instruction();
  await reject(/InvalidState/, [admin], await fulfill(asset));
  await recorded('poolUpdated', [admin], await configure(true));
  await fulfillOracle(paid.seed, paid.randomness);
  async function waitUntilDeadline(receipt: PublicKey) {
    const deadline = (await program.account.ticket.fetch(receipt)).deadlineSlot.toNumber();
    const stop = Date.now() + 90_000;
    while ((await c.getSlot('confirmed')) < deadline) {
      assert.ok(Date.now() < stop, 'local validator stopped advancing slots');
      await Bun.sleep(300);
    }
  }
  await waitUntilDeadline(paid.receipt);
  await reject(/InvalidState/, [admin], await paid.refund());
  await reject(/InvalidPrize/, [admin], await fulfill(other));
  const { data: result, signature: won } = await recorded('drawFulfilled', [admin], await fulfill(asset));
  const ticket = await program.account.ticket.fetch(paid.receipt);
  const wonView = await waitForSnapshot<Draw>('/draws/' + paid.receipt, (row) => row.signature === won);
  assert.deepEqual(
    [wonView.status, wonView.asset, wonView.buyer, wonView.payment],
    ['settled', asset.toBase58(), wallet.toBase58(), { mint: currencyMint.toBase58(), amount: '4000000' }],
  );
  assert.deepEqual(result.availableBefore, ticket.availableBefore);
  assert.equal(ticket.availableBefore[tier].toString(), (1n << 127n).toString());
  const output = await readOracleOutput(c, ticket);
  assert.ok(output);
  assert.deepEqual(replayMachineDraw(output, ticket), { tier, position: pos });
  const threePositions = new BN(((1n << 127n) | (1n << 32n) | 1n).toString());
  assert.deepEqual(
    replayMachineDraw(Buffer.alloc(64, 4), {
      availableBefore: Array(4).fill(threePositions),
      weights: [80, 15, 4, 1],
    }),
    { tier: 1, position: 0 },
  );
  assert.equal(await readOwner(asset), wallet.toString());
  const exchange = new Program<Marketplace>(marketIdl, { connection: c });
  const market = PublicKey.findProgramAddressSync([Buffer.from('market')], exchange.programId)[0];
  if (!(await exchange.account.market.fetchNullable(market))) {
    const data = PublicKey.findProgramAddressSync(
      [exchange.programId.toBuffer()],
      new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'),
    )[0];
    await send(
      [admin],
      await exchange.methods
        .initialize({ admin: owner, treasury, feeBps: 0, paused: false, paymentMints: [] })
        .accountsStrict({
          authority: owner,
          program: exchange.programId,
          programData: data,
          market,
          systemProgram,
        })
        .instruction(),
    );
  }
  const listing = PublicKey.findProgramAddressSync(
    [Buffer.from('listing'), asset.toBuffer()],
    exchange.programId,
  )[0];
  const coin = core(asset);
  await send(
    [buyer],
    await exchange.methods
      .list(new BN(10000), new BN(9000), new BN('4102444800'))
      .accountsStrict({
        seller: wallet,
        market,
        coin,
        listing,
        currency: { mint: null, tokenProgram: null },
        systemProgram,
      })
      .instruction(),
  );
  assert.equal(await readOwner(asset), listing.toBase58());
  await send(
    [buyer],
    await exchange.methods
      .delist()
      .accountsStrict({ caller: wallet, seller: wallet, listing, coin, systemProgram })
      .instruction(),
  );
  assert.equal(await readOwner(asset), wallet.toBase58());
  assert.equal((await program.account.machine.fetch(pool)).remaining[tier], 0);
  await reject(/InvalidState/, [admin], await paid.refund());
  await reject(/InvalidPayment/, [admin], await paid.claim(wallet));
  const { signature: proceeds } = await recorded('paymentClaimed', [admin], await paid.claim(treasury));
  const claimed = await waitForSnapshot<Draw>('/draws/' + paid.receipt, (row) => row.signature === proceeds);
  assert.deepEqual(claimed.claim, {
    recipient: treasury.toBase58(),
    refunded: false,
    payment: wonView.payment,
  });
  assert.equal(await amount(treasuryCurrency), 4_000_000n);
  assert.equal(await c.getAccountInfo(paid.escrowToken!), null);
  await recorded('poolUpdated', [admin], await configure(false));
  passed('weighted prize and proceeds', proceeds);
  const soldout = await order(nativeMint, 15_000n);
  await reject(/Empty/, [buyer], soldout.signed, soldout.ix);
  const expiresSlot = ticket.buybackUntil;
  const signedOffer = Ed25519Program.createInstructionWithPrivateKey({
    privateKey: admin.secretKey,
    message: encodeBuybackOffer(paid.receipt, ticket, currencyMint, BigInt(expiresSlot.toString())),
  });
  const buyback = (expires = expiresSlot) =>
    program.methods
      .buyback(0, expires)
      .accountsStrict({
        buyer: wallet,
        pool,
        receipt: paid.receipt,
        prize: machinePrize(pool, tier, 0),
        core: core(asset),
        systemProgram,
        payout,
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
      })
      .instruction();
  await reject(/MissingQuoteSignature/, [buyer], await buyback());
  await reject(/QuoteMismatch/, [buyer], signedOffer, await buyback(expiresSlot.subn(1)));
  await reject(/NoBuyback/, [buyer], signedOffer, await buyback(new BN(0)));
  await reject(/insufficient funds|custom program error: 0x1/i, [buyer], signedOffer, await buyback());
  assert.equal(await readOwner(asset), wallet.toString());
  await mintTo(c, admin, currencyMint, vault, admin, 10_000_000);
  const beforeBuyback = await amount(buyerCurrency);
  const { signature: boughtBack } = await recorded('buybackExecuted', [buyer], signedOffer, await buyback());
  const repurchased = await waitForSnapshot<Draw>(
    '/draws/' + paid.receipt,
    (row) => row.signature === boughtBack,
  );
  assert.equal(repurchased.status, 'boughtBack');
  const redemption = await waitForSnapshot<Redemption>('/buybacks/' + paid.receipt, () => true);
  assert.deepEqual(
    [redemption.buyer, redemption.payment],
    [wallet.toBase58(), { mint: currencyMint.toBase58(), amount: '8500000' }],
  );
  assert.equal(await readOwner(asset), pool.toString());
  assert.equal((await amount(buyerCurrency)) - beforeBuyback, 8_500_000n);
  passed('weighted buyback', boughtBack);
  const withdraw = (destination: PublicKey, authority = owner) =>
    program.methods
      .withdrawTreasury(new BN(100_000))
      .accountsStrict({ pool, admin: authority, payout: { ...payout, destination } })
      .instruction();
  const vaultBefore = await amount(vault);
  const treasuryBefore = await amount(treasuryCurrency);
  await reject(/ConstraintHasOne/, [buyer], await withdraw(treasuryCurrency, wallet));
  await reject(/InvalidPayment/, [admin], await withdraw(buyerCurrency));
  assert.equal(await amount(vault), vaultBefore);
  assert.equal(await amount(treasuryCurrency), treasuryBefore);
  await recorded('treasuryWithdrawn', [admin], await withdraw(treasuryCurrency));
  assert.equal(await amount(vault), vaultBefore - 100_000n);
  assert.equal(await amount(treasuryCurrency), treasuryBefore + 100_000n);
  for (const mint of [nativeMint, testToken]) {
    const draw = await order(mint, 15_000n);
    await recorded('drawRequested', [buyer], draw.signed, draw.ix);
    await waitUntilDeadline(draw.receipt);
    await recorded('drawRefunded', [admin], await draw.refund());
    const balance = () =>
      mint.equals(nativeMint) ? c.getBalance(wallet).then(BigInt) : amount(buyerToken, TOKEN_2022_PROGRAM_ID);
    const before = await balance();
    const { signature } = await recorded('paymentClaimed', [admin], await draw.claim(wallet));
    const refunded = await waitForSnapshot<Draw>(
      '/draws/' + draw.receipt,
      (row) => row.signature === signature,
    );
    const refund = await waitForSnapshot<Redemption>('/refunds/' + draw.receipt, () => true);
    const payment = { mint: mint.toBase58(), amount: '15000' };
    assert.deepEqual(
      [refund.buyer, refund.payment, refunded.status, refunded.claim],
      [wallet.toBase58(), payment, 'refunded', { recipient: wallet.toBase58(), refunded: true, payment }],
    );
    assert.equal((await balance()) - before, 15_000n);
    await reject(/InvalidState/, [admin], await draw.refund());
    passed(mint.equals(nativeMint) ? 'SOL ticket refund' : 'Token-2022 ticket refund', signature);
  }
  const last = await program.account.machine.fetch(pool);
  assert.equal(last.pending, null);
  assert.equal(last.totalValue[tier].toString(), '10000000');
  assert.deepEqual((await program.account.machine.fetch(machineAddress(43n))).remaining, [0, 0, 0, 0]);
  console.log(
    'Machine confirmed transaction CU (budget instruction and CPIs included):',
    JSON.stringify(Object.fromEntries(cu)),
  );
}
