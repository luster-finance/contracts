# LUS-97 test and review evidence

> **Historical record.** Except for the next section, these results were measured on or before 2026-12-20, when the program still had the ORAO and MagicBlock routes. Those routes were removed after commit [`43de8d9`](https://github.com/luster-finance/contracts/tree/43de8d91f3f8f70b4b4a6d1606e2fbcfa7ffdb25). Links to removed files point to that commit. For the current tests, see [Contract test layers](CONTRACT-TESTS.md).

## Admission slot hash, 2026-12-23

These results are for version 2 of the draw input, which adds the bank hash of the admission slot. "Before" is commit `989b4ba`, which has the same single ECVRF route without the hash. Both were built with Agave 4.4.2 and platform tools v1.57.

| | Before | With the slot hash |
| --- | ---: | ---: |
| `gacha.so`, bytes | 553,224 | 555,576 |
| Proof record, bytes | 473 | 505 |
| Fixed settlement on localnet, CU | 56,012 and 65,012 | 63,268 |
| Weighted settlement on localnet, CU | 57,948 to 65,032 (6 settlements) | 63,506, 63,673 and 68,545 |
| Weighted settlement in LiteSVM, CU | Not measured | 58,476 to 70,224 (180 settlements) |

Settlement CU varies between runs of the same binary, because addresses, proofs and selections differ. The ranges overlap, so these numbers do not isolate the cost of reading the hash. In LiteSVM the mean was 61,246 CU one slot after admission and 61,531 CU 255 slots after it.

The isolated verifier accepted the three RFC 9381 vectors and both version 2 ticket proofs in 10,234 to 10,595 CU and rejected 20 mutations.

Three deliberate faults were each built, tested and reverted. The rebuilt `gacha.so` then had the original SHA-256, `3e18e7f181257e849642612e193af6df7d7690c136ea8ab0668a3e6688bd6892`.

| Fault | Result |
| --- | --- |
| An extra SlotHashes account on `settle_ecvrf` in the IDL | Two of three ABI tests failed. |
| `slot_hash` left out of the draw input | Six of eleven LiteSVM tests failed, including `another_hash_for_the_same_slot_is_another_draw`. Valid proofs returned `WrongProof`. |
| Deadline limit of 257 | `a_deadline_over_256_slots_is_refused_at_setup_and_admission` failed at its first check, which creates a machine. The host test of the limit also failed. |

The check at admission was not removed on its own. It is covered by the passing test that stores a machine with a 257-slot deadline and expects `request_ecvrf` to return `InvalidPolicy`.

## Baseline and earlier routes

The initial inventory and probe used GitHub `main` at `7d407c0a5c714ccc518014698500bfd9c7cf0d73`. The implemented routes use merged `main` at `e34ccc3e285f4d73846e8ebdb91c1693af1a4321`. [Design and Devnet inventory](LUS-97-design.md)

The localnet ORAO upgrade test starts from Inventory at `e5b0fff735932bdb8ac01334d2bc3cddf745b303`, creates orders, then installs the candidate SBF under the same address. The MagicBlock suite feeds the PR #20 baseline using the validator-side VRF program and a local oracle from `cacbdd8213727fbf1747a52bb394a32f5f881e4d`, then upgrades Gacha while MagicBlock purchases are pending. Their correspondence to the public Devnet executables is unverified. [Validator command](../scripts/test-validator.sh) · [Fixture builds](https://github.com/luster-finance/contracts/blob/43de8d91f3f8f70b4b4a6d1606e2fbcfa7ffdb25/scripts/vrf-fixtures.sh)

Baseline `just check` passed ORAO and MagicBlock localnet. ORAO covered 100 reservations, four fixed deliveries, one weighted delivery and two weighted refunds. MagicBlock covered six purchases and callbacks, three deliveries, three refunds and a buyback. The isolated ECVRF SBF probe passed on Agave 4.4.2.

## Entry-point permissions

| Authority | Entry points | State boundary |
| --- | --- | --- |
| Program upgrade authority | Inventory `initialize`, `create_machine`, Payments `initialize_paid` | Signed authority and matching ProgramData verified together. |
| Fixed inventory admin | `seed` | Signer and `has_one=admin` on the pool PDA. Mints only the next serial under the canonical collection. |
| Fixed inventory admin | `close_fixed_oracle_requests` | Signer and `has_one=admin` on the pool PDA. Appends one byte after the serialized pool and has no reverse instruction. The admin pays the added rent. |
| Weighted machine admin | `update_machine`, `set_ticket_price`, `register_prize`, `remove_prize`, `withdraw_treasury` | Signer and `has_one=admin` on the machine. Pending state limits policy and registry writes. Withdrawal validates the treasury and currency. |
| Payments configuration admin | `update_paid_config` | Signer and `has_one=admin` on the configuration PDA. Can rotate the quote signer and treasury. |
| Fixed pool or weighted machine admin | `configure_ecvrf` | Signer and `has_one=admin` on the typed pool account, one config PDA per pool, nonzero deployment ID and prime-order public key. |
| Buyer and authorized quote signer | `request_ecvrf` | Buyer signs and funds the canonical escrow. The configured quote signer binds the route, ticket, snapshot and terms. Both contexts require a fresh ticket and proof record. |
| Public fee payer | `settle_ecvrf` | Ticket, receipt record, deadline, proof, derived winner, buyer and Core custody must match. Weighted registry rent returns to the original registrant after validation. |
| Public | `refund_ecvrf` | Pending, expired ticket with no accepted proof. Unlocks the pool and makes the existing claim payable to the buyer in the purchase currency. |
| Buyer and authorized quote signer | `request_magic`, `request_ticket`, paid form of `request`, `buyback` | Signed transaction and exact quote, restricted to the matching buyer, purpose, signed terms, payout account and expiry. |
| Buyer | Free form of `request` | Buyer signs and funds the fresh receipt and pinned ORAO request. This route charges zero sale principal. |
| MagicBlock scoped callback | `record_magic` | Macro requires the scoped VRF PDA signer. Result PDA, receipt, seed, deadline and one accepted result constrain the write. |
| Public fee payer | `settle`, `settle_magic`, `fulfill_magic_ticket`, `refund_magic`, `fulfill_ticket`, `refund_ticket`, `claim_payment` | Bound proof/state determines the result and recipient. Refunds require the route-specific state and deadline. Claim uses the stored amount, currency and recipient. |

Code references are the [Gacha dispatch and account constraints](../programs/gacha/src/lib.rs), [ECVRF entry points](../programs/gacha/src/ecvrf.rs), [weighted contexts](../programs/gacha/src/machine_accounts.rs), [MagicBlock contexts](https://github.com/luster-finance/contracts/blob/43de8d91f3f8f70b4b4a6d1606e2fbcfa7ffdb25/programs/gacha/src/magic.rs), [ticket state transitions](../programs/gacha/src/tickets.rs) and [Payments verifier](../programs/payments/src/lib.rs).

## Defensive review

| Check | Program and verification boundary |
| --- | --- |
| Account ownership and discriminator | Anchor typed pool, ticket, proof and prize accounts enforce ownership. The SDK explicitly checks the owners and decodes the matching discriminators at finalized commitment. |
| PDA and initialization | Ticket and proof record seeds bind one buyer nonce per pool. The derived Core asset or canonical Prize PDA, original rent payer and buyer are checked before any custody movement. |
| Signer configuration | Configuration requires the pool admin. Payments checks the quote signer. Settlement accepts proof from any payer and derives the output internally. Localnet sends admin-signed attempts with changed proof and substitute prizes and compares watched accounts before and after. |
| CPI target and arguments | System and Core use fixed program IDs. SPL transfers pin the mint, account addresses and admitted token program. Weighted registry rent closes only in the weighted branch with a matching recipient. |
| Sysvars and introspection | Gacha constrains the instructions sysvar by address. Payments matches the immediately preceding top-level native Ed25519 instruction, self-contained offsets and exact message and signer bytes. Expiry uses the program clock. |
| State and replay | Fixed FIFO and the weighted pending lock freeze custody at admission. Terminal state precedes any retry. The same transaction performs proof, transfer and record, so every failed attempt rolls back the transfer and commitment. |

This manual defensive review follows the Trail of Bits entry-point, Solana scanner and spec-compliance scopes at `c8b882174a4a67ef0ff56ea9eb1f02fd62e764e5`. The baseline permits a fixed ORAO receipt to wait indefinitely. Its optional payment goes immediately to configured treasury. Weighted ORAO and MagicBlock refund escrow through their timeout and claim instructions.

## Local transaction costs

All fees and rent below are lamports. Slots and signatures are from finalized local Agave 4.4.2 transactions with ephemeral wallets. The Compute Budget instructions explicitly select the limit when a price is present. Principal is separate from fees and account funding.

| Case | Slot | Signature fees | Priority fee | Oracle fee | Rent charged | Rent returned | CU |
| --- | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| Fixed ORAO purchase, 15,000 lamports principal | 191 | 10,000 | 0 | 300,000 | 2,352,480 receipt and 6,103,920 randomness | 0 | 50,097 |
| MagicBlock fixed SOL purchase, 120,000 lamports principal | 224 | 10,000 | 0 | 500,000 | 3,542,640 ticket and 2,296,800 result | 0 | 64,043 |
| MagicBlock weighted SPL purchase, 120,000 base units principal | 225 | 10,000 | 0 | 500,000 | 3,542,640 ticket and 2,296,800 result | 0 | 66,104 |
| MagicBlock fixed result delivery callback | 225 | 5,000 | 3,000 | Paid at purchase | 0 | 0 | 36,840 |
| MagicBlock weighted result delivery callback | 226 | 5,000 | 3,000 | Paid at purchase | 0 | 0 | 31,087 |
| MagicBlock fixed award to buyer | 323 | 5,000 | 0 | 0 | 0 | 0 | 34,945 |
| MagicBlock weighted award to buyer | 387 | 5,000 | 0 | 0 | 0 | 1,684,320 registry | 31,078 |
| MagicBlock purchase rejected while an ORAO ticket is head | 156 | 15,000 | 0 | 0 | 0 | 0 | 42,116 |
| MagicBlock timeout marked | 680 | 5,000 | 0 | 0 | 0 | 0 | 15,616 |
| MagicBlock timeout claim, 120,000 lamports principal returned | 746 | 5,000 | 0 | 0 | 0 | 0 | 10,544 |
| Isolated ECVRF proof, 50k CU limit and price 0 µlamports/CU | 818 | 5,000 | 0 | 0 | 0 | 0 | 10,388 |
| Isolated ECVRF proof, 50k CU limit and price 321 µlamports/CU | 850 | 5,000 | 17 | 0 | 0 | 0 | 10,388 |

| Transaction | Signature |
| --- | --- |
| Fixed ORAO purchase | `5DA4ybcqBGwMfGwp4Ju35ezTCMb2WGt6wNbQdQPCi9gWxdAtURdvBVQuoJhqFngBGLBBznkP3s47c7gtD61q3tFb` |
| MagicBlock fixed purchase | `sgD2dSP8yBCu1TiGtuikZnj25NvZMVT2Hb8KgEkCXjLgVnmfKggjTkW9Be5Q1rZiqibnG2PQt7uh4cYgMhCU9ea` |
| MagicBlock weighted purchase | `2dGtFAMrYs9zcuYGtaLqswBmBoGSR4U2UadEECjbSGmf2YKkYWfD231gvNkyXHLii3Luokqi2mEd5nA6VyGfcsN3` |
| MagicBlock fixed callback | `3Bh8t4YRGaKQVwowaEiaXMMVFrDc9aU1vqMx5YRu8m8qgczQrcdWvg2qp5h3zRY3S24bbsZLrcB2JLonHLo5Yq43` |
| MagicBlock weighted callback | `2HWVyng5AuCH2i2S7DWUoiRq1EDEWtqbBrBchT7ePbDFb59NGZBQPBkhbiuoo8k6Fg8KqqnLGA75VMF6wQiimgpL` |
| MagicBlock fixed award | `3JXqft32Zwsh11WPzM57Hwfn37Mo9XkdiXUeNfW6d4LNtDii32YgaC6eXMvXekxAmo8zV3m4byCkmmekKLvjhDt6` |
| MagicBlock weighted award | `45ueGY7wsaT1sPzRkHr3oRSXQNVEN6mVHxS13CJNU6AUrEUSm5BVsRPSUm8nihLSJQXigg2PnoEhpYRT69rievTy` |
| Rejected purchase | `4vk5uHy5w12VuttbgWMQQXtkn4sGuo2S82BPumGaeTcTCwxa8Ew9ZmPvdgNPvtGJnK6S6tP5LFdaCMx8mXCvMRbY` |
| MagicBlock timeout | `1YnEThkvimGFZyWX2mVc2x9SSGDBWWjuBYCecYV9uUSRNFQF8cdNVRdy8akzccWaathigRuzuGMHLKWtSXJ5yJb` |
| MagicBlock timeout claim | `2MoHfjwtNGiF7Hf3wWpSs76fi8YRLTsucYaMVSDyyHVY3qJFEMMZS15uVMCtfTW2PQoUyaeAnNNwNbvGQUnkPpJD` |
| Isolated ECVRF proof, zero priority | `eJKN9BMVPH2D8BGrRvNk4H5GPE8jMUTbuxBum7KpxQACK38rhVFS8zpCnDnLnqRKeziqWUPXSSxwTZTPHSGFTxp` |
| Isolated ECVRF proof, 17 lamports priority | `Xxnx7H41ZDJBKrEijbateDmSiXo8SfWuuy8WWZYQL7W4gUzGSGJfdzYSrMp2YwzXVsbWTaVvC1okfzinX1kkrtn` |

Each successful purchase includes one Ed25519 quote verification and one fee-payer signature. The rejected purchase has two transaction signers and one quote verification. A MagicBlock callback spends 3,000 priority lamports with the oracle fixture's 300,000 CU limit and 10,000 µlamports/CU price. The isolated verifier has one fee-payer signature and no writable accounts, escrow, commitment account or prize transfer.

### Matched Gacha costs

The current comparison uses Agave 4.4.2, the pinned PR #20 MagicBlock fixture and the new Gacha SBF. Each fixed SOL win starts with 99 serials after an ORAO award. Each weighted SPL win starts with two prizes at `(0, 0)` and `(1, 1)`, weights `[80, 15, 4, 1]`, 87 slots to resolve and 2,500 buyback basis points. Both request 120,000 native or token base units. Mints are ephemeral with matched token programs and decimals. Purchases, awards, claims and refunds use zero priority and near-maximum CU limits with a per-transaction nonce to distinguish replays. Only the MagicBlock oracle callback uses its upstream 300,000-CU limit and nonzero priority price.

| Per successful purchase, award and proceeds claim | MagicBlock | ECVRF |
| --- | ---: | ---: |
| Transaction and Ed25519 signature fees | 25,000 | 20,000 |
| Priority fee | 3,000 | 0 |
| Oracle buyer charge | 500,000 | 0 |
| Total fees excluding rent and SPL escrow setup | 528,000 | 20,000 |
| Ticket and proof/result account rent charged and retained | 5,839,440 | 7,725,600 |
| Weighted prize registry rent returned at award | 1,684,320 | 1,684,320 |
| SPL escrow ATA rent returned at claim | 2,039,280 | 2,039,280 |

Each standard SPL case initially funds a separate escrow ATA. Its funding is the rent returned on closure. The corresponding Token-2022 refund escrow returns 2,074,080 lamports. The meter attributes principal separately and reads transaction fees and account deltas from finalized RPC. A negative oracle queue delta at callback is payment to the oracle of the fee already charged at purchase. Prover compute, storage and egress are outside this local transaction meter. ECVRF also has a one-time 72-byte config per enrolled pool, with modeled rent of 1,392,000 lamports at the same rate.

An ECVRF win saves 508,000 lamports of fees under these conditions and retains 1,886,160 additional lamports in the persistent proof account relative to MagicBlock. For the fixed winning path, fees plus retained per-purchase rent total 6,367,440 lamports on MagicBlock and 7,745,600 on ECVRF. The proof account stays available after delivery or refund. The local SBF file grew from 619,656 to 703,832 bytes with the same platform tools. Check ProgramData capacity on any later isolated upgrade target.

| Finalized cases | MagicBlock slots | ECVRF slots |
| --- | --- | --- |
| Fixed SOL purchase, proof/award and proceeds claim | 179, 180/278, 406 | 154, 190, 223 |
| Weighted SPL purchase, proof/award and proceeds claim | 180, 181/342, 470 | 154, 190, 287 |
| Fixed SOL purchase, refund marking and principal return | 537, 634, 700 | 384, 482, 515 |
| Weighted Token-2022 purchase, refund marking and principal return | 540, 635, 796 | 384, 579, 613 |

The fixed award consumed 34,720 CU plus 31,099 CU for MagicBlock's separate callback, and 54,357 CU for ECVRF. The weighted award consumed 31,230 CU plus 33,459 CU for the callback, and 60,996 CU for ECVRF. A fixed ECVRF proof attempt at slot 416 failed and paid 5,000 lamports in fees without creating a commitment or moving principal. A duplicate settlement at slot 190 and subsequent refund and claim retries each cost 5,000 lamports in the test. MagicBlock timeout still carried its 500,000-lamport oracle charge. The late callback at slot 636 cost another 8,000 lamports and left the refund intact. Both routes returned the full 120,000 principal in SOL and Token-2022 respectively. [Finalized signatures, fees, limits, program errors and rent deltas](LUS-97-localnet-costs.jsonl)

At `43de8d9`, run `ANCHOR_PROVIDER_URL=http://127.0.0.1:19899 bun scripts/measure-vrf-costs.ts cases.json` while the source validator is running. Each case specifies a transaction `signature`, label `case`, optional `rentAccounts` entries with `address` and `principalDeltaLamports`, and `oracleFee` as null or a `recipient` with optional `otherDeltaLamports`. The meter reads finalized RPC metadata and subtracts the declared principal or other balance movement before attributing rent and oracle fees. `computeUnitLimit` reports the effective explicit limit, capped at 1,400,000 units by Agave. Compare complete routes using the same preset, principal, mint and CU limit/price. In a model with a 5,000-lamport fee for one batch signer and zero priority, batches of 1, 4 and 8 contribute 5,000, 1,250 and 625 lamports per entry. Add provider costs, per-ticket rent and prize settlement separately. Feasible batch size, throughput and savings are unmeasured. [Agave 4.4.2 compute-budget source](https://github.com/anza-xyz/agave/blob/v4.4.2/compute-budget-instruction/src/compute_budget_instruction_details.rs#L111-L118)

## Reproduce the ECVRF SBF check

Use a checkout of [`1ca5f35`](https://github.com/luster-finance/contracts/tree/1ca5f35728da1359dc3e8b68c92a8a8bcf0b3ffc) for these steps. Build the [isolated probe](https://github.com/luster-finance/contracts/tree/1ca5f35728da1359dc3e8b68c92a8a8bcf0b3ffc/tests/fixtures/ecvrf-probe) with that checkout's SBF platform tools. Start a test validator with distinct dummy program and payer addresses. The probe accepts the key, proof, output and input, and has no write authority.

1. Run `cargo build-sbf --arch v3 --tools-version v1.57 --manifest-path tests/fixtures/ecvrf-probe/Cargo.toml --sbf-out-dir "$scratch" -- --locked` with a temporary scratch directory outside the checkout.
2. Start `solana-test-validator --bind-address 127.0.0.1 --rpc-port 24609 --gossip-port 24612 --faucet-port 24611 --dynamic-port-range 24613-24663 --ledger "$scratch/ledger" --bpf-program "$program" "$scratch/ecvrf_sbf_probe.so" --mint "$payer"` with the public dummy addresses.
3. Run `ANCHOR_PROVIDER_URL=http://127.0.0.1:24609 bun scripts/verify-ecvrf-probe.ts "$payer_keyfile" "$program"` with the temporary payer keyfile. The script compares exact simulation errors for bad proof, output, key and input.

At local slots 10–11 the probe at `1ca5f35` accepted three RFC 9381 vectors and two synthetic ticket proofs in 10,234–10,599 CU and rejected 20 mutations. The independent `@collectorcrypt/ecvrf@0.1.1` implementation reproduced the proof bytes and output. The Gacha suite separately checks the verifier inside settlement and the resulting Core transfer. [RFC 9381 Appendix B.3, examples 16–18](https://www.rfc-editor.org/rfc/rfc9381.html#appendix-B.3)

## Linear acceptance coverage

| LUS-97 condition | Contracts evidence | Remaining release scope |
| --- | --- | --- |
| Freeze admission and deterministic selection | On-chain quote and ticket bind the available positions, rates and key. SDK reconstructs canonical bytes and indexer replays the finalized candidate set. | Historical weighted candidate identities require indexer replay from pool creation or a separately verified checkpoint. |
| Verify proof and reject mutation and duplicates | Both implementations match RFC proofs and outputs. Gacha rejects wrong proof context and prize substitution before movement. SDK checks independent proof, snapshot and payout. Enrollment and settlement each reject a non-canonical point and a point with an order-8 component. | The pinned SBF dependency has no verified external audit in this review. |
| Purchase, award, timeout and principal | The Rust ECVRF suite compares SDK instructions and checks contention, custody, escrow, buyback, timeout and principal. | An operator can withhold proof. The reference prover exercises its boundary on localnet. Production key custody and uptime need a separate release review. |
| Preserve existing tickets | Pending ORAO and MagicBlock award tickets cross the upgrade with their original provider accounts. MagicBlock timeout tests exercise purchases admitted after upgrade. Existing account layouts and instruction discriminators are compared in the SDK ABI tests. | Fixed ORAO has no timeout refund. `close_fixed_oracle_requests` stops new fixed ORAO and MagicBlock requests, and a fixed public cutover still needs a finalized FIFO drain. |
| Compare equivalent costs | The two cost suites use matched starting presets and capture finalized fee, rent and Core outcomes. | Batching is modeled. Devnet fees remain unverified. |
| Web contract and verification | Versioned schema, observed weighted payload, synthetic fixed and weighted cases and mutation fixtures are checked in. Both pool read endpoints expose the same fixed ECVRF admission value. The localnet suite compares it to inventory and queue state before purchase, during ECVRF and ORAO reservations, after delivery and after ECVRF timeout. | Web Proof integration, independent review and isolated Devnet verification are tracked outside this contracts code change. |

## Devnet handoff

At the 2026-12-12 inventory snapshot, the public Gacha address belonged to the existing demo. The inspected marketplace identity had no program account. There is no verified existing isolated target. Before testing, the Tech Lead needs a separately authorized Devnet Gacha identity, its public ProgramData and upgrade authority, a compatible Payments configuration, a public ECVRF key and deployment ID, a finalized history source and disposable prize inventory.

1. For a deployment of `43de8d9` or earlier only, rehearse the fixed cutover. Later versions have no earlier request routes, so start at step 2. Confirm that both earlier fixed request routes return `Paused` after the finalized closure slot and that earlier tickets can still settle or take their supported refund path. Record the final empty-queue slot and check the indexer and Web against it. [Fixed cutover design](https://github.com/luster-finance/contracts/blob/43de8d91f3f8f70b4b4a6d1606e2fbcfa7ffdb25/docs/LUS-97-design.md#fixed-cutover)
2. Repeat the paired success and no-proof refund cases. For each fixed purchase, record the admission slot, deadline slot, first usable finalized admission observation and its current confirmed tip. Record proof and relay timestamps, the landed settlement slot and `deadlineSlot - settlementSlot`. Measure first submission and a safe retry on the isolated target, including RPC catch-up time. Use the observed margin to set the relay cutoff and decide whether the fixed 96 slots accommodate normal operation and retries.
3. Retain public signatures and slots for delivery, expiry, refund and claim. Check full principal in the original currency and replay the finalized result in Web before switching its purchase route and the quote issuer.

The 12/18 JST lead time depends on obtaining that target and completing Web Proof replay against its finalized transactions. The public demo cannot supply that evidence for 12/14 or 12/21. Localnet covers the contract behavior while target allocation, deployment, quote cutover and external verification remain with the Tech Lead.
