# Repository map

The root Anchor and Cargo workspaces share one set of program manifests. Start with the program whose ID owns the account being changed. [Program identities, authorities and release steps](TECHNOLOGY.md)

| Path | Responsibility |
| --- | --- |
| `programs/gacha/` | Anchor crate `coin-draw`. V2 free/paid admission, payment verification and transfer, bitmap allocation, receipt creation and asset PDA signing. V3 imports its quote and payment checks. |
| `programs/nft/` | Anchor crate `coin-nft`. V2 edition metadata and Metaplex Core asset issuance. Exposes the local CPI entrypoint and the same Core implementation for the original draw account list. |
| `programs/inventory-draw/` | Anchor crate `inventory-draw`. V3 sealed inventory and FIFO settlement, plus weighted machines, registered Core prizes, ticket escrow and buyback. |
| `programs/marketplace/` | Anchor Core marketplace. Fixed-price listings, funded item and collection offers, settlement and royalties. |
| `legacy/gacha-v1/` | Standalone Pinocchio Cargo manifest and lockfile for the original 32-slot allocation program. |
| `client/` | Public interfaces, generated ESM clients, IDLs, Anchor-generated Web types and recorded cluster evidence. |
| `scripts/` | TypeScript operator commands, client generation, and shell-managed validator lifecycles. |
| `tests/` | Anchor validator suites. Free and paid V2 issuance run before the V3 escrow suite, which uses the initialized V2 paid config. |

## Web interfaces

- [Marketplace accounts, events, fee splits and custody](MARKETPLACE.md).

- [V1 allocation](../client/GACHA.md) and [cluster records](../client/clusters.json).
- [V2 free draw and ownership lookup](../client/COIN-NFT.md) and [paid quote and settlement](../client/PAID-DRAW.md).
- [V3 reservation, oracle proof and escrow transfer](../client/INVENTORY-DRAW.md) and [pre-mint manifest](../client/inventory-devnet.json).
- [Weighted machine instructions, signed quotes, odds and event contract](../client/MACHINES.md).

The source files `client/gacha.mts`, `client/coin-nft.mts` and `client/inventory-draw.mts` compile to their corresponding `.mjs` files. Those three files are the JavaScript distribution for existing Web imports and are the only tracked JavaScript. The remaining TypeScript runs directly with Bun. The two shell scripts own validator startup, isolation and cleanup.

## Off-chain indexer

[`indexer/`](../indexer/README.md) owns the Solana block reader, event decoding, durable query state, HTTP API, SSE feed and replay fixtures. [Read architecture and operational costs](INDEXING.md)
