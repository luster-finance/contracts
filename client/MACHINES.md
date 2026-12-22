# Paid prize pools

Gacha serves fixed inventory pools and weighted machines. Use the Gacha IDL for instructions and events and the TypeScript helpers in `gacha.mts` for addresses, signed quotes and selection replay. Pool creation starts paused. The upgrade authority creates a pool with an explicit admin, proceeds wallet, quote signer and six-decimal settlement mint. Its admin can rotate these keys, publish prices and weights, pause sales and register or remove prizes. A multisig vault may sign through CPI. Provision the stablecoin, program, oracle, Core and signing identities for the chosen cluster before opening sales.

See the [MagicBlock instructions, replay and timeout rules](../docs/MAGICBLOCK.md) for the opt-in paid route.

## Inventory and display

`Machine` is derived from `["machine", u64le(pool_id)]`. The four tier indices go from common to grail. Each holds 128 reusable positions, indexed 0–127. `Prize` at `["prize", pool, tier_byte, position_byte]` records the Core asset, declared value and rent sponsor. A register transaction transfers the existing asset from the admin to the pool PDA. Removal returns it to the current admin. Fulfillment transfers it to the recorded buyer. Removal and fulfillment close the prize slot and return its lamports to its original sponsor.

The pool publishes its settlement mint, decimals, ticket price, buyback basis points, version, four weights, remaining counts, occupancy bitmaps and sums of declared value. Read the pool in a single RPC response. To show individual prizes, fetch occupied slots and retry if the version changed. For live tiers, let W be the sum of their weights. A tier with weight w and n remaining prizes has probability w/W. Each of its prizes has probability w/(W × n). EV in mint base units is the sum of (w/W) × (tier total value/n) over live tiers. An empty tier has zero probability. A sold-out pool has no next-draw EV. Divide by 10⁶ to display settlement currency units. USD display assumes the operator configured the intended USD stablecoin. Declared values are operator appraisals.

## Buy, reveal and collect

1. Read the pool and a fresh 16-byte request ID. The receipt PDA uses `["ticket", pool, buyer, request_id]`. The backend prices the ticket from its CoinGecko rate and signs `encodeMachineQuote(pool, state, fields)`. The 168-byte Ed25519 envelope uses this program ID, buyer, payment mint, amount, expiry and receipt as treasury. Its request field is the first 16 bytes of SHA-256 over `"luster-machine/quote" || pool || request_id || version_u64le || currency_mint || decimals_u8 || price_u64le`. The on-chain handler recomputes that commitment. Paying in the pool currency requires exactly the published base-unit price.
2. For native SOL use the native mint sentinel and omit all token accounts. For SPL use the configured token program, mint, buyer-owned source and the receipt's canonical associated token account (ATA). Anyone can fund ATA creation. The program accepts SPL Token and extension-free Token-2022 mints at a signed rate. Unsupported mint extensions can change the amount or block delivery. Place the Ed25519 instruction immediately before `request_ticket`. It atomically escrows the ticket payment and requests ORAO randomness. The buyer pays the ORAO fee and receipt rent separately.
3. One paid draw may be pending per machine. Its receipt snapshots the bitmap, weights and odds version. `machineOracle(receipt, version)` derives the seed and ORAO account. When ORAO fulfills, use `readOracleOutput` and `replayMachineDraw` to select the tier and slot. Anyone can submit `fulfill_ticket`. It transfers the Core asset and retains the result, including asset address, value and buyback amount, on the receipt.
4. If ORAO is still pending at the deadline, anyone may run `refund_ticket`. A fulfilled and selectable result must settle even after the deadline. `claim_payment` releases a terminal ticket's escrow to the recorded proceeds wallet on a win or to the buyer on refund. Refund and claim can share one transaction. Anyone can fund/submit a claim. Use the recipient's canonical ATA for SPL. Unsolicited token dust in the receipt ATA goes to the same recipient, and its rent goes to the buyer. The receipt itself remains as proof. Oracle fees, transaction fees and permanent receipt rent are outside the ticket refund.
5. The quote signer signs the 32-byte digest returned by `encodeBuybackOffer(receipt, ticket, currencyMint, expiresSlot)`. It commits to the domain `luster-machine/buyback`, program, pool, receipt, buyer, asset, currency mint, recorded payout and offer expiry (both integers are little-endian u64). Include its Ed25519 instruction immediately before `buyback(position, expires_slot)`. The offer expires at or before the recorded receipt window. Optional buyback returns the won asset to any empty position in its original tier and pays the original buyer from the pool's settlement-mint ATA. The buyer must still own the asset. The amount is floor(declared value × committed bps / 10,000) and the offer lasts 216,000 slots from fulfillment. Zero disables the offer. It also needs an unpaused, idle pool, a free slot, and sufficient treasury liquidity. A failed transfer rolls the whole instruction back. The admin can withdraw treasury liquidity to the configured proceeds wallet. Ticket escrows are separate from buyback liquidity.

## Events and indexing

Decode successful confirmed or finalized transactions with the Anchor `gacha` event IDL. Use the transaction signature and log position for identity, the program invocation stack for provenance, and the slot and commitment for ordering. Reconcile dropped or truncated logs with `Machine`, live `Prize` accounts and persistent `Ticket` receipts. A mapping of previously assigned slots can be rebuilt from registration, removal, fulfillment and buyback events. Core transfer and SPL funding transactions can also happen outside this program.

| Event | Effect |
| --- | --- |
| PoolCreated, PoolUpdated, PriceChanged | Publish policy, authorities and configuration version |
| PrizeRegistered, PrizeRemoved | Open or close a tier position with an explicit asset and value |
| DrawRequested | Commit buyer, receipt, price, version, oracle account, seed and deadline |
| DrawFulfilled | Close the selected slot and record buyer, proof, tier, position, prize and buyback amount, plus the four pre-draw bitmaps in `available_before` |
| BuybackExecuted | Pay the buyer and register the asset in the stated slot |
| DrawRefunded | Unlock inventory and make the ticket payment claimable by the buyer |
| PaymentClaimed | Record the recipient and quoted amount released from the ticket |
| TreasuryWithdrawn | Record admin withdrawal from buyback liquidity |

For ECVRF purchases, the request also emits `EcvrfBound` with the frozen key and snapshot, and delivery emits `EcvrfDelivered` with the verified proof and commitment. Use the SDK ECVRF builders and [proof wire contract](../docs/LUS-97-design.md#proof-wire-format-version-1) for this route. Earlier tickets use their original settlement and timeout instructions.
