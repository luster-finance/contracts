set dotenv-load
set positional-arguments

build:
    cargo build-sbf --arch v3 --tools-version v1.57 -- --locked

check: build
    cargo fmt --check
    cargo test --locked
    bun install --frozen-lockfile
    bash scripts/test-validator.sh

draw *args:
    bun scripts/draw.mjs "$@"

deploy-devnet:
    test "$(solana-keygen pubkey "${DEMO_PROGRAM_KEY:?Set DEMO_PROGRAM_KEY in .env}")" = "$(bun -p "(await Bun.file('client/clusters.json').json()).devnet.programId")"
    solana -u devnet -k "${DEMO_PAYER:?Set DEMO_PAYER in .env}" program deploy target/deploy/luster_gacha.so --program-id "$DEMO_PROGRAM_KEY" --upgrade-authority "$DEMO_PAYER" --buffer "${DEMO_BUFFER:?Set DEMO_BUFFER in .env}" --use-rpc

build-nft:
    cd nft && anchor build --ignore-keys --arch v3 --tools-version v1.57
    cmp nft/target/idl/coin_draw.json client/idl/coin_draw.json
    cmp nft/target/idl/inventory_draw.json client/idl/inventory_draw.json

check-nft: build-nft
    cd nft && cargo fmt --check
    bun install --frozen-lockfile
    bash scripts/test-nft.sh

deploy-devnet-nft:
    test "$(solana -u devnet genesis-hash)" = "$(bun -p "(await Bun.file('client/clusters.json').json()).devnet.genesisHash")"
    test "$(solana-keygen pubkey "${DEMO_NFT_PROGRAM_KEY:?Set DEMO_NFT_PROGRAM_KEY in .env}")" = "$(bun -p "(await Bun.file('client/idl/coin_draw.json').json()).address")"
    solana -u devnet -k "${DEMO_PAYER:?Set DEMO_PAYER in .env}" program deploy nft/target/deploy/coin_draw.so --program-id "$DEMO_NFT_PROGRAM_KEY" --upgrade-authority "$DEMO_PAYER" --buffer "${DEMO_NFT_BUFFER:?Set DEMO_NFT_BUFFER in .env}" --with-compute-unit-price 20000 --max-sign-attempts 30

draw-devnet-nft request_id:
    bun scripts/draw-nft.mjs "$1"

setup-paid-devnet quote_signer treasury:
    bun scripts/paid-devnet.mjs setup "$1" "$2"

deploy-devnet-inventory:
    test "$(solana -u devnet genesis-hash)" = "$(bun -p "(await Bun.file('client/clusters.json').json()).devnet.genesisHash")"
    test "$(solana-keygen pubkey "${INVENTORY_PROGRAM_KEY:?Set INVENTORY_PROGRAM_KEY}")" = "$(bun -p "(await Bun.file('client/idl/inventory_draw.json').json()).address")"
    solana -u devnet -k "${DEMO_PAYER:?Set DEMO_PAYER}" program deploy nft/target/deploy/inventory_draw.so --program-id "$INVENTORY_PROGRAM_KEY" --upgrade-authority "$DEMO_PAYER" --buffer "${INVENTORY_BUFFER:?Set INVENTORY_BUFFER}" --with-compute-unit-price 20000 --max-sign-attempts 30 --output json

seed-devnet-inventory:
    bun scripts/inventory-devnet.mjs seed

verify-devnet-inventory:
    bun scripts/inventory-devnet.mjs verify
