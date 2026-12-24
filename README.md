# contracts
Gacha reserves coins from sealed inventory and settles weighted prize tickets. Marketplace trades Metaplex Core assets. Both draw types take signed SOL or token payments and select the prize with a publicly verifiable ECVRF proof.

[Repository map](docs/STRUCTURE.md) · [Program identities and rollout](docs/TECHNOLOGY.md) · [ECVRF draw design](docs/LUS-97-design.md) · [Fixed inventory draws](client/INVENTORY-DRAW.md) · [Weighted machines](client/MACHINES.md) · [Marketplace](docs/MARKETPLACE.md)

## Run locally

Install Agave 4.4.2, Anchor CLI 1.2.2, Rust, Bun 1.4.4, Node 24+ and just. CI runs `just verify` for client generation checks, host tests, Anchor builds, Rust LiteSVM tests and transactions on an isolated validator with ephemeral wallets. Set `DEMO_NFT_LOCAL_PORT` to choose a port range (default 19899). [Preview local push checks](docs/CONTRACT-TESTS.md#local-push-checks) or [run individual layers and inspect instruction coverage](docs/CONTRACT-TESTS.md).

## Operator commands

The environment example lists paths to dedicated signing files outside the checkout. Payments configuration and Devnet inventory commands are documented in the [payments](client/PAID-DRAW.md) and [inventory](client/INVENTORY-DRAW.md) guides. See the [cutover requirements](docs/TECHNOLOGY.md#cluster-cutover) before connecting a public client.
