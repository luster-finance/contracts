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
import type { Marketplace } from '../client/types/marketplace';
import idl from '../client/idl/marketplace.json' with { type: 'json' };
import { coreProgram } from '../client/coin-nft.mjs';
const url = process.env.ANCHOR_PROVIDER_URL!;
assert.equal(new URL(url).hostname, '127.0.0.1');
const c = new Connection(url, 'confirmed');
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
const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) => ({ pubkey, isWritable, isSigner });
let sequence = 0;
async function send(k: Keypair[], ix: TransactionInstruction, events?: string[]) {
  const sig = await sendAndConfirmTransaction(
    c,
    new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 240000 + ++sequence }), ix),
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
await assert.rejects(send([bidder], await configure(policy, buyer)), /Authority/);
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
const asset = await coin();
await assert.rejects(send([bidder], await list(asset, native, future, price, min, buyer)), /Asset/);
await assert.rejects(send([admin], await list({ ...asset, collection: null })), /Asset/);
await assert.rejects(send([admin], await list(asset, native, new BN(1))), /Terms/);
await send([admin], await list(asset), ['listed']);
assert.equal(await owner(asset.asset), listingKey(asset.asset).toBase58());
await assert.rejects(send([bidder], await delist(asset, buyer)), /Authority/);
await assert.rejects(send([bidder], await reprice(asset, buyer, price)), /ConstraintHasOne/);
await send([admin], await reprice(asset, seller, new BN(110000)), ['listingUpdated']);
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
await send([admin], await delist(asset, seller), ['delisted']);
assert.equal(await owner(asset.asset), seller.toBase58());
await send([admin], await configure(policy), ['configUpdated']);
await send([admin], await list(asset, native, future, price, new BN(93000)), ['listed']);
await assert.rejects(send([bidder], await buy(asset)), /Price/);
await send([admin], await reprice(asset, seller, price), ['listingUpdated']);
const sellerBefore = await c.getBalance(seller);
const listingRent = await c.getBalance(listingKey(asset.asset));
const before = await Promise.all([treasury, first, last].map((k) => c.getBalance(k)));
const firstSale = await send([bidder], await buy(asset), ['sold']);
assert.equal((await c.getBalance(seller)) - sellerBefore, 92503 + listingRent);
assert.deepEqual(
  await Promise.all([treasury, first, last].map(async (k, i) => (await c.getBalance(k)) - before[i])),
  [2500, 1650, 3350],
);
assert.equal(await owner(asset.asset), buyer.toBase58());
assert.equal(await c.getAccountInfo(listingKey(asset.asset)), null);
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
const other = await coin(),
  another = await coin();
await assert.rejects(send([bidder], await make(1, other.asset, true, native)), /Target/);
await send([bidder], await make(1, other.asset, false, native), ['offerMade']);
await assert.rejects(send([admin], await accept(1, another, native)), /Target/);
await assert.rejects(send([admin], await accept(1, other, native, price)), /Price/);
await assert.rejects(send([admin], await cancel(1, native, seller)), /Authority/);
await send([admin], await accept(1, other, native), ['offerAccepted', 'sold']);
assert.equal(await owner(other.asset), buyer.toBase58());
assert.equal(await c.getAccountInfo(offerKey(1)), null);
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
  await send([bidder], await buy(item, currency), ['sold']);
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
  await send([admin], await accept(nonce, fresh, currency), ['offerAccepted', 'sold']);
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
  await send([bidder], await cancel(nonce, currency, buyer, alternate), ['offerCancelled']);
  assert.equal((await getAccount(c, alternate, 'confirmed', tokenProgram)).amount, 100003n);
  assert.equal(await balance(buyer), 699991n);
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
await send([bidder], await make(nonce, asset.asset, false, native, ends), ['offerMade']);
await waitForExpiry(ends);
await assert.rejects(send([bidder], await buy(another)), /Terms/);
await send([bidder], await delist(another, buyer), ['delisted']);
await send([admin], await cancel(nonce, native, seller), ['offerCancelled']);
assert.equal(await owner(another.asset), seller.toBase58());
assert.equal(await c.getAccountInfo(offerKey(nonce)), null);
if (process.env.INDEXER_TEST_URL) {
  const base = process.env.INDEXER_TEST_URL;
  const saleTx = await c.getTransaction(firstSale, {
    commitment: 'confirmed',
    maxSupportedTransactionVersion: 0,
  });
  assert.ok(saleTx);
  const path =
    base + '/v1/price-history/coin/' + asset.asset.toBase58() + '?mint=' + systemProgram.toBase58();
  const deadline = Date.now() + 20000;
  async function readChart() {
    while (Date.now() < deadline) {
      const chart = await fetch(path, { signal: AbortSignal.timeout(3000) });
      if (chart.status !== 503) {
        assert.equal(chart.status, 200);
        const snapshot: import('../indexer/model').Snapshot<import('../indexer/model').PriceHistory> =
          await chart.json();
        if (snapshot.head && snapshot.head.slot >= saleTx!.slot) return snapshot;
      }
      await Bun.sleep(150);
    }
    throw Error('Indexer did not reach confirmed marketplace sale');
  }
  const snapshot = await readChart();
  assert.deepEqual(
    snapshot.data.sales.items.map((s) => [s.signature, s.price, s.fee, s.royalty]),
    [[firstSale, '100003', '2500', '5000']],
  );
}
console.log(
  'Marketplace transaction CU ranges',
  Object.fromEntries([...units].map(([name, values]) => [name, [Math.min(...values), Math.max(...values)]])),
);
