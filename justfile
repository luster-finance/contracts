build:
    cargo build-sbf --arch v3 --tools-version v1.57 -- --locked

check: build
    cargo fmt --check
    cargo test --locked
    bun install --frozen-lockfile
    bash scripts/test-validator.sh

draw cluster keypair:
    bun scripts/draw.mjs "{{cluster}}" "{{keypair}}"
