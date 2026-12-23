# Paid prize pools

Gacha serves fixed inventory pools and weighted machines. Use the Gacha IDL for instructions and events and the TypeScript helpers in `gacha.mts` for addresses, signed quotes and selection replay. Pool creation starts paused. The upgrade authority creates a pool with an explicit admin, proceeds wallet, quote signer and six-decimal settlement mint. Its admin can rotate these keys, publish prices and weights, pause sales and register or remove prizes. A multisig vault may sign through CPI. Provision the stablecoin, program, VRF key, Core and signing identities for the chosen cluster before opening sales.

Machines draw through the [ECVRF purchase route](../docs/LUS-97-design.md).

## Inventory and display

`Machine` is derived from `["machine", u64le(pool_id)]`. The four tier indices go from common to grail. Each holds 128 reusable positions, indexed 0–127. `Prize` at `["prize", pool, tier_byte, position_byte]` records the Core asset, declared value and rent sponsor. A register transaction transfers the existing asset from the admin to the pool PDA. Removal returns it to the current admin. Settlement transfers it to the recorded buyer. Removal and settlement close the prize slot and return its lamports to its original sponsor.

The pool publishes its settlement mint, decimals, ticket price, buyback basis points, version, four weights, remaining counts, occupancy bitmaps and sums of declared value. Read the pool in a single RPC response. To show individual prizes, fetch occupied slots and retry if the version changed. For live tiers, let W be the sum of their weights. A tier with weight w and n remaining prizes has probability w/W. Each of its prizes has probability w/(W × n). EV in mint base units is the sum of (w/W) × (tier total value/n) over live tiers. An empty tier has zero probability. A sold-out pool has no next-draw EV. Divide by 10⁶ to display settlement currency units. USD display assumes the operator configured the intended USD stablecoin. Declared values are operator appraisals.

## Buy, reveal and collect

1. Create a fresh 16-byte request ID. The ticket PDA uses `["ticket", pool, buyer, request_id]`. The backend prices the ticket from its CoinGecko rate and calls `encodeEcvrfQuote(connection, pool, fields)`, which reads the pool and binds the quote to its version, prizes, weights, price and VRF key. It signs the returned 168 bytes with Ed25519. Paying in the pool currency requires exactly the published base-unit price. A change to the pool makes the quote fail with `WrongRequest`, so request a new one.
2. Build the purchase with `requestEcvrfInstructions`. For native SOL use the native mint sentinel. For SPL supply the token program. The payment moves from the buyer's associated token account (ATA) to the ticket's canonical ATA. That ATA must exist before the purchase runs. `requestEcvrfInstructions` does not create it, and anyone can. The program accepts SPL Token and extension-free Token-2022 mints at a signed rate. Mint extensions can change the amount or block delivery, so they are rejected. Keep the Ed25519 instruction immediately before `request_ecvrf`. The buyer pays the rent of the ticket and the proof record separately.
3. One paid draw may be pending per machine. Its ticket snapshots the bitmap, weights and odds version. The operator derives the proof from the finalized purchase and the bank hash of its admission slot, which is known only after that block closes. Anyone can submit it with `settleEcvrfInstruction`. The program selects the tier and slot from the verified output, transfers the Core asset and stores the asset address, value and buyback amount on the ticket and the proof on its record.
4. Settlement must land after the admission slot and before the deadline slot. The machine's `timeout_slots` sets the deadline, from 10 to 256 slots after admission. From the deadline slot on, anyone may run `refund_ecvrf` on an unsettled ticket. `claim_payment` releases a finished ticket's escrow to the recorded proceeds wallet on a win or to the buyer on refund. Refund and claim can share one transaction. Anyone can fund and submit a claim. For SPL, the recipient's canonical ATA for the payment mint must exist before the claim. `claimTicketInstruction` does not create it. Unsolicited token dust in the ticket ATA goes to the same recipient, and its rent goes to the buyer. The ticket and its record remain as proof. Transaction fees and their permanent rent are outside the refund.
5. The quote signer signs the 32-byte digest returned by `encodeBuybackOffer(receipt, ticket, currencyMint, expiresSlot)`. It commits to the domain `luster-machine/buyback`, program, pool, receipt, buyer, asset, currency mint, recorded payout and offer expiry (both integers are little-endian u64). Include its Ed25519 instruction immediately before `buyback(position, expires_slot)`. The offer expires at or before the recorded receipt window. Optional buyback returns the won asset to any empty position in its original tier and pays the original buyer from the pool's settlement-mint ATA. The buyer must still own the asset. The amount is floor(declared value × committed bps / 10,000) and the offer lasts 216,000 slots from settlement. Zero disables the offer. It also needs an unpaused, idle pool, a free slot, and sufficient treasury liquidity. A failed transfer rolls the whole instruction back. The admin can withdraw treasury liquidity to the configured proceeds wallet. Ticket escrows are separate from buyback liquidity.

## Events and indexing

Decode successful confirmed or finalized transactions with the Anchor `gacha` event IDL. Use the transaction signature and log position for identity, the program invocation stack for provenance, and the slot and commitment for ordering. Reconcile dropped or truncated logs with `Machine`, live `Prize` accounts and persistent `Ticket` receipts. A mapping of previously assigned slots can be rebuilt from registration, removal, delivery and buyback events. Core transfer and SPL funding transactions can also happen outside this program.

| Event | Effect |
| --- | --- |
| PoolCreated, PoolUpdated, PriceChanged | Publish policy, authorities and configuration version |
| PrizeRegistered, PrizeRemoved | Open or close a tier position with an explicit asset and value |
| DrawRequested | Commit buyer, ticket, price, version, proof record, draw seed and deadline |
| EcvrfBound | Record the frozen key, inventory snapshot and quote binding for the same purchase |
| DrawFulfilled | Close the selected slot and record buyer, tier, position, prize and buyback amount, plus the four pre-draw bitmaps in `available_before` |
| EcvrfDelivered | Record the verified proof, output, prize, commitment and admission slot hash for the same delivery |
| BuybackExecuted | Pay the buyer and register the asset in the stated slot |
| DrawRefunded | Unlock inventory and make the ticket payment claimable by the buyer |
| PaymentClaimed | Record the recipient and quoted amount released from the ticket |
| TreasuryWithdrawn | Record admin withdrawal from buyback liquidity |

Verify a result with the [proof wire contract](../docs/LUS-97-design.md#proof-wire-format-version-2).
