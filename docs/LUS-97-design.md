# LUS-97 Gacha randomness

Fixed and weighted draws use only the first-party ECVRF route described here. The ORAO and MagicBlock routes were removed after commit [`43de8d9`](https://github.com/luster-finance/contracts/tree/43de8d91f3f8f70b4b4a6d1606e2fbcfa7ffdb25). This version is for a new program ID and has no path for tickets from those routes.

## Baseline before the removal

This section records the state on 2026-12-12, before ECVRF was added and the other routes were removed. The audit script it names is available at `43de8d9`.

Initial inventory used contracts `main` at `7d407c0a5c714ccc518014698500bfd9c7cf0d73`, including the MagicBlock route from #19 and Rust validator tests from #21. LUS-97 implementation uses merged GitHub `main` at `e34ccc3e285f4d73846e8ebdb91c1693af1a4321` (PR #20). The Devnet executable below predates these changes. An upgrade that changes the original fixed selection domains would affect the older deployed pool even though it keeps the same address. Use a separately authorized deployment identity for cutover testing. No existing isolated Gacha deployment has been verified.

The public Devnet RPC `https://api.devnet.solana.com` returned genesis `EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG`. At finalized context slot `531963436` (2026-12-12 01:30 JST), `bun scripts/audit-vrf-devnet.ts` used `getProgramAccounts` without exclusions and decoded the `b8907b9` account layouts and `main` account discriminators. The singleton pool `EUr22n9XtnfKPqJoZCQNj4W1fLQ3TEY5QHpWQ3t9svsr` had 100 seeded, 5 settled, 95 available and 0 pending. No Machine, Prize, Ticket or MagicResult account was returned. Five ORAO receipt PDAs had serials 10, 15, 62, 39 and 16, each with zero principal. Their associated ORAO accounts had the ORAO program owner, `RandomnessV2` discriminator `8befb8d7e356bfe2` and fulfillment tag `1` at finalized slot `531963437`. Zero pending applies to this address and observation slot.

| Devnet program | Address | Finalized deployment slot from `solana program show --url https://api.devnet.solana.com --commitment finalized` |
| --- | --- | ---: |
| Luster fixed inventory | `23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf` | 531159468 |
| Luster Payments | `8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2` | 531136651 |
| MagicBlock VRF | `Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz` | 531589959 |
| ORAO VRF | `VRFzZoJdhFWL8rkvu87LpKM3RbcVezpMEc6X5GVDr7y` | 517655076 |
| Collector Crypt cc-vrf | `ccvrfu3fSpbnPLiUqdWAt85Zn9nq96ekwGTbHqGtdgQ` | 521971399 |
| Luster Marketplace source identity | `3cRDTSe3vLkKkGvfG9Rid8cTsPh5kFT6JzAaYCGgH6m4` | No account returned |

The Luster Inventory ProgramData is `kPhuD7dnhfyWMHMxzdhdo325XcwxcFtvrrXmwxV2MhY`. The observed public upgrade authority for Inventory and Payments is `CWqHuxG7FNE7DjkTSXjn2LehstxXxiNu3megFB1znzBF`. The separate Devnet wallet documented in `.env.example` is `2KTk6hE1Gvp8WEF8bqY74D74Xxdk4N9yAMz2xwLYxjWo`. The RPC evidence confirms executable addresses. Luster queue availability, matching source binaries and an isolated Devnet identity are unverified. The filming pool remains outside the deployment and test scope.

| Gacha draw route on Devnet | Pending at finalized slot 531963436 | Source and query |
| --- | ---: | --- |
| ORAO, fixed or weighted | 0 | Gacha's unfiltered program-account scan found five fixed receipts, all settled, and no weighted tickets. Separate RPC reads checked the five associated ORAO accounts at slot 531963437. |
| MagicBlock, fixed or weighted | 0 | The same scan found no MagicBlock result or ticket accounts tied to this Gacha deployment. The route exists in `main`. Its availability in the observed Gacha executable is unverified. |

The census covers Luster accounts at the listed program address. Provider-wide request counts and queue versions were outside the query.

## Commitment decision

Compare against [Collector Crypt's specification](https://docs.collectorcrypt.com/gacha/vrf) and [cc-vrf at `174b9fb5`](https://github.com/collectorcrypt/cc-vrf/tree/174b9fb5b946feec824f60a178b524c7d36dc6d0), with `@collectorcrypt/ecvrf` 0.1.1 and `@collectorcrypt/vrf-client` 0.2.0 in the source manifests. No mapping from that source revision to the observed Devnet ProgramData was established.

| | cc-vrf as a program dependency | Luster-native proof and commitment |
| --- | --- | --- |
| Accepted on chain | Frozen, unrevoked signing authority and supported commit structure. Light compressed variants add address uniqueness for the authority and memo. Event-only batches emit roots; a transaction log cannot be read by a later instruction. | Verify the ECVRF proof against the frozen key and input, compute beta internally, derive the winner from the accepted snapshot and require the corresponding Core asset. Persist the proof and commitment in the same transaction as transfer. |
| Replay and funds | Would still need Luster ticket uniqueness, snapshot, payout and refund. Reading a compressed commitment requires a Light validity proof and compatible deployment. Observing an event off chain adds an attestation dependency at the transfer boundary. | An existing Ticket PDA remains the purchase identifier and escrow. Anyone may deliver a valid proof with the correct asset. Failed or missing proof leaves the ticket refundable after expiry. |
| Integration and availability | Additional program upgrade authority, Light program and indexer dependencies, and a proof store. Its batch root may amortize commitment fees; that does not include payable Luster settlement or evidence availability work. | No external commit program or sidecar is required for settlement. A finalized program-owned account supplies durable proof bytes. The indexer and CDN can mirror the same bytes. Batch savings are unverified. |

An Ed25519 attestation of a proof hash and supplied beta can authorize another beta for the same ticket. An on-chain deterministic selection function would execute that different winner. Source or service validation would let observers detect this after the transfer. Gacha therefore verifies ECVRF directly and derives beta and the winner inside the transaction.

The local Agave 4.4.2 prototype used [`solana-ecvrf` 0.0.1 at `e87e43f`](https://github.com/blueshift-gg/solana-ecvrf/tree/e87e43f757f41852c321418b9ddbec08202fddfa) and all three official RFC 9381 §B.3 vectors. It succeeded at 10,238, 10,587 and 10,239 CU, with the Compute Budget instruction included, at local simulation slot 27. Mutated proof and claimed beta each returned `InvalidInstructionData`. The same vectors independently verified and reproduced byte-for-byte using `@collectorcrypt/ecvrf` 0.1.1. The generic `vrf-rfc9381` 0.0.7 SBF probe exhausted 1,400,000 CU on the valid vectors. The Devnet curve and SHA-512 runtime features report activation at slots 240192004 and 471744000. This result measures the verifier only. The dependency's exact pinned source is available for review; a third-party audit for this revision is unverified.

Collector Crypt requires a canonical, non-small-order, torsion-free public key and proof point. The SBF verifier's public-key validator checks the curve and small order. Its proof path delegates point decoding to Agave. Gacha adds canonical encoding and prime-order checks at enrollment and settlement using the Solana curve operations. The pinned verifier dependency is covered by reference vectors and local validator runs. External review of the pinned version remains unverified.

## Purchase and delivery

1. A pool admin registers a suite-specific public key and a unique public deployment ID. Use a fresh 32-byte deployment ID for each environment, including deployments that share a program address. The existing quote signer signs the existing Payments message, with its request field bound to the new route, the ticket and the snapshot. A buyer pays into the existing Ticket escrow. The program freezes the key, candidate bitmaps, weights, odds version, inventory root, admission slot and a seed derived from all of them. Changing the key on an enabled pool requires a new pool identity or a reviewed migration.
2. The prover obtains the finalized admission and the bank hash of the admission slot, hashes them into the draw input, derives RFC 9381 proof bytes, self-verifies under the frozen public key and returns the proof to a relayer. The seed is dedicated to ECVRF. Separate keys sign Payments quotes and relay transactions. Anyone can submit the proof. The program reads the same bank hash from the runtime, verifies the proof, derives the winner, checks custody and transfers the exact asset, then stores the hash, commitment and proof atomically. Matching finalized state is the idempotent return for application retries.
3. An expired pending ticket can be marked refundable and claimed in its original purchase currency through the existing escrow claim. Proof that was computed, uploaded, or submitted in a failed transaction leaves the ticket eligible for refund. Sale proceeds move only after successful delivery. An operator can withhold a valid proof, and a timeout reveals no reason for the outage. This design provides publicly verifiable awards and refunds on expiry, with operator-dependent liveness and no proof of impartial order admission.

### Admission slot hash

The draw input includes the bank hash of the block that admitted the purchase. That hash is fixed when the block closes, so it does not exist when the operator signs a quote, when anyone sends or simulates the purchase, or while the purchase executes. An operator with the VRF key cannot compute the result before admission as long as the published program is running, the hash cannot be predicted, and nobody who decides the contents of that block helps. [Remaining trust assumptions](MACHINE-THREAT-MODEL.md#who-can-influence-a-draw)

`settle_ecvrf` reads the hash with the `sol_get_sysvar` syscall from SlotHashes, which each block extends with its parent's slot and hash. The instruction takes no account for it, so a caller cannot supply another value. For a pending ticket before its deadline, settlement fails with `EntropyUnavailable` (7020) if the row is missing, as it is in the admission slot itself. From the deadline on, settlement fails with `InvalidState` (7017) before it reads the hash. Neither changes anything. A pool deadline is at most 256 slots, checked when a machine is created or updated and again at admission, so the row outlives every deadline.

Fixed ECVRF admission requires a configured ECVRF key, a sealed pool, remaining stock and no unresolved FIFO position. It snapshots the whole live set and becomes the head in the same transaction. A simultaneous second ECVRF purchase against the same fixed pool fails before funds move. The indexer adds `ecvrfAdmission` to fixed responses on `/pools` and `/pools/{pool}`. Web can use `ecvrfAdmission.open` and its closed reason to distinguish a temporary queue block from depleted stock. [Web response types and compatibility](../indexer/README.md#fixed-ecvrf-admission)

Weighted pools keep their existing single pending ticket lock. Independent pools can admit simultaneously, and Solana account locks serialize each settlement/refund race. If multiple simultaneous *accepted* purchases from one singleton are required, their immutable full candidate sets can select the same unique asset. Supporting that would require a different inventory allocation model.

Use `configureEcvrfInstruction` for enrollment, `encodeEcvrfQuote` at the quote service and `requestEcvrfInstructions` at purchase. Submit the proof using `settleEcvrfInstruction`. For a weighted prize the builder reads its finalized Core asset to supply the collection account when required. An explicitly supplied collection must match. The builder returns null for a retry with the same finalized proof. Use `refundEcvrfInstruction` at expiry and `claimTicketInstruction` to transfer refundable principal or settled proceeds. [Canonical Gacha SDK](../client/gacha.mts)

### Web purchase lifecycle

The Web purchase ID is the base58 address of `machineTicket(pool, buyer, nonce)`, where `nonce` is the original 16-byte request ID supplied to the SDK. `/draws/{receipt}` uses that address for `data.id` and returns the nonce as hex in `data.requestId`. For ECVRF, `data.ecvrf.admission.ticket` and `data.ecvrf.admission.nonce` repeat those identities. Keep this ID when reconciling a submitted purchase before requesting a fresh quote or nonce.

| Step | SDK → Gacha IDL | Signer and custody | Status visible in `/draws/{receipt}` |
| --- | --- | --- | --- |
| Request | `requestEcvrfInstructions` → `request_ecvrf` | The quote service signs the Payments quote. The buyer signs the purchase transaction, which moves principal to ticket escrow. | `pending` with admission, deadline and null settlement. |
| Settle | `settleEcvrfInstruction` → `settle_ecvrf` | The first-party prover uses finalized admission. The relayer signs as fee payer. Gacha verifies the proof and transfers the Core asset to the recorded buyer. | On-chain `Won` maps to `settled`. The award and its proof are available together. |
| Refund | `refundEcvrfInstruction` → `refund_ecvrf` | The caller signs as transaction fee payer. An expired pending ticket releases its reservation and makes the principal claimable. | `refunded` with null settlement. A new purchase can enter an otherwise available pool. |
| Claim | `claimTicketInstruction` → `claim_payment` | The caller signs as transaction fee payer. The ticket fixes the proceeds wallet for a settled purchase and the buyer for a refund. | The prior outcome stays visible. `claim` records the transfer, and the on-chain ticket sets `claimed`. |

For SPL purchases, include any needed escrow ATA creation before the adjacent quote verification and request instructions in the buyer's transaction. Claim requires the recorded recipient's ATA for the original mint and token program. Use the ECVRF draw's `claim.slot` and the response's `finalized.slot` to confirm principal arrived. Use finalized chain state to reconcile an ambiguous submit or a concurrent completion.

### Fixed deadline

Fixed ECVRF has a 96-slot deadline measured from the acceptance slot. The reference prover starts from finalized admission and waits until a later slot is finalized, because the admission slot's hash appears only in the next block. It reads the ticket, record, config and SlotHashes in one request. Settlement must land strictly before the deadline. Budget finality lag out of the 96 slots: at the first usable finalized admission, calculate `deadlineSlot - currentConfirmedSlot`. Compare that remaining window with proof generation, signing, transaction submission, retries and inclusion. Measure the margin on the isolated cluster before enabling fixed purchases. The [reference relayer](../scripts/ecvrf-relayer.ts) sends each settlement once and does not build another until the first one's blockhash has expired, about 150 blocks later. It cannot retry within 96 slots, so do not run it for real purchases until its resend rules change. [Devnet validation](LUS-97-evidence.md#devnet-handoff)

## Proof wire format, version 2

Version 2 adds the admission slot hash to the draw input and the commitment. The replay rule is `ecvrf-2`, exported by the SDK as `ecvrfReplayRule`. A version 1 result does not verify under it. The snapshot, quote and selection digests are unchanged and keep their version 1 domains.

Hash preimages use literal UTF-8 domains without a terminator and concatenated fixed-width fields. Public keys are the decoded 32 bytes, hashes are 32 bytes, and integers are unsigned little-endian unless specified. `kind` is `0` for fixed and `1` for weighted. Fixed draws represent live serials with bits 0 through 99 in the first mask and use weights `[1, 0, 0, 0]`, odds version `0` and the sealed root. Weighted draws use all four masks and weights and a zero sealed root. Each weighted bit refers to the canonical Prize PDA for the tier and position under the pool. The odds version and pending lock keep the associated registries unchanged through delivery.

| Digest | SHA-256 preimage in field order |
| --- | --- |
| `snapshot` | `luster/gacha/ecvrf/snapshot/1` · kind u8 · sealed root · odds version u64 · 4 masks u128 · 4 weights u32 |
| `quoteBinding` | `luster/gacha/ecvrf/quote/1` · program · deployment ID · pool · ticket · buyer · 16-byte nonce · VRF key · snapshot · proceeds wallet · timeout u64 · configured pool mint · configured price u64 |
| `seed` | `luster/gacha/ecvrf/admission/2` · quoteBinding · SHA-256 of the entire signed Payments message · admission slot u64 |
| `input` | `luster/gacha/ecvrf/input/2` · seed · bank hash of the admission slot |
| `selection` | `luster/gacha/ecvrf/selection/1` · 64-byte RFC beta |
| `commitment` | `luster/gacha/ecvrf/commit/2` · program · deployment ID · pool · ticket · VRF key · input · snapshot · 80-byte RFC proof · 64-byte RFC beta · tier u8 · position u8 · awarded asset |

The quote request field is the first 16 bytes of `quoteBinding`. The Payments message itself also signs the program, buyer, paid currency, principal, ticket as escrow destination and expiry. The ticket PDA uses `["ticket", pool, buyer, nonce]`. The program obtains the admission slot from `Clock` and the deadline is admission slot plus the signed timeout. The ticket stores `seed` at admission. The `input` of the draw exists only after the admission block closes, and the settlement record keeps the hash as `slot_hash`. A relayer cannot substitute a new nonce, key, accepted snapshot, hash or selection index after acceptance. The expected proof is RFC 9381 suite `0x03` (`ECVRF-EDWARDS25519-SHA512-TAI`). The output and commitment must derive from the proof that passed verification. The 32-byte selection seed is passed through the existing unbiased fixed or weighted sampler, including its deterministic rehash on rejection. The fixed result uses tier `0` and the one-based serial as position. The weighted result uses the zero-based tier and position.

For fixed draws the configured mint and configured price are 32 zero bytes and zero. The signed quote provides the paid mint and principal. The weighted registry assigns every occupied coordinate to an asset at admission. A verifier replays finalized registration, removal, award and buyback events through that admission to reconstruct the asset map. A current Prize account at the same address may describe a later occupant. If the historical mapping is unavailable, the immutable on-chain proof and payout still verify the awarded asset. A verifier must report the full historical candidate inventory as unavailable until it can reconstruct the mapping.

The fixed sampler hashes `luster-inventory/select`, the selection seed and a u32 round starting at zero. Read each digest as eight little-endian u32 words. For `n` live serials, use the first word at least `2^32 mod n`, then take its remainder modulo `n` as a zero-based rank among ascending live serials. Only advance the round when all eight words are below the threshold.

For weighted draws, remove empty tiers from the sum of weights. Sample that sum first, then sample the selected tier's live position count. Each sample starts with SHA-256 of `luster-machine/select`, role `tier` or `position`, and the selection seed. Read each digest as four little-endian u64 words. Accept the first word at least `2^64 mod n` and reduce it modulo `n`. If all four words fall below the threshold, hash `luster-machine/magic-retry` with that digest. The label is a fixed part of the format and has no link to an external provider. This replay uses the single verified beta for both samples. A settlement at or after the deadline fails, and the ticket remains eligible for timeout and claim.

The indexer response extends `GET /draws/:id` with `data.provider = "ecvrf"`, `data.replayRule = "ecvrf-2"` and `data.ecvrf`. Byte strings are lowercase hex, Solana addresses are base58, and u64, u128 and amounts are decimal strings. Settlement `slot` is a safe integer JSON number. The envelope keeps the existing indexer format.

| Fields | Finalized evidence |
| --- | --- |
| `data.id`, `pool`, `buyer`, `payment`, `status`, `asset` | Existing ticket and draw fields. A buyback keeps the awarded asset and proof history. |
| `ecvrf.admission` | `program`, `deployment`, `pool`, `ticket`, `buyer`, `nonce`, `publicKey`, `kind`, `root`, `masks`, `weights`, `oddsVersion`, `proceeds`, `timeout`, `poolMint`, `poolPrice`, `acceptedSlot`, `deadlineSlot`, `snapshot`, `quoteBinding`, `quoteDigest`, `quote`, `quoteSigner`, `quoteSignature`, `seed`, `currency`, `amount` and admission transaction `signature`. The SDK compares the quote against finalized instruction bytes, its Ed25519 predecessor and the program-owned accounts. |
| `ecvrf.candidates` | Array of `tier`, `position`, `prize` and `asset` reconstructed from state and historical program transactions at admission. Reconstruct it independently for historical weighted inventory claims. |
| `ecvrf.settlement` | Null until delivered. `proof`, `output`, `tier`, `position`, `prize`, `asset`, `commitment`, `slotHash` (the bank hash of `acceptedSlot`), proof-account `record`, settlement `signature` and `slot`. A refund or unavailable proof leaves the field null. |

The finalized proof account and successful delivery transaction are the on-chain record. An optional CDN mirrors the same response fields under a versioned cache key scoped to cluster genesis, program and ticket. A missing CDN response can fall back to finalized chain and indexer data. Use the response envelope's `finalized.slot` to gate the admission or settlement by its corresponding slot. The synthetic fixtures flatten the two records and omit transaction signatures and proof-account addresses because they describe hypothetical state.

Web can display a verified award once finalized RPC verification succeeds. With the historical candidate map, call `verifyEcvrfFinalizedDelivery` to verify the award and replay the complete map. When history is genuinely missing, call `verifyEcvrfFinalizedAward`. It verifies the admission, proof, selection, commitment, finalized receipt and exact delivery instruction, and returns `{ award, candidateInventory: 'unavailable' }`. In that state, display the verified award and mark the full historical candidate list unavailable. A supplied map that fails replay remains a verification failure. A malformed proof, a changed slot hash, a settlement slot at or before the admission slot, an unfinalized transaction or an inconsistent delivery prevents either verification path from succeeding.

### Check the recorded slot hash

The proof and the winner can be recomputed at any time from the stored `slotHash`. Whether that value is the real bank hash is a separate question, and the answer depends on when it is asked.

| When | What anyone can verify |
| --- | --- |
| Within 512 slots of admission | The proof, the winner and, by comparing RPC responses, the slot hash. An RPC response carries no proof that the value belongs to the chain state, so use sources that are independent of the operator. |
| Later | The proof and the winner from the stored value. That the value is genuine rests on the deployed program having matched the published source at settlement. |
| While an upgrade authority exists | The operator can replace the program. The change is public. |
| Refunded draw | Nothing about its result, because it has no proof. |

`readEcvrfSlotHash(sources, acceptedSlot, recorded?)` reads SlotHashes once from each named RPC source at finalized commitment. It requires at least two sources with different names and endpoints and throws only for wrong arguments. A failed request is a result. Create each `Connection` with `disableRetryOnRateLimit: true`, because web3.js otherwise repeats a rate-limited request. Also pass a `fetch` with a timeout. Neither this function nor web3.js sets one, so a source that never answers would keep the call waiting.

Each source is classified as a value, no row although the slot is in range, expired, pending or unreadable. The order of the sources does not matter.

| Sources | `status` |
| --- | --- |
| Two sources return different values, or one returns a value and another has no row, whatever the rest return | `conflict` |
| All return the same value, equal to `recorded` when it is given | `found`, with `slotHash` |
| All return the same value, different from `recorded` | `mismatch` |
| None has a row for a slot in range | `mismatch` |
| All have dropped the row | `expired` |
| None has the row yet | `pending` |
| Any other combination | `unreadable` |

Every result includes `sources`, with each source's name, status, `contextSlot` and value. An unreadable source reports `rateLimit`, `transport` or `format`. `found`, `expired` and `mismatch` are final and can be stored with the ticket. `conflict` can come from one faulty source, so read again while the row is in range. `findEcvrfSlotHash` is the same row lookup without network access, for callers that already hold the account data.

The recorded [fixed](../tests/fixtures/ecvrf-localnet-fixed-proof.json) and [weighted](../tests/fixtures/ecvrf-localnet-proof.json) API payloads each contain an actual finalized localnet admission, candidate set and delivery. Their signatures identify that temporary ledger. Use them for offline client rendering and cryptographic replay. [Synthetic wire fixtures](../tests/fixtures/ecvrf-contract.json) give one fixed and one weighted case with independent selection and ten mutation values per case. On 2026-12-23 the [isolated verifier](LUS-97-evidence.md#reproduce-the-ecvrf-sbf-check) accepted both version 2 proofs and rejected a changed proof, key, input and beta.
