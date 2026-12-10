# Program identities and operations

| Program | Address | Role and cluster status |
| --- | --- | --- |
| V1 allocation | `Ev13SDWjUPnW6auwHV6GNmkm5EmyyE1Te47ovYyF65qg` | Devnet allocation history in [clusters.json](../client/clusters.json). |
| V2 gacha (`coin_draw`) | `8CtYxApngpo6GBYEQKibzMZg98wnUBNkS4sMqU5TGvh2` | Devnet [free](../client/nft-devnet.json) and [paid](../client/paid-devnet.json) deployment records. The split CPI is exercised locally. |
| V2 NFT issuer (`coin_nft`) | `4DKuZt1wUe9Y3scQh5MiC21jbk546FzGmfcJAAcPTkh8` | Local genesis address only, declared under `programs.localnet`. |
| V3 inventory (`inventory_draw`) | `23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf` | [Recorded Devnet collection, escrow and 100 pre-mints](../client/inventory-devnet.json). |
| Marketplace | `3cRDTSe3vLkKkGvfG9Rid8cTsPh5kFT6JzAaYCGgH6m4` | Local genesis identity. Listing and offer PDAs have independent custody. [Account and authority guide](MARKETPLACE.md) |
| Metaplex Core | `CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d` | Owns the on-chain NFT accounts. Their Core data names the collector or escrow as asset owner. |

## V2 issuance and authority

The V2 gacha program selects the serial, creates the receipt and signs for the asset PDA at `["asset", receipt]`. The paid instruction verifies the signed quote and transfers SOL or SPL tokens before issuance. A failed mint rolls back the instruction, including payment, inventory and receipt changes. The corresponding free or paid inventory PDA remains the NFT update authority.

Existing clients supply the original account list. Gacha uses the NFT crate's Core creation code in its own binary and signs the Core CPI. To exercise the split on the local validator, supply `'nft-program'` as the fourth argument to `drawInstruction`, or `issuance: 'nft-program'` in `drawPaidInstructions`. This appends the read-only issuer account to the draw instruction. Gacha then calls `coin_nft.issue` with the asset PDA signature. The issuer derives the expected receipt, asset and inventory using the V2 gacha ID, validates the signer and serial, builds the edition metadata and invokes Core. The inventory authority is passed read-only without a signature. The [issuer IDL](../client/idl/coin_nft.json) documents the CPI.

V3 pre-mints into a different Core collection. Its pool PDA owns unsold assets and controls the collection. The V3 program signs Core creation and transfer CPIs. Settlement gives the buyer the already-issued asset. Moving an instruction into a new binary cannot give that binary the V2 or V3 PDA signatures.

## Local build and checks

Weighted machines use the existing inventory program ID and a separate `machine` seed namespace. Each machine controls registered assets and its settlement-mint treasury. Individual ticket PDAs escrow payments until fulfillment or refund. The upgrade authority creates a machine and assigns its admin. The V2 paid config is independent of machine pricing. [Machine interfaces](../client/MACHINES.md) · [Authority and threat model](MACHINE-THREAT-MODEL.md)

Use Agave 4.4.2, SBF platform tools v1.57, Anchor CLI 1.2.2, Rust with rustfmt and Clippy, Bun 1.4.4, Node 24+ and just. Run `just doctor` to check the active validator and Anchor CLI. From the root:

| Command | Result |
| --- | --- |
| `just doctor` | Fails unless the validator and Anchor CLI on `PATH` are the pinned versions. |
| `just verify` | CI and pre-push gate. Runs `quality`, `check` and `check-nft`. |
| `just quality` | Frozen Bun install, formatting, lint, strict typecheck, generated ESM comparison and Rust Clippy. |
| `just check` | V1 SBF build, host test and local validator depletion of all 32 allocations. |
| `just check-nft` | Four Anchor SBF builds, byte comparison of all four IDLs and three Web type files, Rust workspace tests and local integration with pinned Core and ORAO binaries. |
| `anchor build -p coin_nft --ignore-keys --arch v3 --tools-version v1.57` | Builds the NFT binary and its IDL independently. Use `-p coin_draw` for gacha. |
| `bun run format` | Formats authored TS/Rust and regenerates public ESM. |

Anchor artifacts land in `target/deploy`, `target/idl` and `target/types`. After an intentional ABI change, update the corresponding checked-in file under `client/idl` and, for V2 gacha, V3 or the marketplace, under `client/types`. The V1 build writes to `legacy/gacha-v1/target/deploy`. Validator fixtures live in ignored `.demo/nft`. On a cold run, the harness downloads the pinned Core release and reads the ORAO program from Devnet, then checks their SHA-256 hashes. Validator wallets, transactions and ledgers are local.

## Activating an issuer on Devnet

1. Provision a deployment identity under the intended upgrade authority. The local genesis ID has no retained signing key. Set the chosen public ID in the issuer, the target-cluster Anchor mapping and the opt-in client account, regenerate artifacts, and rerun `just verify`.
2. Deploy the issuer under that identity and verify the executable and its upgrade authority. Upgrade the existing V2 gacha program under **its existing ID** so its embedded CPI target matches. The historical `just deploy-devnet-nft` recipe upgrades V2 gacha only.
3. Verify a fresh free and paid receipt, actual Core account owner and update authority, exact treasury delta, and both nested CPI program IDs on the target cluster. An older gacha binary ignores extra accounts, so adding the issuer account alone does not prove activation. Confirm an old client can still execute and read its original account list.
4. Record the deployment identities, binary hashes and confirmed transactions, then enable the Web opt-in for that cluster. Existing V2 NFTs, receipts and inventory require no recreation. The V3 escrow keeps its original program and pool.

## Upstream layout references

Metaplex Core Candy Machine keeps Candy Guard and Candy Machine Core in separate workspace program crates. Guard depends on the Core crate with its CPI feature and forwards its PDA signature at mint. Luster follows that program boundary for draw policy and NFT issuance. [Workspace manifest](https://github.com/metaplex-foundation/mpl-core-candy-machine/blob/5b9ddca397f6a15f1cd205689c8a4c3f0925cffb/Cargo.toml) · [Guard manifest](https://github.com/metaplex-foundation/mpl-core-candy-machine/blob/5b9ddca397f6a15f1cd205689c8a4c3f0925cffb/programs/candy-guard/program/Cargo.toml) · [Mint CPI](https://github.com/metaplex-foundation/mpl-core-candy-machine/blob/5b9ddca397f6a15f1cd205689c8a4c3f0925cffb/programs/candy-guard/program/src/instructions/mint_v1.rs)

Candy Machine's mint instruction delegates asset creation to Metaplex Core. The Core repository separates its executable from its client SDK. Luster likewise uses Core for NFT state and keeps Web-facing IDLs and clients outside on-chain crates. [Core asset creation CPI](https://github.com/metaplex-foundation/mpl-core-candy-machine/blob/5b9ddca397f6a15f1cd205689c8a4c3f0925cffb/programs/candy-machine-core/program/src/instructions/mint_asset.rs) · [Core program manifest](https://github.com/metaplex-foundation/mpl-core/blob/0d53d79286f8e179707ac1f0bcdd9db94a186c2e/programs/mpl-core/Cargo.toml)

## Web read service

The [gacha indexer](../indexer/README.md) runs as a private Bun service with an archive RPC and a SQLite WAL on persistent local disk. It consumes public chain data without a signing identity. The local Anchor harness checks its HTTP/SSE response to ORAO fulfillment. [Architecture decision, finality and rollout](INDEXING.md)
