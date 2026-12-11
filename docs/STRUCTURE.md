# Repository map

The root Anchor and Cargo workspaces share one set of program manifests. Start with the program whose ID owns the account being changed. [Program identities, authorities and release steps](TECHNOLOGY.md)

| Path | Responsibility |
| --- | --- |
| `programs/payments/` | Signed quote validation, SOL and SPL transfer, and configuration authority. |
| `programs/inventory-draw/` | Anchor crate `inventory-draw`. Sealed inventory and FIFO settlement, plus weighted machines, registered Core prizes, ticket escrow and buyback. |
| `programs/marketplace/` | Anchor Core marketplace. Fixed-price listings, funded item and collection offers, settlement and royalties. |
| `client/` | Public interfaces, generated ESM clients, IDLs, Anchor-generated Web types and cluster records. |
| `scripts/` | TypeScript operator commands, client generation, and the local validator lifecycle. |
| `tests/unit/`, `tests/integration/`, `tests/e2e/` | Offline SDK tests, Rust LiteSVM and gacha localnet transactions, live SDK builder checks, and TypeScript marketplace localnet transactions. [Commands and coverage by instruction](CONTRACT-TESTS.md) |

The opt-in [MagicBlock route](MAGICBLOCK.md) lives in [magic.rs](../programs/inventory-draw/src/magic.rs). It records verified output separately from prize transfer and uses ticket escrow for fixed and weighted purchases.

## Inventory settlement

The fixed inventory's `settle` handler in [lib.rs](../programs/inventory-draw/src/lib.rs) checks the FIFO head, ORAO proof and selected asset PDA. The weighted machine's `fulfill` handler in [tickets.rs](../programs/inventory-draw/src/tickets.rs) checks the pending ticket, ORAO proof and registered prize. Both allow any payer to deliver the prize to the buyer on the receipt.

- [selection.rs](../programs/inventory-draw/src/selection.rs) maps oracle output to a live fixed serial or a weighted tier and occupied position.
- [custody.rs](../programs/inventory-draw/src/custody.rs) transfers Core prizes with the fixed pool or machine PDA signature.
- [settlement.rs](../programs/inventory-draw/src/settlement.rs) records the result after transfer. A fixed draw clears one serial and advances the queue. A weighted draw removes the prize, advances the odds version, clears the pending ticket and records its win and buyback terms.

## Web interfaces

- [Marketplace accounts, events, fee splits and custody](MARKETPLACE.md).

- [Signed payments and quote configuration](../client/PAID-DRAW.md).
- [Inventory reservations, oracle proofs and escrow transfers](../client/INVENTORY-DRAW.md).
- [Weighted machine instructions, signed quotes, odds and event contract](../client/MACHINES.md).

`client/payments.mts` and `client/inventory-draw.mts` are the SDK sources. The checked-in `.mjs` files serve JavaScript consumers. Web uses TypeScript copies with local imports and vendors the IDLs. `scripts/test-validator.sh` owns local validator startup and cleanup.

## Off-chain indexer

[`indexer/`](../indexer/README.md) owns the Solana block reader, event decoding, durable query state, HTTP API, SSE feed and replay fixtures. [Read architecture and operational costs](INDEXING.md)
