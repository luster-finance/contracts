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
