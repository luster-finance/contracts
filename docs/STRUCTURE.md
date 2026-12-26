# Repository map

The root Anchor and Cargo workspaces share one set of program manifests. Start with the program whose ID owns the account being changed. [Program identities, authorities and release steps](TECHNOLOGY.md)

| Path | Responsibility |
| --- | --- |
| `programs/payments/` | Signed quote validation, SOL and SPL transfer, and configuration authority. |
| `programs/gacha/` | Anchor crate `gacha`. Sealed inventory and FIFO settlement, plus weighted machines, registered Core prizes, ticket escrow and buyback. |
| `programs/gacha/src/proofs/`, `.github/gacha-proofs/` | Kani harnesses, compiled only for `cfg(kani)`, and the scripts, mutations and certificate that CI uses to run them. [Coverage](../.agents/skills/gacha-formal-verification/SKILL.md#coverage) |
| `programs/marketplace/` | Anchor Core marketplace. Fixed-price listings, funded item and collection offers, settlement and royalties. |
| `settler/` | Cloudflare Worker that settles fixed-pool purchases. [Operation and settings](SETTLER.md) |
| `client/` | Public interfaces, generated ESM clients, IDLs, Anchor-generated Web types and cluster records. |
| `scripts/` | TypeScript operator commands, client generation, and the local validator lifecycle. |
| `tests/unit/`, `tests/integration/`, `tests/e2e/` | Offline SDK tests with [RFC 9381 vectors](../tests/fixtures/ecvrf-rfc9381-appendix-b3.json), Rust LiteSVM and gacha localnet transactions, live SDK builder checks, and TypeScript marketplace localnet transactions. [Commands and coverage by instruction](CONTRACT-TESTS.md) |

Fixed and weighted draws both use the [ECVRF purchase route](LUS-97-design.md) in [ecvrf.rs](../programs/gacha/src/ecvrf.rs). The [reference prover](../scripts/ecvrf-prover.ts) consumes finalized admissions and waits for the bank hash of the admission slot. The [settlement modules](#fixed-pool-settlement-off-chain) deliver, refund and claim fixed purchases paid in SOL. The indexer projects the versioned purchase and delivery proof.

## Inventory settlement

`settle_ecvrf` in [ecvrf.rs](../programs/gacha/src/ecvrf.rs) reads the admission slot's bank hash from the runtime and verifies the proof for both pool kinds. A fixed draw must be the queue head and deliver the selected asset PDA. A weighted draw must be the machine's pending ticket and deliver the registered prize through [tickets.rs](../programs/gacha/src/tickets.rs), which also owns claims, buyback and withdrawal. Any payer can deliver the prize to the buyer on the ticket.

- [selection.rs](../programs/gacha/src/selection.rs) maps the 32-byte selection seed to a live fixed serial or a weighted tier and occupied position.
- [custody.rs](../programs/gacha/src/custody.rs) transfers Core prizes with the fixed pool or machine PDA signature.
- [settlement.rs](../programs/gacha/src/settlement.rs) records the result after transfer. A fixed draw clears one serial and advances the queue. A weighted draw removes the prize, advances the odds version, clears the pending ticket and records its win and buyback terms.

## Fixed pool settlement off chain

These modules carry a fixed purchase paid in SOL to its delivery, or to its refund and claim. The [settlement worker](SETTLER.md) in `settler/` hosts them and supplies storage, a clock and an alarm.

| File | Responsibility |
| --- | --- |
| [ecvrf-settlement.ts](../scripts/ecvrf-settlement.ts) | Saved state of one ticket and the decision for its next step. It reads no clock, network or storage. |
| [ecvrf-settler.ts](../scripts/ecvrf-settler.ts) | Interfaces for storage and the chain. Saves each signed transaction before its first send and repeats the same bytes. |
| [ecvrf-relayer.ts](../scripts/ecvrf-relayer.ts) | web3.js, SDK, prover and fee payer behind those interfaces. Replaces RPC errors with fixed words, because they can contain the RPC URL. |
| [ecvrf-check.ts](../scripts/ecvrf-check.ts) | One public record per draw with the slot hash from each RPC. A failed or different second RPC never delays a settlement. |
| [ecvrf-proofs.ts](../scripts/ecvrf-proofs.ts) | The public proof of a finished draw, from the SDK's readers. Every read of a draw goes through it. |
| [ecvrf-returner.ts](../scripts/ecvrf-returner.ts) | Closes finished tickets, which returns their rent to the buyers, and makes missing proofs. It has its own requests and stops nothing. |
| [ecvrf-watch.ts](../scripts/ecvrf-watch.ts) | When to run a pass, and when a pool can stop being watched. |
| [settler/api.ts](../settler/api.ts) | Types of the Service Binding. Web copies this file. |
| [settler/service.ts](../settler/service.ts), [guard.ts](../settler/guard.ts) | Reservations, automatic stops and resuming, without a Cloudflare API. |
| [settler/feed.ts](../settler/feed.ts), [feed-socket.ts](../settler/feed-socket.ts) | WebSocket subscription to the pool, used after many unused reservations. |
| [settler/store.ts](../settler/store.ts), [checks.ts](../settler/checks.ts) | SQLite state of the Durable Object, and the public files in R2. |
| [settler/pool.ts](../settler/pool.ts), [worker.ts](../settler/worker.ts) | Durable Object and Worker entry points. |
| [settler-secrets.ts](../scripts/settler-secrets.ts), [verify-prover-check.ts](../scripts/verify-prover-check.ts), [verify-rpc-history.ts](../scripts/verify-rpc-history.ts), [verify-rpc-feed.ts](../scripts/verify-rpc-feed.ts), [check-old-proofs.ts](../scripts/check-old-proofs.ts) | Store the worker's secrets without showing them, and check the stored seed, every read of the RPC, its WebSocket and the proofs of old draws. |
| [settler/fake-chain.ts](../settler/fake-chain.ts), [pool-host.ts](../settler/pool-host.ts) | For tests: a chain that executes the recorded purchase, and the Durable Object in the test's own process with simulated time. |
| [build-sbf.sh](../scripts/build-sbf.sh) | Fail a program build that reports a function over the SBF stack frame limit. `cargo build-sbf` only prints it. |
| [require-agave.sh](../scripts/require-agave.sh), [wait-programs.ts](../scripts/wait-programs.ts) | Stop a localnet run early on a wrong validator version or a program that cannot be called. |
| [measure-settlement.ts](../scripts/measure-settlement.ts) | Slots from purchase to settlement under faults on a local validator. |
| [measure-returns.ts](../scripts/measure-returns.ts), [local-pool.ts](../scripts/local-pool.ts) | RPC requests of a return with the real program on a local validator, also with version 1 transactions, and the pool that both measurements use. |
| [send-fresh.ts](../scripts/send-fresh.ts), [core-usage.ts](../scripts/core-usage.ts), [warm-up.ts](../scripts/warm-up.ts) | Purchases of that measurement with a blockhash of their own, how busy each core was, and the time before the first purchase under load. |
| [version-1.ts](../scripts/version-1.ts) | For tests: writes and signs version 1 transactions, which web3.js only reads. |
| [settlement-slots/](settlement-slots/archive.json) | Results of its three runs as they were uploaded. |

A new transaction is built only after preflight explicitly fails, after a landed failure, or after the previous transaction expires, and only while the finalized ticket still needs it. A timeout or a lost reply repeats the saved transaction. From a finalized block at the deadline on, `refund_ecvrf` and then `claim_payment` are sent as separate transactions. A finished ticket is closed later in a transaction of its own or with up to six others, which can also hold the claim of a win.

`maxRebuildsAfterLanding` bounds the fees of one ticket. With a limit of `n`, a base fee of 5,000 lamports and a priority fee of `p`, one ticket costs at most `3 × (n + 1) × (5,000 + p)` lamports before an operator resumes it.

## Web interfaces

- [Marketplace accounts, events, fee splits and custody](MARKETPLACE.md).

- [Signed payments and quote configuration](../client/PAID-DRAW.md).
- [Fixed inventory purchases, proofs and escrow transfers](../client/INVENTORY-DRAW.md).
- [Weighted machine instructions, signed quotes, odds and event contract](../client/MACHINES.md).
- [ECVRF wire format, evidence sources and purchase builders](LUS-97-design.md#proof-wire-format-version-2).
- Transactions up to version 1, and those without a version. `readTransaction` in [gacha.mts](../client/gacha.mts) is the only reader, and `maxTransactionVersion` next to it is the only place that names the newest version.
- [Devnet deployment, costs, limits and recovery for the ECVRF program](LUS-97-devnet-deployment.md). [deploy-gacha.ts](../scripts/deploy-gacha.ts) deploys the program and hands over its upgrade authority. [gacha-pool.ts](../scripts/gacha-pool.ts) creates the pool and coins only after that is verified, and [enroll-ecvrf.ts](../scripts/enroll-ecvrf.ts) registers the public key. `just test-deploy` exercises all three on a local validator.
- [Gacha upgrade, buffer recovery and the recovery build](LUS-162-upgrade.md). [deploy-gacha.ts](../scripts/deploy-gacha.ts) writes and applies the buffer, [check-upgrade-ready.ts](../scripts/check-upgrade-ready.ts) reads the open purchases, unpaid refunds and the chain clock, and [count-ecvrf-closures.ts](../scripts/count-ecvrf-closures.ts) counts closed tickets. `just test-gacha-upgrade` rehearses the upgrade on a local validator.

`client/payments.mts` and `client/gacha.mts` are the SDK sources. The checked-in `.mjs` files serve JavaScript consumers. Web uses TypeScript copies with local imports and vendors the IDLs. `scripts/test-validator.sh` owns local validator startup and cleanup.

### Read fixed-pool ECVRF state without the indexer

`readEcvrfDraw(connection, { ticket, purchaseSignature, settlementSignature, refundSignature, claimSignature, closeSignature })` rebuilds one fixed-pool draw from finalized accounts and transactions. Only `ticket` is required. When both accounts have closed, including when somebody later sent lamports to their addresses, it reads the authenticated `EcvrfTicketClosed` CPI from history. `data` has the shape of an indexed ECVRF `Draw` without `sequence` and `close`. Only the indexer adds the signature, slot and returned lamports of a close. `finalized.slot` is the slot of the account read. A settled draw always has `ecvrf.settlement.slotHash`, the recorded bank hash of `admission.acceptedSlot` as 64 lowercase hex characters. `settlement` is null for a pending or refunded draw.

Pass every signature you have saved. The function checks each one against the ticket and searches the ticket's history for steps without a supplied signature. Like the program, it ignores bytes that a caller appended after the arguments of an instruction. If the RPC returns no transaction for a purchase signature and both accounts are absent, use your saved confirmation to distinguish a purchase that never finalized from pruned history.

A failed read throws `EcvrfReadError` with one of these `code` values. It never returns `pending` in place of an error.

| `code` | Meaning |
| --- | --- |
| `ticketNotFound` | The RPC has no finalized ticket or close record and returned no evidence of a matching purchase. |
| `historyUnavailable` | The RPC lacks the execution data for a supplied finalized transaction or cannot recover a known purchase's result. |
| `transactionNotFound` | The RPC returned no finalized transaction that this client can match to a required step, or the finalized accounts do not reflect a signature you passed yet. The history search skips transactions that the client cannot parse. |
| `transactionMismatch` | A transaction you passed failed on chain or does not match the expected ticket, slot or instruction. |
| `rateLimited`, `rpcError` | The RPC returned 429, or failed in another way. |
| `unsupportedTicket` | The ticket belongs to a weighted pool or has no ECVRF record. |
| `invalidAccount` | An account is missing, or its owner or data is wrong. |

`readEcvrfProof` creates the public `ecvrf-proof-1` for a finalized settlement or refund. If both accounts have closed, `restoreEcvrfProof` checks the close event against the purchase and outcome and returns the same proof. Call `verifyEcvrfProof(connection, proof, { ticket, purchaseSignature })` with a ticket and purchase signature obtained independently of the proof. The verifier returns `verified`, `mismatch`, or `unavailable` when finalized history cannot support a decision. All three use finalized transaction history without reading accounts. `restoreEcvrfProof` and `verifyEcvrfProof` need the instructions of those transactions but not their logs. `readEcvrfProof` takes the pool terms and the slot hash from the logs and throws `historyUnavailable` if they are truncated. A refund's own logs are never needed. Both pool types and pre-update purchase IDs are supported. The weighted proof includes the selected prize, tier and position. Its full historical asset-to-position mapping is unavailable from these transactions.

`readFixedEcvrfAdmission(connection)` returns `{ open, reason }` from one finalized read of the pool and its `ecvrf-config`. The indexer uses the same rule, `fixedEcvrfAdmission`.

`classifyEcvrfPurchaseError(error)` returns `pending`, `soldOut`, `unsealed`, `staleQuote`, `expiredQuote` or `other`. Pass a `SendTransactionError`, a simulation `value`, or the transaction that `getTransaction` returned. It reads the program and error code from the logs, so an error without logs is `other`.

### Gacha client migration

Use `client/gacha.mts` or `client/gacha.mjs`, `client/idl/gacha.json`, `client/types/gacha.ts` and the `gachaProgram` SDK export. The client files under the previous name were removed. The recorded ORAO demo keeps its [client and IDL at `b8907b9`](https://github.com/luster-finance/contracts/tree/b8907b97675587d2180729f8c69209019826a218/client). `just build` still links the previous local Web artifact `target/deploy/inventory_draw.so` to `gacha.so`.

Use `scripts/gacha-devnet.ts` for the Devnet utility formerly at `scripts/inventory-devnet.ts`. `just verify-devnet-inventory` still operates on prize stock.

Web can update its [vendored SDK and IDL](https://github.com/luster-finance/web/tree/1a5ba5c1e972bcb2fe0da969c218e5c72ed7b089/src/contracts) and [localnet loader](https://github.com/luster-finance/web/blob/1a5ba5c1e972bcb2fe0da969c218e5c72ed7b089/scripts/localnet.ts) together. The [Docs generator](https://github.com/luster-finance/docs/blob/ad7c746d7a71932c4191848bef9e4d08c26512ba/scripts/contracts-reference.py) can switch to the canonical IDL when it updates its contracts revision. Keep the pinned historical proof links and the public routes at their recorded paths.

## Off-chain indexer

[`indexer/`](../indexer/README.md) owns the Solana block reader, event decoding, durable query state, HTTP API, SSE feed and replay fixtures. [Read architecture and operational costs](INDEXING.md)
