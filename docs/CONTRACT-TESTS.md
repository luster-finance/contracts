# Contract test layers

| Run from the repository root | What the command proves |
| --- | --- |
| `just test-unit` | Host Rust tests exercise fee rounding, weighted selection, tier exhaustion and quote-version transitions. Offline Bun tests in `tests/unit/` check the public SDK's signed quote bytes and replay boundaries. |
| `just test-integration` | Builds the SBF programs and runs the [Rust tests](../tests/integration/contracts.rs) in LiteSVM 0.18.4 with signature verification. Covers authority, custody, and exact MagicBlock callback and refund boundaries. |
| `just test-e2e` | Builds the current and prior SBF and starts two independent Agave validators with Core, ORAO, and the official MagicBlock program. Runs both [Rust draw tests](../tests/integration/localnet/main.rs) and all seven [TypeScript marketplace outcomes](../tests/e2e/outcomes.ts) against the SQLite-backed indexer. |
| `just verify` | CI entry point. Runs naming, formatting, lint, types, generated client checks, host tests, Anchor builds, LiteSVM and the full validator suite. |

The integration crate uses Rust 1.98.0 and its own lockfile. Its default Cargo test run exercises LiteSVM. The validator runner explicitly selects each localnet test and provisions its services. LiteSVM uses a funded pending ticket and the [SBF callback fixture](../tests/fixtures/vrf-callback/src/lib.rs) to invoke the real draw program with the scoped oracle signer. It runs at deadline minus one, deadline, and deadline plus one. An accepted result can deliver after expiry. An unanswered result can refund at or after the deadline. The localnet tests create the tickets on-chain and let the upstream process deliver the MagicBlock results.

To check that the deadline assertion catches a regression, use a disposable checkout and change `slot >= self.deadline_slot` to `slot > self.deadline_slot` in `MagicResult::record_output`. Run `just test-integration`. The regression fails at slot 100, where the ticket records `Some(100)` and the test expects `None`.

The validator harness verifies fixture hashes and provides ephemeral wallets, RPC and indexer ports. Set `DEMO_NFT_LOCAL_PORT` for concurrent runs. `anchor run test` invokes `just test-e2e`, which builds and provisions its own local validator, authorities, and HTTP service. No pre-existing RPC, indexer, or signing wallet is required.

After `just build`, `bun install --frozen-lockfile --ignore-scripts`, and `bash scripts/vrf-fixtures.sh`, run `bash scripts/test-validator.sh magic` or `bash scripts/test-validator.sh orao`. Each invocation starts its own ledger and indexer. The runner fails on validator startup errors, transaction or indexer mismatches, or a missing Rust completion marker. Successful transaction observations are JSON lines with a case, finalized signature, slot, fee, and the relevant account or principal values. GitHub Actions retains the output as the `contracts-verification-<run-attempt>` artifact. See the [recorded local run](CONTRACT-TEST-EVIDENCE.md) and the [MagicBlock authority matrix](MAGICBLOCK.md#purchase-and-authority).

## TypeScript migration

| Previous suite | Rust check | Currency and observed outcome |
| --- | --- | --- |
| `magic.ts` | [MagicBlock localnet](../tests/integration/localnet/magic.rs), [LiteSVM](../tests/integration/contracts.rs) | Fixed SOL and weighted SPL purchases, official callbacks, verified NFT delivery, and exact proceeds. SPL buyback credits the buyer. |
| `magic.ts` | [MagicBlock localnet](../tests/integration/localnet/magic.rs) | Fixed SOL, fixed Token-2022, and weighted Token-2022 timeouts release reservations and return principal. Late callbacks preserve refunded and unanswered tickets. The next fixed SOL draw completes after the head is refunded. |
| `inventory.ts`, `orao.ts`, `draw-views.ts` | [ORAO FIFO localnet](../tests/integration/localnet/orao.rs) | Concurrent free and paid SOL reservations, competing duplicate, reverse fulfillment, FIFO transfer, reservation limit, SSE, draw views, and buyer inventory and pulls. |
| `inventory-payments.ts` | [ORAO token reservations](../tests/integration/localnet/orao.rs) | SPL and Token-2022 principal reach the treasury and produce buyer-owned NFTs. Invalid quote fields and Token-2022 shortfall leave balances, inventory, receipt and oracle accounts unchanged. |
| `machines.ts` | [ORAO machine localnet](../tests/integration/localnet/orao_machine.rs), [shared claims and buybacks](../tests/integration/localnet/settlement.rs) | Weighted SPL delivery, proceeds, buyback and withdrawal. SOL and Token-2022 refunds restore principal. Successful machine transactions retain the one-event and 200,000-CU checks. Management, stale quote, in-flight lock, wrong recipient and failed buyback checks compare the actual errors and accounts. |
| `upgrade.ts` | [ORAO upgrade](../tests/integration/localnet/orao.rs), [MagicBlock admission](../tests/integration/localnet/magic.rs) | The previous SBF creates pending ORAO receipts. The current SBF preserves those accounts and settles them. A prior fixed ORAO reservation blocks MagicBlock admission until the NFT is delivered. |
| `run.ts` | [Validator runner](../scripts/test-validator.sh), [marketplace runner](../tests/e2e/run.ts) | Rust owns the draw transactions. TypeScript retains the standalone SOL, SPL and Token-2022 marketplace scenarios and [the SDK unit tests](../tests/unit/). |

## SDK builders on localnet

The [SDK contract check](../tests/e2e/draw-sdk.ts) reads the live accounts and returns the instructions produced by the public client. Rust checks the program IDs, account order, flags and instruction bytes against its own instructions. Rust then signs and submits the matching instructions and checks the on-chain and indexer outcomes above. The validator output includes an `SDK PASS` line for each check.

The signed upgrade checks the program data address and authority before and after replacement. For ORAO settlement the SDK check also reads the live receipt with the previous IDL and compares the old SDK entry point's settlement instruction with Gacha's. The MagicBlock suite admits purchases under the merged PR #20 binary and carries their tickets and callback results through the LUS-97 upgrade.

| SDK path in the previous TypeScript tests | Live check |
| --- | --- |
| `encodeMagicQuote`, `requestMagicInstructions` | Fixed and weighted SOL, SPL and Token-2022 reservations. An ORAO head makes the SDK reject before submission. The validator separately rejects an instruction built before that head appeared. An SDK-built purchase succeeds after the head settles. |
| `nextSettlement` | Unanswered or blocked fixed draws produce no instruction. The fixed ORAO and MagicBlock winners produce the expected receipt, serial, asset and settlement instruction, which Rust submits. |
| `fulfillMagicInstruction`, `refundMagicInstruction`, `claimTicketInstruction` | Weighted prize delivery, fixed and weighted refunds, and SOL, SPL and Token-2022 claims use SDK-built instructions. |
| `initializeInventory`, `initializePaidInstruction`, `updatePaidConfigInstruction`, `seedInstruction` | Initialization, quote signer and treasury rotation, and the first inventory seed compare the SDK instruction with the Rust instruction. |
| `encodeInventoryQuote`, `requestInstructions` | Free and SOL, SPL and Token-2022 paid ORAO reservations use the SDK builder. The signed quote layout also has [offline coverage](../tests/unit/payments.test.ts). |
| `encodeMachineQuote`, `encodeBuybackOffer`, `selectSerial`, `replayMachineDraw` | Quotes and offers match the independently built Ed25519 instruction. The live settlement builders check the selected asset and [offline replay tests](../tests/unit/draw.test.ts) cover weighted and fixed selection. |
| `encodeEcvrfQuote`, `requestEcvrfInstructions`, `settleEcvrfInstruction`, `refundEcvrfInstruction`, `verifyEcvrfFinalizedDelivery` | Independent Rust purchase and delivery bytes, finalized admission and proof replay, custody, concurrency, timeout and principal claims. Run the [ECVRF validator suite](../tests/integration/localnet/ecvrf.rs) with `bash scripts/test-validator.sh ecvrf` after the shared build and fixture setup. The fee meter uses finalized transactions from that validator before teardown. |
| `readEcvrfDraw`, `readFixedEcvrfAdmission`, `classifyEcvrfPurchaseError` | `bun test tests/unit/ecvrf-read.test.ts` replays JSON-RPC replies, counts history reads and covers mixed, failed, unreadable and mismatched transactions. The ECVRF validator suite matches each fixed-pool pending, settled, refunded and claimed draw, and each admission state it reaches, with the indexer. It classifies a finalized `WaitForHead` and a confirmed `WrongRequest` rejection. |

## Public user flows

| Client and flow | On-chain terminal state | Confirmed projection |
| --- | --- | --- |
| Reserve free or pay in SOL, then resolve | Distinct FIFO receipts, oracle output, winner serial and Core ownership | ORAO SSE and draw GET, settlement signature, buyer inventory |
| Pay in SPL or extension-free Token-2022, then resolve | Exact treasury credit or escrow payout, settled paid receipt and buyer-owned asset | Pending payment amount and mint, settled draw by signature |
| Token-2022 transfer-fee shortfall | Failed finalized transaction. Token balances and pool stay unchanged. Receipt and randomness are absent. | Validator error and accounts |
| Redeem a weighted prize, pay treasury and sell the qualifying prize back | Escrow closure, asset delivery, buyback transfer and payout | Draw claim, buyback receipt, buyer and currency amount |
| Reclaim a timed-out SOL or Token-2022 ticket | Terminal refund and restored buyer principal | Refund and claim on the matching draw |
| Web SOL builder: list, reprice, delist and buy | Core asset moves through escrow, payout recipients receive the documented splits | Listing status and price, confirmed sale signature and buyer/seller history |
| Web SOL builder: fund and accept an item offer, including a listed item | Buyer owns asset; seller, treasury and both creators receive exact splits after fee and rent accounting. Listed-item acceptance combines delist and accept in one transaction | Offer and buyer activity, sale by signature |
| Web SOL builder: cancel live offer or return expired orders | Bidder regains escrow and rent; expired asset returns to seller | Cancelled or expired order, wallet activity by signature |
| Marketplace IDL: SPL and Token-2022 purchases, collection bids and cancellations | Exact payouts, owner change, vault closure and refund | Sale history, offer status and buyer activity |

Web's SOL marketplace builder and its fee types are byte-for-byte pinned in `tests/fixtures/web/`. Its IDL and type links resolve to the repository interfaces. SOL marketplace tests call the builder's exported methods. Token marketplace trades and collection bids use the protocol IDL. The Rust draw tests use Anchor instruction accounts and the signed quote format, then compare state from the validator and indexer. [Pinned Web builder](https://github.com/luster-finance/web/blob/1a5ba5c1e972bcb2fe0da969c218e5c72ed7b089/src/contracts/marketplace.ts)

The local oracle, ephemeral quote signer and real local transactions exercise settlement. Browser wallet interaction, a production quote service, independent oracle quorum, public-cluster deployments and reorg recovery are unverified here.

## Instruction coverage

The ORAO, MagicBlock, and marketplace cases are linked in the migration table. Rust submits rejected draw transactions to the validator and compares the instruction error and affected accounts.

### Payments

| IDL instruction | Role | Case and observable result | Remaining gap |
| --- | --- | --- | --- |
| `initialize_paid` | Upgrade authority | LiteSVM payments + Gacha: buyer rejected with no config PDA; authority creates initial config. | Authority transfer. |
| `update_paid_config` | Config admin | LiteSVM payments + Gacha: buyer's confirmed rotation fails; original config persists. Admin rotates signer and treasury for subsequent payments. | Prior signer after rotation. |

### Gacha

| IDL instruction | Role | Case and observable result | Remaining gap |
| --- | --- | --- | --- |
| `initialize` | Upgrade authority | LiteSVM inventory initialization + Gacha: buyer rejected with no pool or Core collection; authority creates both. | Authority transfer. |
| `seed` | Pool admin | LiteSVM inventory + Gacha: non-admin leaves first asset absent and pool unchanged; admin seeds serials 1–100 and unlocks the full mask. | Out-of-order serial. |
| `close_fixed_oracle_requests` | Fixed pool admin | LiteSVM rejects a non-admin and leaves the pool unchanged. After closure with an unresolved head, fixed ORAO with and without a quote and fixed MagicBlock return `Paused`, and an earlier MagicBlock ticket still settles or refunds. The MagicBlock validator suite repeats the three rejections with valid purchases on a drained queue, resolves pending MagicBlock and paid ORAO tickets, and admits weighted MagicBlock and fixed ECVRF purchases. | Closure in the same slot as an earlier request. |
| `request` | Buyer; quote signer for paid draws | Fixed and token reservations: concurrent reservations, signed SOL, SPL and extension-free Token-2022, expiry, duplicate, exhausted inventory. Submitted Token-2022 fee shortfall preserves balances, receipt, oracle and pool. | Token mints with other extensions. |
| `settle` | Any payer; recorded winner | Fixed inventory: reverse oracle arrival, FIFO settlement, Core ownership, replay and retry. E2E checks the confirmed signature, asset and buyer. | Alternate settlement payer. |
| `create_machine` | Upgrade authority and payer | Machine / poolCreated: regular wallet rejected, two independent machines created paused. | Distinct funding payer. |
| `update_machine` | Machine admin | Machine / poolUpdated: invalid weights rejected; pause does not prevent settlement. | Admin and quote-key rotation. |
| `set_ticket_price` | Machine admin | Machine / priceChanged: rejects non-admin, zero price and pending draw; repricing invalidates an outstanding quote. | Maximum price. |
| `register_prize` | Machine admin and payer | Machine / prizeRegistered: rejects unsafe update authority, admits slot 127 and transfers Core ownership. | Collection-backed registration. |
| `remove_prize` | Machine admin and payer | Machine / prizeRemoved: rejects mismatched asset and pending draw; releases asset to admin. | Separate rent payer. |
| `request_ticket` | Buyer and quote signer | Machine / drawRequested: rejects stale or missing signatures and concurrent reservation; escrow receives exact price. | Multiple buyers competing in one slot. |
| `fulfill_ticket` | Any payer for the recorded buyer | ORAO weighted delivery waits for ORAO and checks the selected prize, buyer ownership and independent replay. | Multiple nonempty ORAO tiers. MagicBlock exercises multiple live tiers. |
| `refund_ticket` | Anyone after deadline, subject to oracle state | Unresolved SOL and Token-2022 tickets become refundable. The program rejects refunds for fulfilled tickets and repeat refunds. Signed LiteSVM tests cover the MagicBlock deadline slot. | Exact deadline-slot equality for ORAO. |
| `claim_payment` | Anyone can claim for the ticket recipient | Rejects a wrong recipient or any duplicate claim. Proceeds reach treasury and refunds restore buyer principal. | Escrow with unsolicited token deposits. |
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
