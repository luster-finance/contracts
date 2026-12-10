set dotenv-load
set positional-arguments

build:
    cd legacy/gacha-v1 && cargo build-sbf --arch v3 --tools-version v1.57 -- --locked

# Fail unless the on-chain tools on PATH match the pinned versions.
doctor:
    #!/usr/bin/env bash
    status=0
    check() {
      actual=$("$1" --version 2>&1) || actual="$1 is not runnable"
      echo "$actual"
      [[ " $actual " == *" $2 "* ]] || { echo "expected $1 $2" >&2; status=1; }
    }
    check solana-test-validator 4.4.2
    check anchor 1.2.2
    exit "$status"

check: build
    cd legacy/gacha-v1 && cargo fmt --check
    cd legacy/gacha-v1 && cargo test --locked
    bun install --frozen-lockfile
    bash scripts/test-validator.sh

draw *args:
    bun scripts/draw.ts "$@"

deploy-devnet:
    test "$(solana-keygen pubkey "${DEMO_PROGRAM_KEY:?Set DEMO_PROGRAM_KEY in .env}")" = "$(bun -p "(await Bun.file('client/clusters.json').json()).devnet.programId")"
    solana -u devnet -k "${DEMO_PAYER:?Set DEMO_PAYER in .env}" program deploy legacy/gacha-v1/target/deploy/luster_gacha.so --program-id "$DEMO_PROGRAM_KEY" --upgrade-authority "$DEMO_PAYER" --buffer "${DEMO_BUFFER:?Set DEMO_BUFFER in .env}" --use-rpc

build-nft:
    anchor build --ignore-keys --arch v3 --tools-version v1.57
    cmp target/idl/marketplace.json client/idl/marketplace.json
    cmp target/types/marketplace.ts client/types/marketplace.ts
    cmp target/idl/coin_nft.json client/idl/coin_nft.json
    cmp target/idl/coin_draw.json client/idl/coin_draw.json
    cmp target/idl/inventory_draw.json client/idl/inventory_draw.json
    cmp target/types/coin_draw.ts client/types/coin_draw.ts
    cmp target/types/inventory_draw.ts client/types/inventory_draw.ts

check-nft: build-nft
    cargo fmt --all --check
    cargo test --workspace --locked
    bun install --frozen-lockfile
    bash scripts/test-nft.sh

deploy-devnet-nft:
    test "$(solana -u devnet genesis-hash)" = "$(bun -p "(await Bun.file('client/clusters.json').json()).devnet.genesisHash")"
    test "$(solana-keygen pubkey "${DEMO_NFT_PROGRAM_KEY:?Set DEMO_NFT_PROGRAM_KEY in .env}")" = "$(bun -p "(await Bun.file('client/idl/coin_draw.json').json()).address")"
    solana -u devnet -k "${DEMO_PAYER:?Set DEMO_PAYER in .env}" program deploy target/deploy/coin_draw.so --program-id "$DEMO_NFT_PROGRAM_KEY" --upgrade-authority "$DEMO_PAYER" --buffer "${DEMO_NFT_BUFFER:?Set DEMO_NFT_BUFFER in .env}" --with-compute-unit-price 20000 --max-sign-attempts 30

draw-devnet-nft request_id:
    bun scripts/draw-nft.ts "$1"

setup-paid-devnet quote_signer treasury:
    bun scripts/paid-devnet.ts setup "$1" "$2"

deploy-devnet-inventory:
    test "$(solana -u devnet genesis-hash)" = "$(bun -p "(await Bun.file('client/clusters.json').json()).devnet.genesisHash")"
    test "$(solana-keygen pubkey "${INVENTORY_PROGRAM_KEY:?Set INVENTORY_PROGRAM_KEY}")" = "$(bun -p "(await Bun.file('client/idl/inventory_draw.json').json()).address")"
    solana -u devnet -k "${DEMO_PAYER:?Set DEMO_PAYER}" program deploy target/deploy/inventory_draw.so --program-id "$INVENTORY_PROGRAM_KEY" --upgrade-authority "$DEMO_PAYER" --buffer "${INVENTORY_BUFFER:?Set INVENTORY_BUFFER}" --with-compute-unit-price 20000 --max-sign-attempts 30 --output json

seed-devnet-inventory:
    bun scripts/inventory-devnet.ts seed

verify-devnet-inventory:
    bun scripts/inventory-devnet.ts verify


quality:
    bun install --frozen-lockfile --ignore-scripts
    bun run check
    bun test indexer
    cargo clippy --workspace --all-targets --locked -- -D warnings
    cargo clippy --manifest-path legacy/gacha-v1/Cargo.toml --all-targets --locked -- -D warnings

verify: quality check check-nft
