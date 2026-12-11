// Client of the Luster marketplace program (luster-finance/contracts `programs/marketplace`,
// docs/MARKETPLACE.md): escrowed Core listings, buy now and item offers, settled in SOL. The IDL and its type
// are copied from contracts `client/idl/marketplace.json` and `client/types/marketplace.ts`.
import { Buffer } from "buffer"

import { BN, Program } from "@anchor-lang/core"
import { deserializeAssetV1, deserializeCollectionV1 } from "@metaplex-foundation/mpl-core"
import { lamports, publicKey } from "@metaplex-foundation/umi"
import {
  type AccountInfo,
  type AccountMeta,
  type Connection,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js"

import type { Royalties } from "../market/fees.ts"
import type { Marketplace } from "./idl/marketplace.d"
import idl from "./idl/marketplace.json" with { type: "json" }

export const coreProgram = new PublicKey("CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d")
const systemProgram = SystemProgram.programId
// SOL: no mint and no token accounts anywhere in an instruction.
const sol = { mint: null, tokenProgram: null }
const solFunds = { currency: sol, buyerToken: null, vault: null }
const u64 = (value: bigint) => new BN(value.toString())

export interface Policy {
  admin: PublicKey
  treasury: PublicKey
  feeBps: number
  paused: boolean
  paymentMints: PublicKey[]
}
/** A coin as the program addresses it: the Core asset and the collection that proves its membership. */
export interface Coin {
  asset: PublicKey
  collection: PublicKey
}

export function marketplace(connection: Connection, programId: PublicKey) {
  // The IDL carries the local genesis address; each cluster passes the address it deployed.
  const program = new Program<Marketplace>(
    { ...idl, address: programId.toBase58() } as unknown as Marketplace,
    { connection },
  )
  const pda = (...seeds: Uint8Array[]) => PublicKey.findProgramAddressSync(seeds, programId)[0]
  const market = pda(Buffer.from("market"))
  const listingAddress = (asset: PublicKey) => pda(Buffer.from("listing"), asset.toBuffer())
  const offerAddress = (buyer: PublicKey, nonce: bigint) =>
    pda(Buffer.from("offer"), buyer.toBuffer(), u64(nonce).toArrayLike(Buffer, "le", 8))
  const core = (coin: Coin) => ({ ...coin, coreProgram })

  /**
   * Settlement recipients, all writable, in the order the program requires: the seller, the treasury, then one
   * wallet per creator in plugin order (including zero shares).
   */
  const payouts = (seller: PublicKey, treasury: PublicKey, royalties: Royalties | null) =>
    [seller, treasury, ...(royalties?.creators ?? []).map((c) => new PublicKey(c.address))].map(
      (pubkey): AccountMeta => ({ pubkey, isWritable: true, isSigner: false }),
    )

  return {
    programId,
    market,
    listingAddress,
    offerAddress,
    readMarket: () => program.account.market.fetchNullable(market),
    readListing: (asset: PublicKey) => program.account.listing.fetchNullable(listingAddress(asset)),
    readOffer: (buyer: PublicKey, nonce: bigint) =>
      program.account.offer.fetchNullable(offerAddress(buyer, nonce)),

    /** Only the program's upgrade authority can initialize the market. */
    initialize: (authority: PublicKey, policy: Policy) =>
      program.methods
        .initialize(policy)
        .accountsStrict({
          authority,
          market,
          program: programId,
          programData: PublicKey.findProgramAddressSync(
            [programId.toBuffer()],
            new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111"),
          )[0],
          systemProgram,
        })
        .instruction(),

    /** Changes fee, treasury, pause and payment mints. Only the market's admin can sign it. */
    configure: (admin: PublicKey, policy: Policy) =>
      program.methods.configure(policy).accountsStrict({ market, admin }).instruction(),

    /** Moves the coin into the listing's escrow. `expiry` is an exclusive Unix time in seconds. */
    list: (seller: PublicKey, coin: Coin, price: bigint, minProceeds: bigint, expiry: number) =>
      program.methods
        .list(u64(price), u64(minProceeds), new BN(expiry))
        .accountsStrict({
          market,
          seller,
          coin: core(coin),
          currency: sol,
          listing: listingAddress(coin.asset),
          systemProgram,
        })
        .instruction(),

    updateListing: (
      seller: PublicKey,
      asset: PublicKey,
      price: bigint,
      minProceeds: bigint,
      expiry: number,
    ) =>
      program.methods
        .updateListing(u64(price), u64(minProceeds), new BN(expiry))
        .accountsStrict({ market, seller, listing: listingAddress(asset) })
        .instruction(),

    /** Returns the coin to the seller. After expiry anyone may call it; before, only the seller. */
    delist: (caller: PublicKey, seller: PublicKey, coin: Coin) =>
      program.methods
        .delist()
        .accountsStrict({
          caller,
          seller,
          coin: core(coin),
          listing: listingAddress(coin.asset),
          systemProgram,
        })
        .instruction(),

    /** Fails on chain unless the listing still asks exactly `expectedPrice` from `seller`. */
    buy: (
      buyer: PublicKey,
      seller: PublicKey,
      coin: Coin,
      expectedPrice: bigint,
      treasury: PublicKey,
      royalties: Royalties | null,
    ) =>
      program.methods
        .buy(u64(expectedPrice))
        .accountsStrict({
          buyer,
          seller,
          market,
          coin: core(coin),
          listing: listingAddress(coin.asset),
          currency: sol,
          sourceToken: null,
          systemProgram,
        })
        .remainingAccounts(payouts(seller, treasury, royalties))
        .instruction(),

    /** Escrows `price` in the offer account until it is accepted, cancelled or expires. */
    makeOffer: (buyer: PublicKey, asset: PublicKey, nonce: bigint, price: bigint, expiry: number) =>
      program.methods
        .makeOffer(u64(nonce), false, u64(price), new BN(expiry))
        .accountsStrict({
          buyer,
          market,
          target: asset,
          offer: offerAddress(buyer, nonce),
          funds: solFunds,
          systemProgram,
        })
        .instruction(),

    /** Refunds the bidder. After expiry anyone may call it; before, only the bidder. */
    cancelOffer: (caller: PublicKey, buyer: PublicKey, nonce: bigint) =>
      program.methods
        .cancelOffer()
        .accountsStrict({ caller, buyer, offer: offerAddress(buyer, nonce), funds: solFunds })
        .instruction(),

    /** Fails on chain unless the offer still bids `expectedPrice` and the seller nets `minProceeds`. */
    acceptOffer: (
      seller: PublicKey,
      buyer: PublicKey,
      coin: Coin,
      nonce: bigint,
      expectedPrice: bigint,
      minProceeds: bigint,
      treasury: PublicKey,
      royalties: Royalties | null,
    ) =>
      program.methods
        .acceptOffer(u64(expectedPrice), u64(minProceeds))
        .accountsStrict({
          seller,
          buyer,
          market,
          coin: core(coin),
          offer: offerAddress(buyer, nonce),
          funds: solFunds,
          systemProgram,
        })
        .remainingAccounts(payouts(seller, treasury, royalties))
        .instruction(),
  }
}

const account = (address: PublicKey, info: AccountInfo<Buffer>) => ({
  publicKey: publicKey(address.toBase58()),
  owner: publicKey(info.owner.toBase58()),
  data: info.data,
  lamports: lamports(info.lamports),
  executable: false,
})
type Plugin = { basisPoints: number; creators: { address: string; percentage: number }[] }
const royaltiesOf = (plugin: Plugin | undefined): Royalties | null =>
  plugin
    ? {
        basisPoints: plugin.basisPoints,
        creators: plugin.creators.map((c) => ({
          address: String(c.address),
          percentage: c.percentage,
        })),
      }
    : null

/**
 * The coin's current owner and the royalties a sale will pay, read from the Core accounts as the program reads
 * them: the asset's own Royalties plugin when present, otherwise the collection's, otherwise none.
 */
export async function readCoin(connection: Connection, coin: Coin) {
  const [asset, collection] = await connection.getMultipleAccountsInfo(
    [coin.asset, coin.collection],
    "confirmed",
  )
  if (!asset?.owner.equals(coreProgram) || !collection?.owner.equals(coreProgram))
    throw new Error("The coin or its collection is not a Metaplex Core account.")
  const a = deserializeAssetV1(account(coin.asset, asset))
  const c = deserializeCollectionV1(account(coin.collection, collection))
  if (
    a.updateAuthority.type !== "Collection" ||
    a.updateAuthority.address !== coin.collection.toBase58()
  )
    throw new Error("The coin does not belong to the Luster collection.")
  return {
    owner: new PublicKey(a.owner),
    name: a.name,
    royalties: royaltiesOf(a.royalties) ?? royaltiesOf(c.royalties),
  }
}
