#!/usr/bin/env bash
set -euo pipefail
base=e5b0fff735932bdb8ac01334d2bc3cddf745b303
gacha_base=e34ccc3e285f4d73846e8ebdb91c1693af1a4321
upstream=cacbdd8213727fbf1747a52bb394a32f5f881e4d
fixtures="$PWD/.demo/vrf"
mkdir -p "$fixtures/pr18"
git archive "$base" | tar -x -C "$fixtures/pr18"
cargo build-sbf --arch v3 --tools-version v1.57 --manifest-path "$fixtures/pr18/programs/inventory-draw/Cargo.toml" --sbf-out-dir "$fixtures/pr18" -- --locked
mkdir -p "$fixtures/pr20"
git archive "$gacha_base" | tar -x -C "$fixtures/pr20"
cargo build-sbf --arch v3 --tools-version v1.57 --manifest-path "$fixtures/pr20/programs/gacha/Cargo.toml" --sbf-out-dir "$fixtures/pr20" -- --locked
source_dir="$fixtures/$upstream"
# The pre-push hook exports the contracts worktree's Git directory and index.
# All Git operations below belong to the independent upstream checkout.
for variable in $(git rev-parse --local-env-vars); do unset "$variable"; done
if [[ ! -d "$source_dir/.git" ]]; then
  git init -q "$source_dir"
fi
if ! git -C "$source_dir" cat-file -e "$upstream^{commit}" 2>/dev/null; then
  git -C "$source_dir" fetch --depth 1 https://github.com/magicblock-labs/solana-vrf.git "$upstream"
fi
git -C "$source_dir" checkout -q --detach "$upstream"
test "$(git -C "$source_dir" rev-parse HEAD)" = "$upstream"
git -C "$source_dir" diff --exit-code HEAD
(cd "$source_dir" && cargo build-sbf --arch v3 --tools-version v1.57 --manifest-path program/Cargo.toml -- --locked)
(cd "$source_dir" && CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0 cargo +1.98.0 build --locked --target-dir "$fixtures/oracle" -p vrf-cli -p vrf-oracle)
