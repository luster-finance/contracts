# Repository map

The root Anchor and Cargo workspaces share one set of program manifests. Start with the program whose ID owns the account being changed. [Program identities, authorities and release steps](TECHNOLOGY.md)

| Path | Responsibility |
| --- | --- |
| `programs/payments/` | Signed quote validation, SOL and SPL transfer, and configuration authority. |
| `programs/gacha/` | Anchor crate `gacha`. Sealed inventory and FIFO settlement, plus weighted machines, registered Core prizes, ticket escrow and buyback. |
| `programs/marketplace/` | Anchor Core marketplace. Fixed-price listings, funded item and collection offers, settlement and royalties. |
| `client/` | Public interfaces, generated ESM clients, IDLs, Anchor-generated Web types and cluster records. |
| `scripts/` | TypeScript operator commands, client generation, and the local validator lifecycle. |
| `tests/unit/`, `tests/integration/`, `tests/e2e/` | Offline SDK tests, Rust LiteSVM and gacha localnet transactions, live SDK builder checks, and TypeScript marketplace localnet transactions. [Commands and coverage by instruction](CONTRACT-TESTS.md) |

The opt-in [MagicBlock route](MAGICBLOCK.md) lives in [magic.rs](../programs/gacha/src/magic.rs). It records verified output separately from prize transfer and uses ticket escrow for fixed and weighted purchases.

The [ECVRF purchase route](LUS-97-design.md) lives in [ecvrf.rs](../programs/gacha/src/ecvrf.rs). The [reference prover](../scripts/ecvrf-prover.ts) consumes finalized admissions. The [first-party relayer](../scripts/ecvrf-relayer.ts) builds and sends the settlement for one registered pool, and [ecvrf-settlement.ts](../scripts/ecvrf-settlement.ts) decides when a ticket can be sent, retried or left alone. The indexer projects the versioned purchase and delivery proof.

## Inventory settlement

The fixed inventory's `settle` handler in [lib.rs](../programs/gacha/src/lib.rs) checks the FIFO head, ORAO proof and selected asset PDA. The weighted machine's `fulfill` handler in [tickets.rs](../programs/gacha/src/tickets.rs) checks the pending ticket, ORAO proof and registered prize. Both allow any payer to deliver the prize to the buyer on the receipt.

- [selection.rs](../programs/gacha/src/selection.rs) maps oracle output to a live fixed serial or a weighted tier and occupied position.
- [custody.rs](../programs/gacha/src/custody.rs) transfers Core prizes with the fixed pool or machine PDA signature.
- [settlement.rs](../programs/gacha/src/settlement.rs) records the result after transfer. A fixed draw clears one serial and advances the queue. A weighted draw removes the prize, advances the odds version, clears the pending ticket and records its win and buyback terms.

## Web interfaces

- [Marketplace accounts, events, fee splits and custody](MARKETPLACE.md).

- [Signed payments and quote configuration](../client/PAID-DRAW.md).
- [Inventory reservations, oracle proofs and escrow transfers](../client/INVENTORY-DRAW.md).
- [Weighted machine instructions, signed quotes, odds and event contract](../client/MACHINES.md).
- [ECVRF wire format, evidence sources and purchase builders](LUS-97-design.md#proof-wire-format-version-1).

`client/payments.mts` and `client/gacha.mts` are the SDK sources. The checked-in `.mjs` files serve JavaScript consumers. Web uses TypeScript copies with local imports and vendors the IDLs. `scripts/test-validator.sh` owns local validator startup and cleanup.

### Gacha client migration

Use `client/gacha.mts` or `client/gacha.mjs`, `client/idl/gacha.json`, `client/types/gacha.ts` and the `gachaProgram` SDK export. The previous SDK entry points `client/inventory-draw.mts` and `client/inventory-draw.mjs` re-export Gacha and retain `inventoryProgram`. The IDL at `client/idl/inventory_draw.json` and the `InventoryDraw` type at `client/types/inventory_draw.ts` retain the previous metadata names. `just build` also links the previous local Web artifact `target/deploy/inventory_draw.so` to `gacha.so`.

Use `scripts/gacha-devnet.ts` for the Devnet utility formerly at `scripts/inventory-devnet.ts`. The inventory seeding and verification recipes in `justfile` still operate on prize stock. `scripts/verify-inventory-draw.ts` verifies fixed inventory draws.

Web can update its [vendored SDK and IDL](https://github.com/luster-finance/web/tree/1a5ba5c1e972bcb2fe0da969c218e5c72ed7b089/src/contracts) and [localnet loader](https://github.com/luster-finance/web/blob/1a5ba5c1e972bcb2fe0da969c218e5c72ed7b089/scripts/localnet.ts) together. The [Docs generator](https://github.com/luster-finance/docs/blob/ad7c746d7a71932c4191848bef9e4d08c26512ba/scripts/contracts-reference.py) can switch to the canonical IDL when it updates its contracts revision. Keep the pinned historical proof links and the public routes at their recorded paths.

## Off-chain indexer

[`indexer/`](../indexer/README.md) owns the Solana block reader, event decoding, durable query state, HTTP API, SSE feed and replay fixtures. [Read architecture and operational costs](INDEXING.md)
