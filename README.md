# contracts
Luster's Solana programs allocate fictional coin serials, issue Metaplex Core NFTs and settle draws from pre-minted escrow. The original V1 draw records the recipient and order of all 32 allocations.

[Repository map](docs/STRUCTURE.md) · [Program identities, builds and activation](docs/TECHNOLOGY.md) · [V1 Web integration and binary layout](client/GACHA.md) · [Cluster addresses and verified transactions](client/clusters.json)

## Run locally

Install Agave 4.4.2, Anchor CLI 1.2.2, Rust, Bun 1.4.4, Node 24+ and just. Run `just verify` for all programs and clients. For V1 alone, run `just check` to build the sBPF v3 program, start an isolated local validator, and exercise assignment, exhaustion and stale requests. The validator uses RPC port 18899 and reserves the following 54 ports for its other services. Set `DEMO_LOCAL_PORT` to choose a different starting port.

Pull requests are reviewed by Pullfrog, which runs from the [Pullfrog workflow](.github/workflows/pullfrog.yml).

## Run one Devnet demo draw

The sales demo uses Solana Devnet. Copy `.env.example` to `.env` and set the absolute paths to dedicated Devnet keypair files outside the checkout. Set the key directory to mode `700` and the key files and `.env` to `600`. Git ignores `.env`. Keep these operator settings on the machine that signs transactions.

From the repository root, run `bun install --frozen-lockfile`. Run `just draw` to request one allocation with `DEMO_PAYER`. The script checks the Devnet genesis hash and executable account, initializes the inventory if necessary and prints the confirmed signature and assigned serial. Each invocation requests another draw.

## Deploy to Devnet

For a deployment, run `just build` and `just deploy-devnet`. The recipe checks the program key against the public address in `client/clusters.json`. `DEMO_BUFFER` points to a separate test key so an interrupted upload can be resumed. Test SOL covers network fees and account rent.

## Anchor NFT demo (LUS-34)

The root [Anchor workspace](Anchor.toml) issues 32 fictional **Demo V2** coins as Metaplex Core NFTs. Each successful draw assigns a serial, creates the NFT in the signing wallet and records a permanent receipt in one transaction. This edition has its own program and inventory. The V1 addresses, history and client remain usable.

Install Anchor CLI 1.2.2 alongside the existing tools, then run `just check-nft`. This builds the Anchor programs, compares generated IDLs and client types to the Web copies and runs the draw tests on an isolated validator with a checksum-pinned Metaplex Core release. The test uses a temporary funded wallet. `DEMO_NFT_LOCAL_PORT` sets the start of its port range (default 19899).

To rerun only the Anchor build and NFT tests, use `just test-nft`.

For Web integration, Devnet deployment and the demo randomness model, see [the NFT client guide](client/COIN-NFT.md).

## Paid draw (LUS-35)

`draw_paid` sells coins from a separate 32-serial paid inventory in the same Anchor program. The Web server prices a draw from CoinGecko rates and signs a 168-byte quote with Ed25519. In one instruction the program checks the signature against the registered quote key, the buyer, mint, amount, treasury, expiry and request ID, pays the treasury in SOL or an SPL token (Token or Token-2022) and issues the NFT. A per-request receipt prevents double charges. `just check-nft` also runs `tests/paid.ts`, which rejects missing or foreign signatures, tampered, expired and underpaid quotes, wrong treasuries and mints and quote reuse.

Program ID `8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2`, [IDL](client/idl/coin_draw.json), quote byte layout, accounts and Devnet addresses: [the paid draw guide](client/PAID-DRAW.md).

The [V3 escrow draw](client/INVENTORY-DRAW.md) uses a separate Devnet program, a 100-coin Metaplex Core collection and ORAO randomness. The legacy V2 paid quote and draw remain available.
