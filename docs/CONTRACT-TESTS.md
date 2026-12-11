# Contract test layers

| Run from the repository root | What the command proves |
| --- | --- |
| `just test-unit` | Host Rust tests exercise fee rounding, weighted selection, tier exhaustion and quote-version transitions. Offline Bun tests in `tests/unit/` check the public SDK's signed quote bytes and replay boundaries. |
| `just test-integration` | Builds the SBF programs and runs [four Rust integration cases](../tests/integration/contracts.rs) in LiteSVM 0.18.4 with signature verification enabled. Actual signed instructions create config, fund and refund a SOL offer, and mint a Core asset into pool custody. |
| `just test-e2e` | Builds the programs and submits signed SDK transactions to an ephemeral Agave validator with the Core and ORAO fixtures. Starts the real SQLite-backed HTTP/SSE indexer. The runner must observe each [required outcome](../tests/e2e/outcomes.ts). |
| `just verify` | CI entry point. Runs naming, formatting, lint, types, generated client checks, host tests, Anchor builds, LiteSVM and the full validator suite. |

The integration crate has its own lockfile and Rust 1.98.0 toolchain. Its native VM dependencies stay outside the SBF dependency graph. Each case loads the built programs by ID, seeds the loader's genesis upgrade authority and funds ephemeral signers. The callback signer test initializes an unanswered result fixture to isolate signer validation. Validator tests create all tickets and fulfillments through the actual programs. Core creates the collection and asset used in custody checks. Only the test validator has an ORAO network and local oracle fulfiller.

The validator harness verifies fixture hashes and provides ephemeral wallets, RPC and indexer ports. Set `DEMO_NFT_LOCAL_PORT` for concurrent runs. `anchor run test` invokes `just test-e2e`, which builds and provisions its own local validator, authorities, and HTTP service. No pre-existing RPC, indexer, or signing wallet is required.

The [MagicBlock suite](../tests/e2e/magic.ts) runs on its own validator with a registered upstream oracle. It checks finalized purchases, output, prize delivery, proceeds, refunds in SOL and Token-2022, actual late callbacks and FIFO capacity after refund. The [authority matrix](MAGICBLOCK.md#purchase-and-authority) covers its five added instructions and shared claim.

## Public user flows

| Client and flow | On-chain terminal state | Confirmed projection |
| --- | --- | --- |
| Inventory SDK: reserve free or pay in SOL, then resolve | Distinct FIFO receipts, oracle output, winner serial and Core ownership | ORAO SSE and draw GET, settlement signature, buyer inventory |
| Inventory SDK: pay in SPL or extension-free Token-2022, then resolve | Exact treasury credit, settled paid receipt and buyer-owned asset | Pending payment amount and mint, settled draw by signature |
| Inventory SDK: Token-2022 transfer-fee shortfall | Confirmed failed transaction; unchanged token balances and pool; receipt and randomness absent | A failed reservation creates no application event; the test reads the validator error and accounts |
| Machine quote and replay SDK plus Anchor IDL: redeem prize, pay treasury, sell qualifying prize back | Escrow closure, asset delivery, buyback transfer and payout | Draw claim, buyback receipt, buyer and currency amount |
| Machine IDL: reclaim timed-out SOL or Token-2022 ticket | Terminal refund and restored buyer principal | Refund entity and claim on the matching draw |
| Web SOL builder: list, reprice, delist and buy | Core asset moves through escrow, payout recipients receive the documented splits | Listing status and price, confirmed sale signature and buyer/seller history |
| Web SOL builder: fund and accept an item offer, including a listed item | Buyer owns asset; seller, treasury and both creators receive exact splits after fee and rent accounting. Listed-item acceptance combines delist and accept in one transaction | Offer and buyer activity, sale by signature |
| Web SOL builder: cancel live offer or return expired orders | Bidder regains escrow and rent; expired asset returns to seller | Cancelled or expired order, wallet activity by signature |
| Marketplace IDL: SPL and Token-2022 purchases, collection bids and cancellations | Exact payouts, owner change, vault closure and refund | Sale history, offer status and buyer activity |

Web's [SOL marketplace builder](https://github.com/luster-finance/web/blob/1a5ba5c1e972bcb2fe0da969c218e5c72ed7b089/src/contracts/marketplace.ts) and its fee types are byte-for-byte pinned in `tests/fixtures/web/`. Its IDL and type links resolve to the repository interfaces. The harness verifies the source hashes. SOL tests call its exported methods and read the chain before signing. Token marketplace trades and collection bids use the protocol IDL because this Web builder exposes SOL item trading. Inventory and payments use the checked-in distributed SDK. Weighted machines use its quote, address and replay functions and the Anchor IDL for instruction construction.

The local oracle, ephemeral quote signer and real local transactions exercise settlement. Browser wallet interaction, a production quote service, independent oracle quorum, public-cluster deployments and reorg recovery are unverified here.

## Instruction coverage

The E2E case labels below refer to the [Inventory](../tests/e2e/inventory.ts), [Market](../tests/e2e/marketplace.ts), [Machine](../tests/e2e/machines.ts) and [Token reservations](../tests/e2e/inventory-payments.ts) suites. Machine and Market labels identify the emitted event. LiteSVM case names are `payments_only_authority_initializes_and_admin_rotates_config`, `inventory_seed_requires_admin_and_places_the_core_asset_in_pool_custody` and `market_collection_offer_locks_principal_and_only_the_bidder_can_cancel_before_expiry`. In E2E most rejected transactions use preflight; the non-admin payments rotation and fee-token shortfall are submitted and confirmed as failed transactions.

### Payments

| IDL instruction | Role | Case and observable result | Remaining gap |
| --- | --- | --- | --- |
| `initialize_paid` | Upgrade authority | LiteSVM payments + Inventory: buyer rejected with no config PDA; authority creates initial config. | Authority transfer. |
| `update_paid_config` | Config admin | LiteSVM payments + Inventory: buyer's confirmed rotation fails; original config persists. Admin rotates signer and treasury for subsequent payments. | Prior signer after rotation. |

### Inventory draw

| IDL instruction | Role | Case and observable result | Remaining gap |
| --- | --- | --- | --- |
| `initialize` | Upgrade authority | LiteSVM inventory initialization + Inventory: buyer rejected with no pool or Core collection; authority creates both. | Authority transfer. |
| `seed` | Pool admin | LiteSVM inventory + Inventory: non-admin leaves first asset absent and pool unchanged; admin seeds serials 1–100 and unlocks the full mask. | Out-of-order serial. |
| `request` | Buyer; quote signer for paid draws | Inventory and Token reservations: concurrent reservations, signed SOL, SPL and extension-free Token-2022, expiry, duplicate, exhausted inventory. Submitted Token-2022 fee shortfall preserves balances, receipt, oracle and pool. | Token mints with other extensions. |
| `settle` | Any payer; recorded winner | Inventory: reverse oracle arrival, FIFO settlement, Core ownership, replay and retry. E2E checks the confirmed signature, asset and buyer. | Alternate settlement payer. |
| `create_machine` | Upgrade authority and payer | Machine / poolCreated: regular wallet rejected, two independent machines created paused. | Distinct funding payer. |
| `update_machine` | Machine admin | Machine / poolUpdated: invalid weights rejected; pause does not prevent settlement. | Admin and quote-key rotation. |
| `set_ticket_price` | Machine admin | Machine / priceChanged: rejects non-admin, zero price and pending draw; repricing invalidates an outstanding quote. | Maximum price. |
| `register_prize` | Machine admin and payer | Machine / prizeRegistered: rejects unsafe update authority, admits slot 127 and transfers Core ownership. | Collection-backed registration. |
| `remove_prize` | Machine admin and payer | Machine / prizeRemoved: rejects mismatched asset and pending draw; releases asset to admin. | Separate rent payer. |
| `request_ticket` | Buyer and quote signer | Machine / drawRequested: rejects stale or missing signatures and concurrent reservation; escrow receives exact price. | Multiple buyers competing in one slot. |
| `fulfill_ticket` | Any payer; recorded buyer | Machine / drawFulfilled: waits for ORAO, checks selected prize, buyer ownership and independent SDK replay. | Multiple nonempty tiers in a validator draw; native unit vectors cover this selection. |
| `refund_ticket` | Anyone after deadline, subject to oracle state | Machine / drawRefunded: unresolved SOL and Token-2022 tickets become refundable; fulfilled ticket and repeat refund rejected. | Exact deadline-slot equality. |
| `claim_payment` | Anyone; recipient fixed by ticket | Machine / paymentClaimed: rejects wrong destination; proceeds reach treasury, refunds restore buyer principal. | Duplicate claim submitted on-chain. |
| `buyback` | Winning buyer and quote signer | Machine / buybackExecuted: rejects missing signature and unfunded payout, then returns asset to pool and credits buyer. | Successful purchase at last eligible slot. |
| `withdraw_treasury` | Machine admin; configured destination | Machine / treasuryWithdrawn: non-admin and wrong destination leave vault and treasury balances intact; accepted withdrawal moves exactly 100,000 base units. | Entire vault balance. |

### Marketplace

| IDL instruction | Role | Case and observable result | Remaining gap |
| --- | --- | --- | --- |
| `initialize` | Upgrade authority | LiteSVM market initialization + Market / configUpdated: regular wallet rejected; upgrade authority initializes once. | Authority transfer. |
| `configure` | Current market admin | Market / configUpdated: non-admin rotation leaves policy intact; fee cap, pause and currency changes exercised. | Admin handoff. |
| `list` | Core asset owner | Market / listed: rejects non-owner, expired terms and unsupported assets; listing escrow holds the asset. E2E checks the open listing. | Concurrent listings for one asset. |
| `update_listing` | Listing seller | Market / listingUpdated: rejects non-seller and retains terms and custody; repricing rejects the stale purchase price. | Repricing precisely at expiry. |
| `delist` | Seller, or anyone after expiry | Market / delisted: unauthorized early withdrawal preserves escrow; seller and post-expiry caller return asset. | Repeated cancellation. |
| `buy` | Buyer paying the listed price | Market / sold: confirmed SOL, SPL and Token-2022 purchases verify seller, fee and royalty payouts and buyer ownership. E2E checks the filled listing and sale by signature. | Concurrent buyers for one listing. |
| `make_offer` | Bidder funding escrow | LiteSVM market + Market / offerMade: item and collection bids lock the price; invalid target rejected. | Duplicate nonce while offer is open. |
| `cancel_offer` | Bidder, or anyone after expiry | LiteSVM market + Market / offerCancelled: wrong caller or recipient rejected; cancellation returns escrow including after currency removal. | Concurrent accept and cancel. |
| `accept_offer` | Owner of qualifying asset | Market / offerAccepted + sold: verifies target, minimum proceeds, asset transfer, vault closure and surplus return. | Exact expiry boundary. |

The matrix measures IDL instruction scenarios. Rust branch coverage is unmeasured.
