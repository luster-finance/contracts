set dotenv-load
set positional-arguments

build:
    anchor build --ignore-keys --arch v3 --tools-version v1.57
    cmp target/idl/marketplace.json client/idl/marketplace.json
    cmp target/types/marketplace.ts client/types/marketplace.ts
    cmp target/idl/payments.json client/idl/payments.json
    cmp target/idl/gacha.json client/idl/gacha.json
    cmp target/types/payments.ts client/types/payments.ts
    cmp target/types/gacha.ts client/types/gacha.ts
    # Web localnet reads this path until it adopts gacha.so.
    ln -sfn gacha.so target/deploy/inventory_draw.so

test-unit:
    cargo fmt --all --check
    bun install --frozen-lockfile --ignore-scripts
    bun test tests/unit
    cargo test --workspace --locked

test-integration: build
    bash scripts/test-fixtures.sh core
    cargo build-sbf --arch v3 --tools-version v1.57 --manifest-path tests/fixtures/vrf-callback/Cargo.toml --sbf-out-dir "$PWD/target/deploy" -- --locked
    cd tests/integration && cargo test --locked --test contracts -- --list | grep -Fx 'magic_deadline_controls_refund_and_preserves_an_accepted_win: test'
    cd tests/integration && cargo test --locked --test contracts -- --nocapture

test-e2e: build
    bun install --frozen-lockfile --ignore-scripts
    bash scripts/test-validator.sh

check: test-unit test-integration test-e2e

deploy-devnet-payments:
    test "$(solana -u devnet genesis-hash)" = "$(bun -p "(await Bun.file('client/clusters.json').json()).devnet.genesisHash")"
    test "$(solana-keygen pubkey "${PAYMENTS_PROGRAM_KEY:?Set PAYMENTS_PROGRAM_KEY in .env}")" = "$(bun -p "(await Bun.file('client/idl/payments.json').json()).address")"
    solana -u devnet -k "${DEMO_PAYER:?Set DEMO_PAYER in .env}" program deploy target/deploy/payments.so --program-id "$PAYMENTS_PROGRAM_KEY" --upgrade-authority "$DEMO_PAYER" --buffer "${PAYMENTS_BUFFER:?Set PAYMENTS_BUFFER in .env}" --with-compute-unit-price 20000 --max-sign-attempts 30

setup-paid-devnet quote_signer treasury:
    bun scripts/paid-devnet.ts setup "$1" "$2"

seed-devnet-inventory:
    bun scripts/gacha-devnet.ts seed

verify-devnet-inventory:
    bun scripts/gacha-devnet.ts verify


quality:
    bun install --frozen-lockfile --ignore-scripts
    bun run check
    bun test indexer scripts/*.test.ts
    cargo clippy --workspace --all-targets --locked -- -D warnings
    cd tests/integration && cargo fmt --check && cargo clippy --all-targets --locked -- -D warnings
    cargo fmt --manifest-path tests/fixtures/vrf-callback/Cargo.toml --check

verify: quality check
