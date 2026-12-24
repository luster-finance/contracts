set dotenv-load
set positional-arguments

build:
    bash scripts/build-sbf.sh anchor build --ignore-keys --arch v3 --tools-version v1.57
    cmp target/idl/marketplace.json client/idl/marketplace.json
    cmp target/types/marketplace.ts client/types/marketplace.ts
    cmp target/idl/payments.json client/idl/payments.json
    cmp target/idl/gacha.json client/idl/gacha.json
    cmp target/types/payments.ts client/types/payments.ts
    cmp target/types/gacha.ts client/types/gacha.ts
    # Web localnet reads this path until it adopts gacha.so.
    ln -sfn gacha.so target/deploy/inventory_draw.so

# Keep the normal build and its IDL available for SDK generation and deployment checks.
build-gacha-recovery:
    bash scripts/build-sbf.sh cargo build-sbf --manifest-path programs/gacha/Cargo.toml --arch v3 --tools-version v1.57 --sbf-out-dir target/gacha-recovery --no-default-features
    mkdir -p target/deploy
    cp target/gacha-recovery/gacha.so target/deploy/gacha-recovery.so

test-unit:
    cargo fmt --all --check
    bun install --frozen-lockfile --ignore-scripts
    bun test tests/unit
    cargo test --workspace --locked

test-integration: build
    bash scripts/test-fixtures.sh
    cd tests/integration && cargo test --locked --test contracts -- --nocapture

test-e2e: build
    bun install --frozen-lockfile --ignore-scripts
    bash scripts/test-validator.sh

# Start a validator with the recovery build. The upgrade rehearsal also needs the previous ELF.
test-gacha-recovery: build build-gacha-recovery
    bun install --frozen-lockfile --ignore-scripts
    bash scripts/test-validator.sh --recovery-build

test-gacha-upgrade previous: build build-gacha-recovery
    bun install --frozen-lockfile --ignore-scripts
    bash scripts/test-validator.sh "$(realpath {{quote(previous)}})"

# The validator tests need this version, and a wrong one would fail only after the build.
agave:
    bash scripts/require-agave.sh

check: agave test-unit verify-programs

deploy-devnet-payments:
    test "$(solana -u devnet genesis-hash)" = "$(bun -p "(await Bun.file('client/clusters.json').json()).devnet.genesisHash")"
    test "$(solana-keygen pubkey "${PAYMENTS_PROGRAM_KEY:?Set PAYMENTS_PROGRAM_KEY in .env}")" = "$(bun -p "(await Bun.file('client/idl/payments.json').json()).address")"
    solana -u devnet -k "${DEMO_PAYER:?Set DEMO_PAYER in .env}" program deploy target/deploy/payments.so --program-id "$PAYMENTS_PROGRAM_KEY" --upgrade-authority "$DEMO_PAYER" --buffer "${PAYMENTS_BUFFER:?Set PAYMENTS_BUFFER in .env}" --with-compute-unit-price 20000 --max-sign-attempts 30

# Exercise the deployment, the pool and the registration with throwaway keys. Use --no-dotenv in a clone with .env.
test-deploy: build
    bash scripts/test-deploy.sh

setup-paid-devnet quote_signer treasury:
    bun scripts/paid-devnet.ts setup "$1" "$2"

verify-devnet-inventory:
    bun scripts/gacha-devnet.ts verify


quality:
    bun install --frozen-lockfile --ignore-scripts
    bun run check
    bun test indexer scripts/*.test.ts settler/*.test.ts
    bun run test:settler
    cargo clippy --workspace --all-targets --locked -- -D warnings
    cd tests/integration && cargo fmt --check && cargo clippy --all-targets --locked -- -D warnings

# CI runs these two at the same time. Only the second one needs Agave, Anchor and an SBF build.
verify-host: quality test-unit

verify-programs: agave test-integration test-e2e test-gacha-recovery

verify: agave verify-host verify-programs
