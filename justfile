set dotenv-load
set positional-arguments

build:
    anchor build --ignore-keys --arch v3 --tools-version v1.57
    cmp target/idl/marketplace.json client/idl/marketplace.json
    cmp target/types/marketplace.ts client/types/marketplace.ts
    cmp target/idl/payments.json client/idl/payments.json
    cmp target/idl/inventory_draw.json client/idl/inventory_draw.json
    cmp target/types/payments.ts client/types/payments.ts
    cmp target/types/inventory_draw.ts client/types/inventory_draw.ts

check: build
    cargo fmt --all --check
    cargo test --workspace --locked
    bun install --frozen-lockfile
    bash scripts/test-validator.sh

deploy-devnet-payments:
    test "$(solana -u devnet genesis-hash)" = "$(bun -p "(await Bun.file('client/clusters.json').json()).devnet.genesisHash")"
    test "$(solana-keygen pubkey "${PAYMENTS_PROGRAM_KEY:?Set PAYMENTS_PROGRAM_KEY in .env}")" = "$(bun -p "(await Bun.file('client/idl/payments.json').json()).address")"
    solana -u devnet -k "${DEMO_PAYER:?Set DEMO_PAYER in .env}" program deploy target/deploy/payments.so --program-id "$PAYMENTS_PROGRAM_KEY" --upgrade-authority "$DEMO_PAYER" --buffer "${PAYMENTS_BUFFER:?Set PAYMENTS_BUFFER in .env}" --with-compute-unit-price 20000 --max-sign-attempts 30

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
    bun test indexer scripts/verify-inventory-draw.test.ts
    cargo clippy --workspace --all-targets --locked -- -D warnings

verify: quality check
