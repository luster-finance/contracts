# Program identities and operations

| Program | Address | Role and cluster status |
| --- | --- | --- |
| Payments | `8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2` | Owns the paid configuration PDA. |
| Gacha | `23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf` | Sealed inventory and weighted machines. |
| Marketplace | `3cRDTSe3vLkKkGvfG9Rid8cTsPh5kFT6JzAaYCGgH6m4` | Local genesis identity. Listing and offer PDAs have independent custody. [Account and authority guide](MARKETPLACE.md) |
| Metaplex Core | `CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d` | Owns the on-chain NFT accounts. Their Core data names the collector or escrow as asset owner. |

## Authorities

The inventory pool owns unsold Core assets and signs issuance and transfer. Weighted machines control registered prizes and a settlement treasury. Tickets escrow buyer payments until fulfillment or refund. The upgrade authority creates a machine and appoints its admin. The payments program retains the existing paid configuration owner, `paid-config` seed, account discriminator and serialized fields. Its upgrade authority initializes the quote signer and treasury. Its admin can rotate them.

## Local build and checks

Use Agave 4.4.2, SBF platform tools v1.57, Anchor CLI 1.2.2, Rust with rustfmt and Clippy, Bun 1.4.4, Node 24+ and just. `just quality` checks naming, formatting, lint, TypeScript, generated SDKs, the indexer and Rust. `just check` builds the three programs, compares their IDLs and types byte for byte, and runs the host, LiteSVM, Rust gacha localnet and marketplace localnet tests. `just verify` runs both. The GitHub Actions job publishes the verification log with local transaction signatures and slots. See the [test commands and instruction matrix](CONTRACT-TESTS.md) to run each layer independently. The harness verifies the hashes of the Metaplex Core and ORAO binaries and uses ephemeral local wallets.

Anchor writes binaries to `target/deploy`, IDLs to `target/idl` and TypeScript types to `target/types`. Commit the generated IDLs and types under `client/` after an ABI change. Run `bun run generate:clients` to refresh the distributed JavaScript, `client/idl/inventory_draw.json` and the standalone `client/types/inventory_draw.ts`.

The Gacha build emits `gacha.so`, `gacha.json` and `gacha.ts` under those directories. The rename retains program `23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf` and program data `kPhuD7dnhfyWMHMxzdhdo325XcwxcFtvrrXmwxV2MhY`. Reproduce the IDL and address comparison with `bun test tests/unit/gacha-abi.test.ts`. Run `just test-e2e` to upgrade the #18 fixture with pending ORAO draws, settle them and exercise MagicBlock delivery and principal refunds.

The Gacha ABI check, also run by `just test-unit` and `just verify`, loads the old IDL from commit `6ca5b81cb1bdcfb5d19df23de2a4baca67be1c31`. CI checks out the full history. In a shallow clone, run `git fetch --unshallow origin` before rerunning the check.

The [MagicBlock protocol and localnet guide](MAGICBLOCK.md) lists the quote commitment, callback authority, refund deadline and pinned upstream build. The public clients retain their ORAO entry points.

For [ECVRF](LUS-97-design.md), the pool admin fixes one public key and deployment ID per pool. The prover and relayer can run separately. Gacha verifies the proof with Agave curve and hashing syscalls and commits the result atomically with Core custody transfer. Run `just verify` with Agave 4.4.2 to match CI and the local test validator. Coordinate the quote issuer, SDK, indexer history start slot and Web routing before enabling the new route.

## Cluster cutover

The recorded Devnet deployment has 100 pre-minted Core assets and a sealed root. Its first confirmed transfer awarded serial 10. Its recorded metadata URLs, names, root, signatures and randomness are immutable evidence. [Deployment, mint manifest and proofs](https://github.com/luster-finance/contracts/tree/b8907b97675587d2180729f8c69209019826a218/client)

The program IDs and ordinary account seeds stay fixed. The pool, collection, assets, ticket and receipt addresses derive as before. New hash domains change inventory commitments, ORAO request seeds and randomness addresses, selection results, machine quote commitments, buyback signatures and marketplace design keys. The eight-byte payment tag also changes. Account layouts, inventory and marketplace discriminators and event bytes retain their layout. A machine's numeric version tracks changes in odds and inventory and binds outstanding quotes to a specific state.

The existing fixed pool is a singleton. An in-place upgrade cannot recreate its occupied PDAs or reseal the root. Use a fresh cluster for the full collection, or provision a separately authorized Gacha identity and regenerate its clients for a new public demo. Keep the recorded Gacha program and its metadata host available for existing assets and proofs. Before any public cutover, settle pending tickets, complete or cancel outstanding market orders, expire signed offers and quotes, and switch the quote signer, Web and indexer together. An earlier binary remains necessary to replay historical selection. Existing Core ownership is independent of this source change.

The payments address has a separate upgrade boundary. Running `just deploy-devnet-payments` would replace the instant-mint draw binary at `8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2` with the configuration-only binary. The paid configuration remains usable. The new binary cannot execute either previous draw instruction or update the `inventory`, `paid-inventory`, `receipt` or `paid-receipt` accounts. Their data and lamports remain on chain and can still be read by RPC. Before authorizing that upgrade, inspect the inventories, receipts, balances and Core asset ownership against the [recorded deployment](https://github.com/luster-finance/contracts/tree/b8907b97675587d2180729f8c69209019826a218/client). Complete any intended draws while the original binary is available, or explicitly accept the unused allocations and retained account balances. Keep the binary in place while any remaining operation requires it.

Start the indexer with a new database path and the initialization slot for the target deployment. The projection covers funded tickets and inventory reservations, and exposes the pool's `kind` as `inventory` or `weighted`. Serve HTTP resources and SSE directly at `/pools`, `/draws` and `/stream`. Keep the historical database available for its original reader. See the [indexer guide](../indexer/README.md).

## Web read service

The [indexer](../indexer/README.md) runs with an archive RPC and SQLite WAL on persistent disk. The local harness checks its HTTP/SSE response to ORAO fulfillment.
