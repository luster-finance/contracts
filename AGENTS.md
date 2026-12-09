# Luster contracts

Start with the [repository map](docs/STRUCTURE.md) and the [program and authority guide](docs/TECHNOLOGY.md). The product requirements live in [Luster LP](https://github.com/luster-finance/lp/blob/main/docs/STRUCTURE.md).

## Checks

Run `just verify` after the last code change or rebase. CI and the pre-push hook use this recipe. For a smaller iteration, use `just quality` for host checks, `just check` for V1, or `just check-nft` for the Anchor programs and their shared validator. Install optional Git hooks in a developer clone with `bun run hooks:install`.

## Editing contracts

- Write on-chain programs in Rust. Author clients in TypeScript ESM (`.mts`) and scripts and tests in `.ts`. Web vendors the three generated `client/*.mjs` modules. Run `bun run generate:clients` when their source changes.
- Treat instruction and account order, discriminator, PDA seeds, account owner, serialized data and quote bytes as public interfaces. Keep the program ID that can sign for existing assets and pools. Coordinate Web changes before enabling a new instruction or account.
- Update [STRUCTURE](docs/STRUCTURE.md) with file moves and [TECHNOLOGY](docs/TECHNOLOGY.md) with changes to program boundaries, toolchains or release steps. Update the matching [client guide](docs/STRUCTURE.md#web-interfaces) and generated IDL/types when changing a client contract.
- Local validators use ephemeral wallets. Deployment, config updates, seeding and demo draws on Devnet require explicit authorization. Keep signing files outside the checkout and publish only public deployment receipts.
