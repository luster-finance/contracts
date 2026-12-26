# Contract test layers

| Run from the repository root | What the command proves |
| --- | --- |
| `just test-unit` | Host Rust tests exercise fee rounding, weighted selection, tier exhaustion and quote-version transitions. Offline Bun tests in `tests/unit/` check the public SDK's signed quote bytes and replay boundaries. |
| `just test-integration` | Builds the SBF programs and runs the [Rust tests](../tests/integration/contracts.rs) in LiteSVM 0.18.4 with signature verification. Covers authority, custody, ECVRF admission guards, the admission slot hash, and settlement and refund at the slots around the deadline. |
| `just test-e2e` | Builds the SBF programs and starts one Agave validator with Metaplex Core. Runs all seven [TypeScript marketplace outcomes](../tests/e2e/outcomes.ts) and the [Rust draw test](../tests/integration/localnet/main.rs) against the SQLite-backed indexer. |
| `just test-gacha-recovery` | Builds the recovery ELF and starts a validator with it. The [recovery test](../tests/integration/localnet/ecvrf.rs) expects `InstructionFallbackNotFound` for a close, `InvalidRequestId` for an ID without the quote's expiry and `QuoteTtlTooLong` over 3,600 seconds. A weighted SPL purchase settles and is claimed. |
| `just verify` | Runs `verify-host` and `verify-programs`, which CI runs as two jobs at the same time. Together they cover naming, formatting, lint, types, generated client checks, indexer and script tests, host tests, Anchor builds, LiteSVM and the validator suites of the normal and recovery builds. |

The integration crate uses Rust 1.98.0 and its own lockfile. Its default Cargo test run exercises LiteSVM. The validator runner explicitly selects the localnet test and provisions its services.

The [Gacha formal verification skill](../.agents/skills/gacha-formal-verification/SKILL.md) lists the Kani checks for selection, inventory, ticket arithmetic, and the settlement, refund, claim and close of a purchase, with their bounds and how to rerun them in GitHub Actions.

The deadline test loads the recorded [fixed purchase and proof](../tests/fixtures/ecvrf-contract.json) into LiteSVM with a real Core asset. It submits settlement and refund at the deadline minus one, the deadline, and the deadline plus one. Before the deadline the proof delivers the asset and refund returns `InvalidState` (7017). A refund of that settled purchase at the deadline still returns `InvalidState`. From the deadline on, settlement returns `InvalidState` and refund succeeds. To check that the test catches a regression, use a disposable checkout and change `slot < t.deadline_slot` to `slot <= t.deadline_slot` in `ecvrf::settle`. The case at the deadline slot then fails.

The slot hash tests write chosen SlotHashes rows into LiteSVM and settle a weighted purchase with a proof made for each input.

| Case | Expected result |
| --- | --- |
| The admission slot is missing, newer than every row, or older than 512 full rows | `EntropyUnavailable` (7020). Accounts are unchanged. |
| Slots around the admission slot were skipped | The proof for the admission slot's own row settles. |
| The same slot has another hash | The first proof returns `WrongProof`. The proof for the new hash settles with another commitment. |
| A 256-slot deadline, at its last slot | The row is still present and the proof settles. |
| A 257-slot deadline | `create_machine` and `update_machine` return `InvalidPolicy`. So does `request_ecvrf` on a machine whose stored policy is over the limit. |

LiteSVM has no Ed25519 precompile in this setup, so these tests write the admitted ticket as account state. The localnet suite covers the signed admission. It simulates one signed purchase and then lands it in a later slot, and checks that the two admissions have different seeds. It also sends a purchase and its settlement in one transaction, which returns `EntropyUnavailable`.

To check that the tests catch a regression, make one of these changes to the program in a disposable checkout, run `just test-integration`, and expect the named test to fail.

| Change | Failing test |
| --- | --- |
| Leave `slot_hash` out of the digest in `ecvrf::vrf_input` | `another_hash_for_the_same_slot_is_another_draw` |
| Change `MAX_TIMEOUT_SLOTS` to 257 | `a_deadline_over_256_slots_is_refused_at_setup_and_admission` |

For a change to the IDL alone, add an account to `settle_ecvrf` in `client/idl/gacha.json` and run `bun test tests/unit/gacha-abi.test.ts`. Its ABI check then fails. `just test-integration` does not run this test.

The validator runs with 24 ticks per slot instead of 64, because these suites mostly wait 32 slots for finality. Limits that count slots stay the same, and quote expiry still uses the chain's clock. A blockhash is valid for 150 slots, which is less than the 30 seconds for which web3.js reuses one, so the marketplace suite turns that cache off. The upgrade rehearsal keeps 64 ticks.

The validator harness verifies fixture hashes and provides ephemeral wallets, RPC and indexer ports. Set `DEMO_NFT_LOCAL_PORT` for concurrent runs. `anchor run test` invokes `just test-e2e`, which builds and provisions its own local validator, authorities, and HTTP service. No pre-existing RPC, indexer, or signing wallet is required.

After `just build` and `bun install --frozen-lockfile --ignore-scripts`, run `bash scripts/test-validator.sh`. Each invocation starts its own ledger and indexer. The runner fails on validator startup errors, transaction or indexer mismatches, or a missing Rust completion marker. Successful transaction observations are JSON lines with a case, finalized signature, slot, fee, and the relevant account or principal values. GitHub Actions retains the output as the `contracts-verification-programs-<run-attempt>` artifact.

The [record of the ORAO and MagicBlock suites](CONTRACT-TEST-EVIDENCE.md) describes routes that this version no longer has.

## Local push checks

Run `bun scripts/check-push.ts` to repeat the pre-push checks for the current branch. Add `--list` to print the commands without running them. To inspect a specific comparison, run `bun scripts/check-push.ts --list <base> <tip>`.

Git gives the hook the previous remote tip and the pushed tip for each updated ref. The hook compares their trees, including on force pushes, and combines the checks. For a new ref it compares against the common ancestor of `origin/main`. The manual command uses the configured push tracking ref when available and uses the same new-ref comparison otherwise. If the comparison or a file's scope is unknown, the hook reports it and selects every local push check. Checks run against a checkout matching the pushed tree. Push refs with different trees requiring checks separately.

Before scoped checks, pre-push ran `just verify` for every row. Pre-commit runs `bun run check`, and CI runs both halves of `just verify`.

| Pushed changes | Local checks | Reason |
| --- | --- | --- |
| `docs/TECHNOLOGY.md` | Script tests | `set-gacha-program.test.ts` uses the Gacha program ID table as a fixture. |
| Other documentation | None | No program or client files changed. |
| SDK, IDLs or generated clients | Generated client comparison and offline TypeScript suites for the SDK, indexer, scripts and settler | Catch changes in serialized quotes, account layouts and consumers of the IDLs. CI compares the IDLs with the Anchor build. |
| Scripts or settler | Script tests and `settler/*.test.ts` | The two areas import each other. `scripts/emit-clients.ts` also selects the generated client comparison. |
| Indexer | Indexer tests and SDK unit tests | `tests/unit/` imports the indexer. |
| SDK unit tests | SDK unit tests | Check the changed tests. |
| End-to-end tests and `tests/fixtures/web/` | Type checking | Check their calls. CI starts the validator. |
| JSON fixtures in `tests/fixtures/` | Offline TypeScript suites | The suites share these fixtures. |
| Programs, root Cargo manifest or lockfile | `cargo test --workspace --locked` | Keep the Rust tests for payment rounding and selection before pushing program changes. |
| `Anchor.toml` or `programs/gacha/src/lib.rs` | Script tests and `cargo test --workspace --locked` | `set-gacha-program.test.ts` also reads both files. |
| `tests/fixtures/ecvrf-invalid-points.rs` | `cargo test --workspace --locked` | The Gacha program's tests include this file. CI also compiles it in the localnet test. |
| Rust sources, manifests and lockfiles of `tests/fixtures/gacha-cpi` | None | No quick local check reads this separate workspace. CI builds it for the validator tests. |
| Rust integration crate and its lockfile | `cargo fmt --check` in `tests/integration` | Use the Rust version pinned for this crate, as `just quality` does. CI builds the ELF and fixtures needed for LiteSVM. |
| `package.json` or `bun.lock` | `bun install --frozen-lockfile --ignore-scripts`, then type checking, generated client comparison and offline TypeScript suites | Test the dependency versions in the pushed lockfile. |
| Root TypeScript, Node.js or formatter configuration | Type checking, generated client comparison and offline TypeScript suites | The configuration can affect every TypeScript consumer. |
| Hooks, CI configuration or `justfile` | Lefthook config validation and push scope tests | Check hook wiring and scope behavior locally. CI exercises the workflow and its recipes. |

Only CI runs the `settler/*.harness.ts` suite, through `just verify-host`. That suite loads `settler/worker.ts` in workerd, and no `settler/*.test.ts` file does. To run it before you push a Worker change, use `bun run test:settler`.

## Indexer coverage of the IDLs

[`indexer/decode.test.ts`](../indexer/decode.test.ts) iterates over the checked-in IDLs. Every Gacha and Marketplace instruction must reach its own handler, and every Gacha event must decode in full. An instruction sent without its event must fail with the exact error for that instruction, so an unrelated decoding error does not pass. [`indexer/ecvrf-replay.test.ts`](../indexer/ecvrf-replay.test.ts) replays fixed and weighted purchases through delivery, refund, claim and buyback.

## SDK builders on localnet

The [SDK contract check](../tests/e2e/draw-sdk.ts) reads the live accounts and returns the instructions produced by the public client. Rust checks the program IDs, account order, flags and instruction bytes against its own instructions. Rust then signs and submits the matching instructions and checks the on-chain and indexer outcomes. The validator output includes an `SDK PASS` line for each check.

| SDK path | Live check |
| --- | --- |
| `initializeInventory`, `initializePaidInstruction`, `updatePaidConfigInstruction`, `seedInstruction` | Initialization, quote signer and treasury rotation, and the first inventory seed compare the SDK instruction with the Rust instruction. |
| `appendInventoryHash` | After the 100 coins are minted, the root in the pool equals the hash that `inventoryHash` in `scripts/gacha-pool.ts` computes from the same metadata hashes. |
| `encodeEcvrfQuote`, `requestEcvrfInstructions` | Completed purchases match independently built Rust bytes: the fixed pool in SOL only, and weighted machines in SPL and Token-2022 only. No test completes a fixed-pool purchase paid in tokens. |
| `settleEcvrfInstruction`, `verifyEcvrfFinalizedDelivery`, `verifyEcvrfFinalizedAward` | Proof delivery, finalized admission and proof replay, and rejection of changed proofs, outputs, commitments, slot hashes and candidates. |
| `readEcvrfSlotHash` | Two connections to the local validator return the recorded hash. [Offline tests](../tests/unit/ecvrf-slot-hash.test.ts) cover every pair of source results. |
| `refundEcvrfInstruction`, `claimTicketInstruction` | Timeout refunds and SOL, SPL and Token-2022 claims use SDK-built instructions. |
| `encodeBuybackOffer`, `selectSerial`, `replayMachineDraw` | Offers match the independently built Ed25519 instruction. The live settlement builder checks the selected asset and [offline replay tests](../tests/unit/draw.test.ts) cover weighted and fixed selection. |
| `readEcvrfDraw`, `readFixedEcvrfAdmission`, `classifyEcvrfPurchaseError` | `bun test tests/unit/ecvrf-read.test.ts` replays JSON-RPC replies, counts history reads and covers mixed, failed, unreadable and mismatched transactions, closed tickets and lamports sent to a closed address. The ECVRF validator suite matches each fixed-pool pending, settled, refunded and claimed draw, and each admission state it reaches, with the indexer. It classifies a finalized `WaitForHead` and a confirmed `WrongRequest` rejection. |

The fee meter reads finalized transactions from that validator before teardown.

## Public user flows

| Client and flow | On-chain terminal state | Confirmed projection |
| --- | --- | --- |
| Buy a fixed draw in SOL, then settle | Ticket escrow, verified proof, winning serial and Core ownership | Pending and settled draw, settlement signature, pool admission and remaining stock |
| Buy a weighted draw in SPL, then settle | Exact escrow payout, closed prize registry entry and buyer-owned asset | Pending payment amount and mint, settled draw and replayable proof |
| Purchase with a Token-2022 transfer-fee mint | Rejected with `InvalidPayment`. Token balances and pool stay unchanged. Ticket and record are absent. | Validator error and accounts |
| Redeem a weighted prize, pay treasury and sell the qualifying prize back, with the claim before or after the buyback | Escrow closure, asset delivery, buyback transfer and payout | Draw claim, buyback receipt, buyer and currency amount |
| Reclaim a timed-out SOL or Token-2022 ticket | Terminal refund and restored buyer principal | Refund and claim on the matching draw |
| Web SOL builder: list, reprice, delist and buy | Core asset moves through escrow, payout recipients receive the documented splits | Listing status and price, confirmed sale signature and buyer/seller history |
| Web SOL builder: fund and accept an item offer, including a listed item | Buyer owns asset; seller, treasury and both creators receive exact splits after fee and rent accounting. Listed-item acceptance combines delist and accept in one transaction | Offer and buyer activity, sale by signature |
| Web SOL builder: cancel live offer or return expired orders | Bidder regains escrow and rent; expired asset returns to seller | Cancelled or expired order, wallet activity by signature |
| Marketplace IDL: SPL and Token-2022 purchases, collection bids and cancellations | Exact payouts, owner change, vault closure and refund | Sale history, offer status and buyer activity |

Web's SOL marketplace builder and its fee types are byte-for-byte pinned in `tests/fixtures/web/`. Its IDL and type links resolve to the repository interfaces. SOL marketplace tests call the builder's exported methods. Token marketplace trades and collection bids use the protocol IDL. The Rust draw tests use Anchor instruction accounts and the signed quote format, then compare state from the validator and indexer. [Pinned Web builder](https://github.com/luster-finance/web/blob/1a5ba5c1e972bcb2fe0da969c218e5c72ed7b089/src/contracts/marketplace.ts)

A test VRF key, an ephemeral quote signer and real local transactions exercise settlement. Browser wallet interaction, a production quote service, production VRF key custody, public-cluster deployments and reorg recovery are unverified here.

## Instruction coverage

The Gacha cases are in the [ECVRF](../tests/integration/localnet/ecvrf.rs) and [machine](../tests/integration/localnet/machine.rs) localnet suites and in [LiteSVM](../tests/integration/contracts.rs). The marketplace cases are in the [TypeScript suite](../tests/e2e/marketplace.ts). Rust submits rejected draw transactions to the validator and compares the instruction error and affected accounts.

### Payments

| IDL instruction | Role | Case and observable result | Remaining gap |
| --- | --- | --- | --- |
| `initialize_paid` | Upgrade authority | LiteSVM payments + Gacha: buyer rejected with no config PDA; authority creates initial config. | Authority transfer. |
| `update_paid_config` | Config admin | LiteSVM payments + Gacha: buyer's confirmed rotation fails; original config persists. Admin rotates signer and treasury for subsequent payments. | Prior signer after rotation. |

### Gacha

| IDL instruction | Role | Case and observable result | Remaining gap |
| --- | --- | --- | --- |
| `initialize` | Upgrade authority | LiteSVM inventory initialization + Gacha: buyer rejected with no pool or Core collection; authority creates both, and the Core collection is named `Luster Coin Pack`. | Authority transfer. |
| `seed` | Pool admin | LiteSVM inventory + Gacha: non-admin leaves first asset absent and pool unchanged; admin seeds serials 1–100 and unlocks the full mask. | Out-of-order serial. |
| `configure_ecvrf` | Fixed pool or machine admin | ECVRF localnet: rejects a non-admin and a zero, non-canonical or mixed-order key and creates no config. The admin enrolls one key for the fixed pool and one for the machine. | Second enrollment for one pool. |
| `request_ecvrf` | Buyer and quote signer | LiteSVM: an unsealed, sold-out or occupied fixed pool returns 7002, 7003 or 7005. ECVRF and Machine localnet: a wrong signer, program, buyer, request, treasury, mint, amount or expiry, a missing signature, a stale quote, a transfer-fee mint, and a paused, empty or occupied machine leave every balance and account unchanged. Two concurrent fixed purchases admit one. Escrow receives the exact price. LiteSVM: a stored deadline over 256 slots returns `InvalidPolicy`. The request ID of a pending, settled or refunded purchase cannot be used again. ECVRF localnet: a quote is accepted at the second of its expiry and returns `QuoteExpired` one second later. An ID without the quote's expiry returns `InvalidRequestId`, also after the ticket with that ID has closed. An expiry over 3,600 seconds ahead returns `QuoteTtlTooLong`. | Token mints with other extensions. |
| `settle_ecvrf` | Any payer for the recorded buyer | LiteSVM: accepts the proof one slot before the deadline and returns 7017 at the deadline and one slot after. Returns 7020 without the admission slot's hash. A second weighted settlement before the deadline returns 7017 and changes no account. The rent of the prize's registry entry goes to the wallet that paid it, and another wallet returns `InvalidPrize`. ECVRF localnet: settlement in the admission slot returns 7020. Rejects another ticket's proof, another key's proof, malformed proof points, and a substituted asset. Fixed, standalone and collection prizes reach the buyer, and a second fixed settlement returns 7017. A paused machine still delivers. | Two payers settling different pools in one slot. |
| `refund_ecvrf` | Anyone from the deadline slot | LiteSVM: returns 7017 one slot before the deadline and succeeds at the deadline and one slot after. A settled purchase returns 7017 at the deadline. ECVRF localnet: fixed SOL and weighted Token-2022 tickets are refunded once, the pool reopens and the stock is unchanged. | Refund of a collection-backed prize draw. |
| `create_machine` | Upgrade authority and payer | Machine / poolCreated: regular wallet rejected, two independent machines created paused. LiteSVM: a 257-slot deadline returns `InvalidPolicy`. | Distinct funding payer. |
| `update_machine` | Machine admin | Machine / poolUpdated: invalid weights rejected; pause does not prevent settlement. LiteSVM: a 257-slot deadline returns `InvalidPolicy`. | Admin and quote-key rotation. |
| `set_ticket_price` | Machine admin | Machine / priceChanged: rejects non-admin, zero price and pending draw; repricing invalidates an outstanding quote. | Maximum price. |
| `register_prize` | Machine admin and payer | Machine / prizeRegistered: rejects unsafe update authority, admits slot 127 and transfers Core ownership. ECVRF localnet registers a collection-backed prize. | Assets with plugins. |
| `remove_prize` | Machine admin and payer | Machine / prizeRemoved: rejects mismatched asset and pending draw; releases asset to admin. After a buyback, the registry rent returns to the buyer who paid it, and naming the admin as its recipient is rejected. | - |
| `claim_payment` | Anyone can claim for the ticket recipient | ECVRF and Machine localnet: rejects a wrong recipient or any duplicate claim. A second token claim returns `InvalidState` with the price back in escrow. Proceeds reach treasury and refunds restore buyer principal. A first claim after a buyback, on a paused machine, pays the exact price to the treasury. | Escrow with unsolicited token deposits. |
| `close_ecvrf_ticket` | Anyone. The rent goes to the buyer | LiteSVM: a pending or unclaimed ticket returns `InvalidState`. The last grace slot, the last buyback slot and the second of the quote expiry return `CloseNotReady`, and the next slot or second closes. Another recipient returns `InvalidPayment` and another ticket's record `WrongProof`. A second close returns `AccountNotInitialized`. A close followed by a transfer to the ticket and a claim returns `AccountOwnedByWrongProgram` and changes no account. ECVRF localnet: a close followed by the same signed purchase returns `QuoteExpired` and changes no account. Fixed SOL, weighted SPL and weighted Token-2022 tickets return both rents. A buyer with no lamports receives the refund and the rents from one transaction through another program. The SDK restores the proof that it read before the close. Direct closes and refunds carry one more byte after the arguments, which the program ignores. The index and the SDK read them like any other. | Weighted SPL refund and Token-2022 win through the close. |
| `buyback` | Winning buyer and quote signer | Machine / buybackExecuted: rejects a missing signature, changed terms, an expired offer and an unfunded payout, then returns asset to pool and credits buyer. A second buyback of the ticket returns `NoBuyback` and changes no account. | Successful purchase at last eligible slot. |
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
