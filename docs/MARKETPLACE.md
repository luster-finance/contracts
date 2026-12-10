# Core marketplace

The [Anchor IDL](../client/idl/marketplace.json) and [TypeScript type](../client/types/marketplace.ts) describe the local program. A sale transfers an existing Core asset. The machine's registration, draw and buyback programs retain their own signing PDAs.

## Orders and custody

A seller signs `list(price, min_proceeds, expiry)`. The listing PDA owns the Core asset until sale or return. This follows Tensor's Core listing instruction. A wallet can revoke an owner-managed transfer delegate. Maintaining an executable non-custodial order would also require tracking delegate changes, transfers and plugin conflicts. Escrow gives one on-chain owner and one executable listing per asset. The seller can update price, minimum net proceeds and expiry. To change currency, delist and list again. [Tensor Core listing](https://github.com/tensor-foundation/marketplace/blob/8be7f2c3d60c18871e0913b5f837408eeb69047d/program/src/instructions/mpl_core/list.rs) · [Core delegate revocation](https://github.com/metaplex-foundation/mpl-core/issues/223)

| PDA | Seeds, in order | Exit |
| --- | --- | --- |
| Market | UTF-8 `market` | Durable configuration |
| Listing | UTF-8 `listing`, asset public key | Seller receives rent on buy or delist |
| Offer | UTF-8 `offer`, bidder public key, nonce as eight little-endian bytes | Bidder receives rent, unused funds and unsolicited vault deposits on accept or cancel |

Anchor 1.2.2 clients should derive the listing explicitly and pass it to `accountsStrict()` for list, buy and delist. The generated composite seed path `coin.asset` cannot be auto-resolved. Derive it with `PublicKey.findProgramAddressSync([Buffer.from('listing'), asset.toBuffer()], program.programId)[0]`.

Amounts are u64 base units. Expiry is an exclusive i64 Unix timestamp in seconds. Before expiry only the maker can cancel. At or after expiry anyone can return an NFT or refund an offer to its maker. Pause and currency removal block trading and permit cancellation. A listing seller can delist and accept a bid in the same transaction. The bidder can fund independent item or collection bids with different nonces. A collection bid accepts one asset whose Core update authority proves membership. Tiers are machine-specific. Buyers can filter listings by tier. The program currently accepts bids scoped to an item or a collection.

## Payment and royalty contract

SOL uses the all-zero public key in events and null mint/token accounts in instructions. Configure up to eight distinct SPL payment mints. Both SPL Token and base-layout Token-2022 mints are supported. The program rejects extended mints, including transfer fees, hooks and permanent delegates. Local tests use six-decimal mints. For a future USDC configuration, select the address for the target cluster from [Circle's issuer registry](https://developers.circle.com/stablecoins/usdc-contract-addresses).

For SPL, prepare the bidder's ATA and offer PDA's ATA before making a bid. The ATA program permits permissionless, idempotent creation. The caller can create needed ATAs in the same transaction. For a refund or surplus, supply the bidder's ATA. If it is unavailable, any caller may provide a base-layout account for the same mint owned by the bidder with no delegate or separate close authority. A caller can create this account for the bidder. Accepting an exactly funded SPL bid requires only the vault and currency accounts; pass null for the bidder token account. Buy uses the buyer's ATA. Accept uses the offer's ATA. Settlement requires remaining accounts in this exact order, all writable:

1. Seller wallet for SOL or seller ATA for SPL.
2. Configured treasury wallet or ATA.
3. One wallet or ATA per creator, in Core plugin order, including any zero share.

The program reads Core-owned asset and collection data, validates membership, and uses asset royalties when present, otherwise collection royalties. No plugin means zero royalties. The client cannot supply royalty rates. Core processes its transfer rule set on the transfer CPI. These rules govern transfers through Luster. Collection owners control the transfer policy for other programs. [Core royalties](https://www.metaplex.com/docs/smart-contracts/core/plugins/royalties)

For price `P`, fee `F = floor(P × fee_bps / 10000)`, royalty `R = floor(P × royalty_bps / 10000)`, and seller proceeds `P − F − R`. Intermediate multiplication uses u128. Each creator before the last receives `floor(R × percentage / 100)`. The last receives the remainder. Percentages must sum to 100 for a nonempty creator list. With a price of 100,003, a 250 bps fee, 500 bps royalties and shares 33/67, the treasury receives 2,500, creators receive 1,650 and 3,350, and the seller receives 92,503. The program rejects a negative net or one below the seller's minimum. The `Sold.royalty` and `fee` fields are gross allocations. A buyer who is also a creator or treasury retains their own allocated share on a direct purchase. Core/network fees and account rent are separate.

## Events

Each successful instruction emits the event below. Accept emits both `OfferAccepted` and `Sold`. Every fill produces exactly one `Sold` event. Log discriminators, integer widths and field order are in the IDL. Reused order addresses represent new orders after a close. Use transaction position for immutable activity and sale IDs.

| Event | Payload in serialization order |
| --- | --- |
| ConfigUpdated | Policy containing admin, treasury, fee bps, paused, payment mint list |
| Listed, ListingUpdated | Order PDA and Listing containing seller, asset, collection, design, mint, price, minimum proceeds, expiry |
| Delisted | Order, seller, asset, expired flag |
| OfferMade | Order and Offer containing buyer, target, collection-bid flag, mint, price, expiry, nonce |
| OfferCancelled | Order, buyer, expired flag |
| OfferAccepted | Order, asset, buyer, seller |
| Sold | Order, asset, collection, design, seller, buyer, mint, price, fee, total royalty, Unix timestamp |

Design uses SHA-256 of the concatenation of UTF-8 `luster-design-v1`, the 32-byte collection key, and the Core name after stripping a trailing space, hash and decimal serial (e.g. `Theron Owl #01` becomes `Theron Owl`). Standalone assets use their own public key as namespace. Display the resulting 32 bytes as base58. Choose distinct names for different designs inside one collection. A rename changes the design of future sales. If a rename changes the design of an escrowed listing, the seller must delist and relist under the new design. Prior sales retain the identity observed at settlement.

## Authorities and threat model

- **Initialization and fees.** Only the executable's upgrade authority can initialize the market. The assigned admin signer can rotate admin, update treasury, set fees from 0 to 1,000 bps, allow mints and pause. A multisig vault PDA can sign by CPI. Decide admin/upgrade keys, treasury, fee and allowed mints before public deployment. The checked-in program address is a local genesis identity.
- **Competing fills and price changes.** Buy checks the caller's expected price, payment mint, seller and listing PDA. A competing successful fill closes the order. Accept binds target, bidder, amount, currency and seller minimum. Core transfer and all payments roll back together on failure.
- **Ownership and collection authority.** Listing and accepting require the current asset owner. Escrow signing seeds bind the specific NFT. Admission rejects external adapters and delegates, including permanent burn, freeze and transfer delegates. Reads are bounded at 8 KiB per Core account, 16 registry entries and five creators. The issuer retains authority over mutable Core rules. An issuer that later imposes a transfer restriction can delay an escrow return until it restores transfers. The Web catalog should identify Luster's issuer-controlled collections by address.
- **Royalties and availability.** Each fill reloads the effective royalty data. Omitting a collection, replacing payout accounts or using a different fee-bearing currency fails settlement. A royalty or fee increase can make a listing unfillable at its minimum proceeds. The seller can cancel or reprice. Recipients of very small SOL amounts may require an already rent-exempt wallet. For SPL settlement, provision the recipient ATAs; token issuer freezes can suspend payments or refunds.
- **Griefing and refunds.** Each bidder pays for its own escrow. Cancelling requires no counterparty. No seller receives a bidder's surplus, and third-party expiry callers receive no order rent. Display collection address, currency and price before signing. Two independently controlled wallets can still trade with each other, so a recorded sale is evidence of settlement, not an appraisal.
