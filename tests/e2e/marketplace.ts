import { passed } from './outcomes';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BN, EventParser, Program } from '@anchor-lang/core';
import {
  deserializeAssetV1,
  getCreateV2InstructionDataSerializer,
  getCreateCollectionV2InstructionDataSerializer,
  MPL_CORE_PROGRAM_ID,
  type PluginAuthorityPairArgs,
} from '@metaplex-foundation/mpl-core';
import { publicKey, lamports } from '@metaplex-foundation/umi';
import {
  createMint,
  AuthorityType,
  setAuthority,
  createInitializeTransferFeeConfigInstruction,
  createInitializeMintInstruction,
  ExtensionType,
  getMintLen,
  createAccount,
  getAccount,
  getAssociatedTokenAddressSync,
  getOrCreateAssociatedTokenAccount,
  mintTo,
  transfer,
  TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from '@solana/spl-token';
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_CLOCK_PUBKEY,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import type { Marketplace } from '../../client/types/marketplace';
import idl from '../../client/idl/marketplace.json' with { type: 'json' };
import { coreProgram } from '../../client/payments.mjs';
import * as views from './market-views';
import { marketplace, readCoin } from '../fixtures/web/contracts/marketplace';

const url = process.env.ANCHOR_PROVIDER_URL!;
assert.equal(new URL(url).hostname, '127.0.0.1');
const c = new Connection(url, 'confirmed');
// web3.js reuses a blockhash for 30 seconds, and with the short slots of this validator it expires sooner.
Object.assign(c, { _disableBlockhashCaching: true });
const genesis = Keypair.fromSecretKey(
  Uint8Array.from(JSON.parse(readFileSync(process.env.ANCHOR_WALLET!, 'utf8'))),
);
const admin = Keypair.generate();
const bidder = Keypair.generate(),
  seller = admin.publicKey,
  buyer = bidder.publicKey;
const treasury = Keypair.generate().publicKey,
  first = Keypair.generate().publicKey,
  last = Keypair.generate().publicKey;
const systemProgram = SystemProgram.programId;
const program = new Program<Marketplace>(idl, { connection: c }),
  programId = program.programId;
const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, programId)[0];
const market = pda(Buffer.from('market'));
const listingKey = (asset: PublicKey) => pda(Buffer.from('listing'), asset.toBuffer());
const offerKey = (nonce: number) =>
  pda(Buffer.from('offer'), buyer.toBuffer(), new BN(nonce).toArrayLike(Buffer, 'le', 8));
const parser = new EventParser(programId, program.coder);
const units = new Map<string, number[]>();
const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({
  pubkey,
  isWritable,
  isSigner,
});
let sequence = 0;
async function send(k: Keypair[], ix: TransactionInstruction | TransactionInstruction[], events?: string[]) {
  const sig = await sendAndConfirmTransaction(
    c,
    new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 240000 + ++sequence }),
      ...(Array.isArray(ix) ? ix : [ix]),
    ),
    k,
    { commitment: 'confirmed' },
  );
  if (events) {
    const tx = await c.getTransaction(sig, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
    assert.ok(tx?.meta && !tx.meta.err && tx.meta.computeUnitsConsumed);
    assert.deepEqual(
      [...parser.parseLogs(tx.meta.logMessages ?? [])].map((e) => e.name),
      events,
    );
    const label = events.join('+');
    units.set(label, [...(units.get(label) ?? []), tx.meta.computeUnitsConsumed]);
  }
  return sig;
}
const now = async () => Number((await c.getAccountInfo(SYSVAR_CLOCK_PUBKEY))!.data.readBigInt64LE(32));
const future = new BN((await now()) + 2000),
  price = new BN(100003),
  min = new BN(90000);
const native = { mint: null, tokenProgram: null };
const policy = { admin: seller, treasury, feeBps: 250, paused: false, paymentMints: [] as PublicKey[] };
const programData = PublicKey.findProgramAddressSync(
  [programId.toBuffer()],
  new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111'),
)[0];
await send(
  [genesis],
  SystemProgram.transfer({ fromPubkey: genesis.publicKey, toPubkey: seller, lamports: 3_000_000_000 }),
);
await send([admin], SystemProgram.transfer({ fromPubkey: seller, toPubkey: buyer, lamports: 1_000_000_000 }));
for (const recipient of [first, last, treasury])
  await send(
    [admin],
    SystemProgram.transfer({ fromPubkey: seller, toPubkey: recipient, lamports: 2_000_000 }),
  );
const initialize = (authority: PublicKey) =>
  program.methods
    .initialize(policy)
    .accountsStrict({ authority, market, program: programId, programData, systemProgram })
    .instruction();
await assert.rejects(send([bidder], await initialize(buyer)), /ConstraintRaw/);
await send([genesis], await initialize(genesis.publicKey), ['configUpdated']);
await assert.rejects(send([genesis], await initialize(genesis.publicKey)));
const configure = (newPolicy: typeof policy, admin = seller) =>
  program.methods.configure(newPolicy).accountsStrict({ market, admin }).instruction();
const initialPolicy = await program.account.market.fetch(market);
await assert.rejects(send([bidder], await configure({ ...policy, treasury: buyer }, buyer)), /Authority/);
assert.deepEqual(await program.account.market.fetch(market), initialPolicy);
await assert.rejects(send([admin], await configure({ ...policy, feeBps: 1001 })), /Policy/);
const royalty: PluginAuthorityPairArgs = {
  plugin: {
    __kind: 'Royalties',
    fields: [
      {
        basisPoints: 500,
        creators: [
          { address: publicKey(first.toBase58()), percentage: 33 },
          { address: publicKey(last.toBase58()), percentage: 67 },
        ],
        ruleSet: { __kind: 'None' },
      },
    ],
  },
  authority: null,
};
const collection = Keypair.generate();
await send(
  [admin, collection],
  new TransactionInstruction({
    programId: coreProgram,
    keys: [
      meta(collection.publicKey, true, true),
      meta(seller),
      meta(seller, true, true),
      meta(systemProgram),
    ],
    data: Buffer.from(
      getCreateCollectionV2InstructionDataSerializer().serialize({
        name: 'Luster',
        uri: 'https://example.org/collection',
        plugins: [royalty],
      }),
    ),
  }),
);
async function coin(
  plugins: PluginAuthorityPairArgs[] = [],
  member: PublicKey | null = collection.publicKey,
) {
  const k = Keypair.generate();
  await send(
    [admin, k],
    new TransactionInstruction({
      programId: coreProgram,
      keys: [
        meta(k.publicKey, true, true),
        meta(member ?? coreProgram, !!member),
        meta(member ? seller : coreProgram, false, !!member),
        meta(seller, true, true),
        meta(seller),
        meta(coreProgram),
        meta(systemProgram),
        meta(coreProgram),
      ],
      data: Buffer.from(
        getCreateV2InstructionDataSerializer().serialize({
          name: 'Theron Owl #01',
          uri: 'https://example.org/coin',
          plugins,
        }),
      ),
    }),
  );
  return { asset: k.publicKey, collection: member, coreProgram };
}
async function owner(asset: PublicKey) {
  const a = await c.getAccountInfo(asset);
  assert.ok(a);
  return deserializeAssetV1({
    publicKey: publicKey(asset.toBase58()),
    owner: MPL_CORE_PROGRAM_ID,
    data: a.data,
    lamports: lamports(a.lamports),
    executable: false,
  }).owner;
}
type Coin = Awaited<ReturnType<typeof coin>>;
type Currency = { mint: PublicKey | null; tokenProgram: PublicKey | null };
const list = (coin: Coin, currency: Currency = native, expiry = future, p = price, m = min, who = seller) =>
  program.methods
    .list(p, m, expiry)
    .accountsStrict({ market, seller: who, coin, currency, listing: listingKey(coin.asset), systemProgram })
    .instruction();
const delist = (coin: Coin, caller: PublicKey) =>
  program.methods
    .delist()
    .accountsStrict({ caller, seller, coin, listing: listingKey(coin.asset), systemProgram })
    .instruction();
const reprice = (coin: Coin, who: PublicKey, p: BN) =>
  program.methods
    .updateListing(p, min, future)
    .accountsStrict({ market, seller: who, listing: listingKey(coin.asset) })
    .instruction();
const ata = (currency: Currency, wallet: PublicKey) =>
  currency.mint && currency.tokenProgram
    ? getAssociatedTokenAddressSync(currency.mint, wallet, true, currency.tokenProgram)
    : null;
const dest = (currency: Currency, wallet: PublicKey) => meta(ata(currency, wallet) ?? wallet, true);
const recipients = (currency: Currency) => [seller, treasury, first, last].map((w) => dest(currency, w));
const buy = (coin: Coin, currency: Currency = native, p = price, payouts = recipients(currency)) =>
  program.methods
    .buy(p)
    .accountsStrict({
      buyer,
      seller,
      market,
      coin,
      listing: listingKey(coin.asset),
      currency,
      sourceToken: ata(currency, buyer),
      systemProgram,
    })
    .remainingAccounts(payouts)
    .instruction();
const web = marketplace(c, programId);
const asset = await coin();
const webCoin = { asset: asset.asset, collection: collection.publicKey };
const webPrice = 100_003n;
const webMin = 90_000n;
await assert.rejects(send([bidder], await list(asset, native, future, price, min, buyer)), /Asset/);
await assert.rejects(send([admin], await list({ ...asset, collection: null })), /Asset/);
await assert.rejects(send([admin], await list(asset, native, new BN(1))), /Terms/);
await send([admin], await web.list(seller, webCoin, webPrice, webMin, future.toNumber()), ['listed']);
assert.equal(await owner(asset.asset), listingKey(asset.asset).toBase58());
await views.checkListing(listingKey(asset.asset), asset.asset, seller, 'open');
const listed = await program.account.listing.fetch(listingKey(asset.asset));
const escrowBalance = await c.getBalance(listingKey(asset.asset));
await assert.rejects(send([bidder], await delist(asset, buyer)), /Authority/);
await assert.rejects(send([bidder], await reprice(asset, buyer, price)), /ConstraintHasOne/);
assert.deepEqual(await program.account.listing.fetch(listingKey(asset.asset)), listed);
assert.equal(await c.getBalance(listingKey(asset.asset)), escrowBalance);
assert.equal(await owner(asset.asset), listingKey(asset.asset).toBase58());
await send([admin], await web.updateListing(seller, asset.asset, 110_000n, webMin, future.toNumber()), [
  'listingUpdated',
]);
assert.equal((await web.readListing(asset.asset))?.price.toString(), '110000');
await views.checkListing(listingKey(asset.asset), asset.asset, seller, 'open', '110000');
await assert.rejects(send([bidder], await buy(asset)), /Price/);
await send([admin], await reprice(asset, seller, price), ['listingUpdated']);
await assert.rejects(
  send([bidder], await buy(asset, native, price, recipients(native).slice(0, 3))),
  /Recipient/,
);
await assert.rejects(
  send(
    [bidder],
    await buy(asset, native, price, [
      dest(native, seller),
      dest(native, buyer),
      ...recipients(native).slice(2),
    ]),
  ),
  /Recipient/,
);
await send([admin], await configure({ ...policy, paused: true }), ['configUpdated']);
await assert.rejects(send([bidder], await buy(asset)), /Paused/);
await send([admin], await web.delist(seller, seller, webCoin), ['delisted']);
assert.equal(await web.readListing(asset.asset), null);
await views.checkListing(listingKey(asset.asset), asset.asset, seller, 'cancelled');
assert.equal(await owner(asset.asset), seller.toBase58());
await send([admin], await configure(policy), ['configUpdated']);
await send([admin], await list(asset, native, future, price, new BN(93000)), ['listed']);
await assert.rejects(send([bidder], await buy(asset)), /Price/);
await send([admin], await reprice(asset, seller, price), ['listingUpdated']);
const sellerBefore = await c.getBalance(seller);
const listingRent = await c.getBalance(listingKey(asset.asset));
const before = await Promise.all([treasury, first, last].map((k) => c.getBalance(k)));
const firstSale = await send(
  [bidder],
  await web.buy(buyer, seller, webCoin, webPrice, treasury, (await readCoin(c, webCoin)).royalties),
  ['sold'],
);
assert.equal((await c.getBalance(seller)) - sellerBefore, 92503 + listingRent);
assert.deepEqual(
  await Promise.all([treasury, first, last].map(async (k, i) => (await c.getBalance(k)) - before[i])),
  [2500, 1650, 3350],
);
assert.equal(await owner(asset.asset), buyer.toBase58());
assert.equal(await c.getAccountInfo(listingKey(asset.asset)), null);
await views.checkSale(c, firstSale, asset.asset, buyer, seller);
await views.checkListing(listingKey(asset.asset), asset.asset, seller, 'filled');
passed('Web SOL listing and purchase', firstSale);
const funds = (currency: Currency, offer: PublicKey) => ({
  currency,
  buyerToken: ata(currency, buyer),
  vault: ata(currency, offer),
});
const make = (
  nonce: number,
  target: PublicKey,
  collectionBid: boolean,
  currency: Currency,
  expiry = future,
) =>
  program.methods
    .makeOffer(new BN(nonce), collectionBid, price, expiry)
    .accountsStrict({
      buyer,
      market,
      target,
      offer: offerKey(nonce),
      funds: funds(currency, offerKey(nonce)),
      systemProgram,
    })
    .instruction();
const cancel = (nonce: number, currency: Currency, caller: PublicKey, buyerToken = ata(currency, buyer)) =>
  program.methods
    .cancelOffer()
    .accountsStrict({
      caller,
      buyer,
      offer: offerKey(nonce),
      funds: { ...funds(currency, offerKey(nonce)), buyerToken },
    })
    .instruction();
const accept = (
  nonce: number,
  coin: Coin,
  currency: Currency,
  net = min,
  buyerToken = ata(currency, buyer),
) =>
  program.methods
    .acceptOffer(price, net)
    .accountsStrict({
      seller,
      buyer,
      market,
      coin,
      offer: offerKey(nonce),
      funds: { ...funds(currency, offerKey(nonce)), buyerToken },
      systemProgram,
    })
    .remainingAccounts(recipients(currency))
    .instruction();
async function checkOfferSettlement(
  signature: string,
  offer: PublicKey,
  extra: { listing?: PublicKey; vault?: PublicKey } = {},
) {
  const tx = await c.getTransaction(signature, {
    commitment: 'confirmed',
    maxSupportedTransactionVersion: 0,
  });
  assert.ok(tx?.meta && !tx.meta.err);
  const { meta } = tx;
  const balance = (key: PublicKey) => {
    const i = tx.transaction.message.staticAccountKeys.findIndex((k) => k.equals(key));
    assert.ok(i >= 0, 'Missing settlement account ' + key);
    return {
      before: meta.preBalances[i],
      after: meta.postBalances[i],
      delta: meta.postBalances[i] - meta.preBalances[i],
    };
  };
  // The bidder recovers the offer rent, and the token vault rent for a token bid.
  const order = balance(offer);
  assert.equal(order.after, 0);
  const offerRent = order.before - (extra.vault ? 0 : price.toNumber());
  const vaultRent = extra.vault ? balance(extra.vault).before : 0;
  if (extra.vault) assert.equal(balance(extra.vault).after, 0);
  assert.equal(balance(buyer).delta, offerRent + vaultRent);
  const listingRent = extra.listing ? balance(extra.listing).before : 0;
  if (extra.listing) assert.equal(balance(extra.listing).after, 0);
  assert.equal(balance(seller).delta + meta.fee - listingRent, extra.vault ? 0 : 92_503);
  if (!extra.vault)
    assert.deepEqual(
      [treasury, first, last].map((key) => balance(key).delta),
      [2500, 1650, 3350],
    );
}
const other = await coin(),
  another = await coin();
await assert.rejects(send([bidder], await make(1, other.asset, true, native)), /Target/);
const otherCoin = { asset: other.asset, collection: collection.publicKey };
const makeSig = await send(
  [bidder],
  await web.makeOffer(buyer, other.asset, 1n, webPrice, future.toNumber()),
  ['offerMade'],
);
assert.equal((await web.readOffer(buyer, 1n))?.price.toString(), String(webPrice));
await views.checkOffer(offerKey(1), buyer, 'open', makeSig, 'OfferMade');
await assert.rejects(send([admin], await accept(1, another, native)), /Target/);
await assert.rejects(send([admin], await accept(1, other, native, price)), /Price/);
await assert.rejects(send([admin], await cancel(1, native, seller)), /Authority/);
const acceptSig = await send(
  [admin],
  await web.acceptOffer(
    seller,
    buyer,
    otherCoin,
    1n,
    webPrice,
    webMin,
    treasury,
    (await readCoin(c, otherCoin)).royalties,
  ),
  ['offerAccepted', 'sold'],
);
await checkOfferSettlement(acceptSig, offerKey(1));
await views.checkOffer(offerKey(1), buyer, 'filled', acceptSig, 'OfferAccepted');
await views.checkSale(c, acceptSig, other.asset, buyer, seller);
assert.equal(await owner(other.asset), buyer.toBase58());
assert.equal(await c.getAccountInfo(offerKey(1)), null);
passed('Web SOL item offer acceptance', acceptSig);

const listAndAccept = await coin();
const listedCoin = { asset: listAndAccept.asset, collection: collection.publicKey };
const order = 1000n;
await send([admin], await web.list(seller, listedCoin, webPrice, webMin, future.toNumber()), ['listed']);
await send([bidder], await web.makeOffer(buyer, listedCoin.asset, order, webPrice, future.toNumber()), [
  'offerMade',
]);
const listedSale = await send(
  [admin],
  [
    await web.delist(seller, seller, listedCoin),
    await web.acceptOffer(
      seller,
      buyer,
      listedCoin,
      order,
      webPrice,
      webMin,
      treasury,
      (await readCoin(c, listedCoin)).royalties,
    ),
  ],
  ['delisted', 'offerAccepted', 'sold'],
);
assert.equal(await owner(listedCoin.asset), buyer.toBase58());
assert.equal(await web.readListing(listedCoin.asset), null);
assert.equal(await web.readOffer(buyer, order), null);
await checkOfferSettlement(listedSale, web.offerAddress(buyer, order), {
  listing: listingKey(listedCoin.asset),
});
await views.checkOffer(web.offerAddress(buyer, order), buyer, 'filled', listedSale, 'OfferAccepted');
await views.checkSale(c, listedSale, listedCoin.asset, buyer, seller);
passed('Web SOL listed item offer acceptance', listedSale);

const revoked = 1001n;
await send([bidder], await web.makeOffer(buyer, another.asset, revoked, webPrice, future.toNumber()), [
  'offerMade',
]);
const escrow = await c.getBalance(web.offerAddress(buyer, revoked));
const balanceBeforeCancel = await c.getBalance(buyer);
const returned = await send([bidder], await web.cancelOffer(buyer, buyer, revoked), ['offerCancelled']);
const cancelled = await c.getTransaction(returned, {
  commitment: 'confirmed',
  maxSupportedTransactionVersion: 0,
});
assert.ok(cancelled?.meta);
assert.equal((await c.getBalance(buyer)) + cancelled.meta.fee - balanceBeforeCancel, escrow);
assert.equal(await web.readOffer(buyer, revoked), null);
await views.checkOffer(web.offerAddress(buyer, revoked), buyer, 'cancelled', returned, 'OfferCancelled');
passed('Web SOL bidder cancellation', returned);
let nonce = 2;
async function waitForExpiry(ends: BN) {
  const deadline = Date.now() + 60000;
  while ((await now()) < ends.toNumber()) {
    assert.ok(Date.now() < deadline, 'Validator clock stopped');
    await Bun.sleep(300);
  }
}
for (const tokenProgram of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
  const mint = await createMint(c, admin, seller, null, 6, undefined, undefined, tokenProgram);
  const currency = { mint, tokenProgram },
    item = await coin();
  await assert.rejects(send([admin], await list(item, currency)), /Currency/);
  policy.paymentMints.push(mint);
  await send([admin], await configure(policy), ['configUpdated']);
  for (const wallet of [buyer, seller, treasury, first, last, offerKey(nonce)])
    await getOrCreateAssociatedTokenAccount(
      c,
      admin,
      mint,
      wallet,
      true,
      'confirmed',
      undefined,
      tokenProgram,
    );
  await mintTo(c, admin, mint, ata(currency, buyer)!, admin, 1_000_000, [], undefined, tokenProgram);
  const balance = async (wallet: PublicKey) =>
    (await getAccount(c, ata(currency, wallet)!, 'confirmed', tokenProgram)).amount;
  await send([admin], await list(item, currency), ['listed']);
  await assert.rejects(send([bidder], await buy(item, native)), /Price/);
  const buySig = await send([bidder], await buy(item, currency), ['sold']);
  assert.equal(await owner(item.asset), buyer.toBase58());
  assert.equal(await c.getAccountInfo(listingKey(item.asset)), null);
  await views.checkSale(c, buySig, item.asset, buyer, seller, mint);
  assert.deepEqual(await Promise.all([seller, treasury, first, last].map(balance)), [
    92503n,
    2500n,
    1650n,
    3350n,
  ]);
  await send([bidder], await make(nonce, collection.publicKey, true, currency), ['offerMade']);
  assert.equal(await balance(offerKey(nonce)), 100003n);
  await transfer(
    c,
    bidder,
    ata(currency, buyer)!,
    ata(currency, offerKey(nonce))!,
    bidder,
    5,
    [],
    undefined,
    tokenProgram,
  );
  const fresh = await coin();
  const payees = [seller, treasury, first, last];
  const balancesBefore = await Promise.all(payees.map(balance));
  const saleSig = await send([admin], await accept(nonce, fresh, currency), ['offerAccepted', 'sold']);
  assert.deepEqual(
    await Promise.all(payees.map(async (wallet, i) => (await balance(wallet)) - balancesBefore[i])),
    [92_503n, 2500n, 1650n, 3350n],
  );
  await checkOfferSettlement(saleSig, offerKey(nonce), { vault: ata(currency, offerKey(nonce))! });
  assert.equal(await owner(fresh.asset), buyer.toBase58());
  await views.checkOffer(offerKey(nonce), buyer, 'filled', saleSig, 'OfferAccepted');
  assert.equal(await balance(buyer), 799994n);
  assert.equal(await c.getAccountInfo(ata(currency, offerKey(nonce))!), null);
  nonce++;
  await getOrCreateAssociatedTokenAccount(
    c,
    admin,
    mint,
    offerKey(nonce),
    true,
    'confirmed',
    undefined,
    tokenProgram,
  );
  await send([bidder], await make(nonce, item.asset, false, currency), ['offerMade']);
  await send([admin], await configure({ ...policy, paymentMints: [] }), ['configUpdated']);
  const alternate = await createAccount(c, admin, mint, buyer, Keypair.generate(), undefined, tokenProgram);
  await assert.rejects(
    send([bidder], await cancel(nonce, currency, buyer, ata(currency, seller))),
    /Recipient/,
  );
  const refundSig = await send([bidder], await cancel(nonce, currency, buyer, alternate), ['offerCancelled']);
  await views.checkOffer(offerKey(nonce), buyer, 'cancelled', refundSig, 'OfferCancelled');
  assert.equal((await getAccount(c, alternate, 'confirmed', tokenProgram)).amount, 100003n);
  assert.equal(await balance(buyer), 699991n);
  passed(
    tokenProgram.equals(TOKEN_PROGRAM_ID)
      ? 'SPL trades and offer refund'
      : 'Token-2022 trades and offer refund',
    refundSig,
  );
  nonce++;
  if (tokenProgram.equals(TOKEN_PROGRAM_ID)) {
    await send([admin], await configure(policy), ['configUpdated']);
    const exact = nonce++,
      expire = nonce++,
      gift = await coin();
    for (const n of [exact, expire])
      await getOrCreateAssociatedTokenAccount(
        c,
        admin,
        mint,
        offerKey(n),
        true,
        'confirmed',
        undefined,
        tokenProgram,
      );
    await send([bidder], await make(exact, gift.asset, false, currency), ['offerMade']);
    const end = new BN((await now()) + 20);
    await send([bidder], await make(expire, gift.asset, false, currency, end), ['offerMade']);
    await setAuthority(
      c,
      bidder,
      ata(currency, buyer)!,
      bidder,
      AuthorityType.AccountOwner,
      seller,
      [],
      undefined,
      tokenProgram,
    );
    await send([admin], await accept(exact, gift, currency, min, null), ['offerAccepted', 'sold']);
    assert.equal(await c.getAccountInfo(ata(currency, offerKey(exact))!), null);
    await waitForExpiry(end);
    await assert.rejects(send([admin], await cancel(expire, currency, seller)), /Recipient/);
    await send([admin], await cancel(expire, currency, seller, alternate), ['offerCancelled']);
    assert.equal((await getAccount(c, alternate, 'confirmed', tokenProgram)).amount, 200006n);
  }
}
const feeMint = Keypair.generate();
const space = getMintLen([ExtensionType.TransferFeeConfig]);
await sendAndConfirmTransaction(
  c,
  new Transaction().add(
    SystemProgram.createAccount({
      fromPubkey: seller,
      newAccountPubkey: feeMint.publicKey,
      space,
      lamports: await c.getMinimumBalanceForRentExemption(space),
      programId: TOKEN_2022_PROGRAM_ID,
    }),
    createInitializeTransferFeeConfigInstruction(
      feeMint.publicKey,
      seller,
      seller,
      100,
      1000n,
      TOKEN_2022_PROGRAM_ID,
    ),
    createInitializeMintInstruction(feeMint.publicKey, 6, seller, null, TOKEN_2022_PROGRAM_ID),
  ),
  [admin, feeMint],
  { commitment: 'confirmed' },
);
await send([admin], await configure({ ...policy, paymentMints: [feeMint.publicKey] }), ['configUpdated']);
await assert.rejects(
  send([admin], await list(another, { mint: feeMint.publicKey, tokenProgram: TOKEN_2022_PROGRAM_ID })),
  /Currency/,
);
const override = await coin([
  {
    plugin: {
      __kind: 'Royalties',
      fields: [
        {
          basisPoints: 1000,
          creators: [{ address: publicKey(last.toBase58()), percentage: 100 }],
          ruleSet: { __kind: 'None' },
        },
      ],
    },
    authority: null,
  },
]);
await send([admin], await list(override, native, future, price, new BN(85000)), ['listed']);
const beforeOverride = await c.getBalance(last);
await send(
  [bidder],
  await buy(
    override,
    native,
    price,
    [seller, treasury, last].map((k) => dest(native, k)),
  ),
  ['sold'],
);
assert.equal((await c.getBalance(last)) - beforeOverride, 10000);
const delegated = await coin([
  { plugin: { __kind: 'PermanentTransferDelegate', fields: [{}] }, authority: null },
]);
await assert.rejects(send([admin], await list(delegated)), /Asset/);
const ends = new BN((await now()) + 20);
await send([admin], await list(another, native, ends), ['listed']);
await send([bidder], await web.makeOffer(buyer, asset.asset, BigInt(nonce), webPrice, ends.toNumber()), [
  'offerMade',
]);
await waitForExpiry(ends);
await assert.rejects(send([bidder], await buy(another)), /Terms/);
await send([bidder], await delist(another, buyer), ['delisted']);
const escrowBefore = await c.getBalance(offerKey(nonce));
const buyerBefore = await c.getBalance(buyer);
const cancelSig = await send([admin], await web.cancelOffer(seller, buyer, BigInt(nonce)), [
  'offerCancelled',
]);
assert.equal((await c.getBalance(buyer)) - buyerBefore, escrowBefore);
await views.checkOffer(offerKey(nonce), buyer, 'expired', cancelSig, 'OfferCancelled');
assert.equal(await owner(another.asset), seller.toBase58());
assert.equal(await c.getAccountInfo(offerKey(nonce)), null);
await views.checkListing(listingKey(another.asset), another.asset, seller, 'expired');
passed('expired SOL order return', cancelSig);
console.log(
  'Marketplace transaction CU ranges',
  Object.fromEntries([...units].map(([name, values]) => [name, [Math.min(...values), Math.max(...values)]])),
);
