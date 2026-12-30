# Program identities and operations

| Program | Address | Role and cluster status |
| --- | --- | --- |
| Payments | `8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2` | Owns the paid configuration PDA. |
| Gacha | `GgRzFpvF1PGi93duTHQewroTukCY7NhBQR6ruo92NCy6` | Sealed inventory and weighted machines. |
| Marketplace | `3cRDTSe3vLkKkGvfG9Rid8cTsPh5kFT6JzAaYCGgH6m4` | Local genesis identity. Listing and offer PDAs have independent custody. [Account and authority guide](MARKETPLACE.md) |
| Metaplex Core | `CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d` | Owns the on-chain NFT accounts. Their Core data names the collector or escrow as asset owner. |

## Authorities

The inventory pool owns unsold Core assets and signs issuance and transfer. Weighted machines control registered prizes and a settlement treasury. Tickets escrow buyer payments until fulfillment or refund. The upgrade authority creates a machine and appoints its admin. The payments program retains the existing paid configuration owner, `paid-config` seed, account discriminator and serialized fields. Its upgrade authority initializes the quote signer and treasury. Its admin can rotate them.

## Local build and checks

Use Agave 4.4.2, SBF platform tools v1.57, Anchor CLI 1.2.2, Rust with rustfmt and Clippy, Bun 1.4.4, Node 24+ and just. `just quality` checks naming, formatting, lint, TypeScript, generated SDKs, the indexer and Rust. `just check` builds the three programs, compares their IDLs and types byte for byte, and runs the host, LiteSVM, Rust gacha localnet and marketplace localnet tests. `just verify` runs both. GitHub Actions runs its two halves at the same time: the job `program (host)` runs `just verify-host`, and `program (programs)` runs `just verify-programs`. The second job publishes the verification log with local transaction signatures and slots. See the [test commands and instruction matrix](CONTRACT-TESTS.md) to run each layer independently. The harness verifies the hash of the Metaplex Core binary and uses ephemeral local wallets.

Kani 0.69.0 checks selection, stock, ticket arithmetic, and the settlement, refund, claim and close of a purchase in Gacha within stated bounds. The [Contracts workflow](../.github/workflows/check.yml) runs the proofs for ready pull requests and `main` pushes unless the target diff changes only known unrelated documentation. Check `release-gate` for the exact target and its required evidence. [Target selection, proof scope and acceptance](CONTRACT-RELEASE-GATE.md)

Anchor writes binaries to `target/deploy`, IDLs to `target/idl` and TypeScript types to `target/types`. Commit the generated IDLs and types under `client/` after an ABI change. Run `bun run generate:clients` to refresh the distributed JavaScript.
The Gacha build emits `gacha.so`, `gacha.json` and `gacha.ts` under those directories. Reproduce the IDL and address comparison with `bun test tests/unit/gacha-abi.test.ts`.

`just build-gacha-recovery` builds `target/deploy/gacha-recovery.so` from the same Gacha source with Cargo default features disabled. It keeps the purchase ID and quote lifetime checks. The close instruction and its event CPI are compiled out. `just check` builds it after the normal suite and tests it with `just test-gacha-recovery`. Use the regular `just build` artifacts for the public interface.

To build Gacha for another program ID, run `bun scripts/set-gacha-program.ts <program ID>`. It changes `declare_id!`, `Anchor.toml`, the IDL, the types, the table above and the synthetic proofs. While it runs, `.set-gacha-program.lock` stops a second run in the same checkout. If a run was killed and left this file, the next run says whose it is and what to restore before you delete it. The [deployment runbook](LUS-97-devnet-deployment.md#1-build-for-the-new-program-id) lists the recordings to repeat after it. Before you create the pool of another program, rename `client/inventory-devnet.json`, because the pool commands stop at the record of a different program ID.

The Gacha ABI check, also run by `just test-unit` and `just verify`, loads the IDL from commit `43de8d91f3f8f70b4b4a6d1606e2fbcfa7ffdb25`, the last version with the ORAO and MagicBlock routes. Every instruction, account, event and error code that remains must match it, except for the `slot_hash` appended to the settlement record and `EcvrfDelivered`, and the added `EntropyUnavailable` error. CI checks out the full history. In a shallow clone, run `git fetch --unshallow origin` before rerunning the check.

For [ECVRF](LUS-97-design.md), the pool admin fixes one public key and deployment ID per pool. The prover and relayer can run separately. Gacha reads the admission slot's bank hash with `sol_get_sysvar`, verifies the proof with Agave curve and hashing syscalls and commits the result atomically with Core custody transfer. Run `just verify` with Agave 4.4.2 to match CI and the local test validator. Coordinate the quote issuer, SDK, indexer history start slot and Web routing before opening sales.

## Cluster cutover

The recorded Devnet deployment is program `23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf` with program data `kPhuD7dnhfyWMHMxzdhdo325XcwxcFtvrrXmwxV2MhY`. It has 100 pre-minted Core assets and a sealed root. Its first confirmed transfer awarded serial 10. Those draws used ORAO. Its recorded metadata URLs, names, root, signatures and randomness are immutable evidence. [Deployment, mint manifest and proofs](https://github.com/luster-finance/contracts/tree/b8907b97675587d2180729f8c69209019826a218/client)

This version draws only through ECVRF. It has run on Devnet since 2026-12-23 under the program ID in the table above. [Transactions, addresses and source comparison](LUS-97-devnet-deployment.md#after-stage-1). The program was upgraded in place on 2026-12-25. [The build that runs now](LUS-97-devnet-deployment.md#upgrade-of-2026-12-25). Do not install it over the recorded program. It has no instruction that settles an ORAO receipt or a MagicBlock ticket, so an in-place upgrade would strand any that are pending. Commit `43de8d91f3f8f70b4b4a6d1606e2fbcfa7ffdb25` is the last version that can finish them.

The fixed pool is a singleton per program ID. Provision a separately authorized Gacha identity. Before building, change the ID in `declare_id!` and `Anchor.toml`, and update the program ID and derived addresses pinned in the ABI test and the ECVRF fixtures. Then regenerate the clients and seed a new collection. Keep the recorded Gacha program and its metadata host available for existing assets and proofs. Before switching the public demo, complete or cancel outstanding market orders, expire signed offers and quotes, and switch the quote signer, Web and indexer together. Existing Core ownership is independent of this source change.

The payments address has a separate upgrade boundary. Running `just deploy-devnet-payments` would replace the instant-mint draw binary at `8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2` with the configuration-only binary. The paid configuration remains usable. The new binary cannot execute either previous draw instruction or update the `inventory`, `paid-inventory`, `receipt` or `paid-receipt` accounts. Their data and lamports remain on chain and can still be read by RPC. Before authorizing that upgrade, inspect the inventories, receipts, balances and Core asset ownership against the [recorded deployment](https://github.com/luster-finance/contracts/tree/b8907b97675587d2180729f8c69209019826a218/client). Complete any intended draws while the original binary is available, or explicitly accept the unused allocations and retained account balances. Keep the binary in place while any remaining operation requires it.

The settlement worker returns the storage deposits of finished purchases only after a release in stages: the bucket of the proofs and its lock, the Web route, the worker with `CLOSE_TICKETS` at `off`, the program update, then `allowlist` and `all`. Follow [Turn on the returns](SETTLER.md#turn-on-the-returns). After the first ticket was closed, never go back to a worker version without the returns, because it cannot read a closed ticket and stops accepting purchases. Set `CLOSE_TICKETS` to `off` instead. Before any such rollback, deploy `off` and confirm that every return that was sent is settled and that none closed a ticket. [Rollback limits](SETTLER.md#replace-the-running-version).

Start the indexer with a new database path and the initialization slot for the target deployment. The projection covers funded tickets and inventory reservations, and exposes the pool's `kind` as `inventory` or `weighted`. Deploy the indexer built from the same commit before anyone sends a new or changed instruction, because an older indexer [stops at an instruction it does not know](INDEXING.md#cursor-recovery-and-rollout). Serve HTTP resources and SSE directly at `/pools`, `/draws` and `/stream`. Keep the historical database available for its original reader. See the [indexer guide](../indexer/README.md).

## Web read service

The [indexer](../indexer/README.md) runs with an archive RPC and SQLite WAL on persistent disk. The local harness checks its HTTP responses against each purchase, delivery, refund and claim.
