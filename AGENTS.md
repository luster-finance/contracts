# Luster contracts

Start with the [repository map](docs/STRUCTURE.md) and the [program and authority guide](docs/TECHNOLOGY.md). The product requirements live in [Luster LP](https://github.com/luster-finance/lp/blob/main/docs/STRUCTURE.md).

## Checks

Run `just verify` after the last code change or rebase. CI and the pre-push hook use this recipe. For a smaller iteration, use `just quality` for host checks or `just check` for unit, integration, and local-validator E2E suites. Install optional Git hooks in a developer clone with `bun run hooks:install`.

## Editing contracts

- Write on-chain programs, `tests/integration/`, and Rust fixtures under `tests/fixtures/` in Rust. Author clients in TypeScript ESM (`.mts`). Keep `tests/unit/`, `tests/e2e/` marketplace and SDK checks, `indexer/`, and TypeScript scripts and tests under `scripts/` in `.ts`. Put fixture and validator runners in `scripts/` as shell scripts.
- Web vendors the clients and IDLs. When a program interface changes, copy the changed `marketplace`, `payments`, or `gacha` files from `target/idl/` and `target/types/` to the same names in `client/idl/` and `client/types/`. Then run `bun run generate:clients` to refresh the `.mjs` clients and derive `client/idl/inventory_draw.json` and `client/types/inventory_draw.ts` from `gacha`. Run `bun run generate:clients` whenever `.mts` client sources change.
- Treat instruction and account order, discriminator, PDA seeds, account owner, serialized data and quote bytes as public interfaces. Keep the program ID that can sign for existing assets and pools. Coordinate Web changes before enabling a new instruction or account.
- Update [STRUCTURE](docs/STRUCTURE.md) with file moves and [TECHNOLOGY](docs/TECHNOLOGY.md) with changes to program boundaries, toolchains or release steps. Update the matching [client guide](docs/STRUCTURE.md#web-interfaces) and generated IDL/types when changing a client contract.
- Local validators use ephemeral wallets. Deployment, config updates, seeding and demo draws on Devnet require explicit authorization. Keep signing files outside the checkout and publish only public deployment receipts.
