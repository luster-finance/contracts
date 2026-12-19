#!/usr/bin/env bash
set -euo pipefail

git merge-base --is-ancestor d81f83bb284a68470634839209ef91dda8829608 HEAD
printf 'Execution commit %s\n' "$(git rev-parse HEAD)"
printf 'Execution commit `%s`\n' "$(git rev-parse HEAD)" >> "$GITHUB_STEP_SUMMARY"
sha256sum -c <<'SUMS'
17618365f92834b4cd306a5decff2a3ae84752f707630cf14ee034d7e37fde2a  bun.lock
812dd556d845aa0c140e5c92d0bbeb6364717d70b2826b84e80408521adb49d0  Cargo.lock
1760f3f8a582b407f89e1b455a534488d8e49d44c96f50146bdc496b675166b6  tests/integration/Cargo.lock
SUMS

tools="$RUNNER_TEMP/item379-tools"
mkdir -p "$tools"
download() {
  local url=$1 path=$2 digest=$3
  curl -fsSL --retry 3 --max-time 300 "$url" -o "$path"
  printf '%s  %s\n' "$digest" "$path" | sha256sum -c -
}
download https://github.com/anza-xyz/agave/releases/download/v4.4.2/solana-release-x86_64-unknown-linux-gnu.tar.bz2 \
  "$tools/agave.tar.bz2" 165d29fa81f8a0bce57c647124e38b3e0f1a03fedbb29c2d197df1a780467b1b
tar -xjf "$tools/agave.tar.bz2" -C "$tools"
download https://github.com/oven-sh/bun/releases/download/bun-v1.4.4/bun-linux-x64-baseline.zip \
  "$tools/bun.zip" e0446eb55995772eb9894bebae9a6be368d985a8b9271ee124486f9946eedd76
unzip -q "$tools/bun.zip" -d "$tools"
download https://github.com/anza-xyz/platform-tools/releases/download/v1.57/platform-tools-linux-x86_64.tar.bz2 \
  "$tools/platform-tools.tar.bz2" b0f7af104adf726fff2a6a09ea2eb2f2d2965c92295f4d7388c08d140e0c2b00
platform="$tools/platform/v1.57/platform-tools"
mkdir -p "$platform"
tar -xjf "$tools/platform-tools.tar.bz2" -C "$platform"
rm "$tools/agave.tar.bz2" "$tools/platform-tools.tar.bz2" "$tools/bun.zip"

export SOLANA_PLATFORM_TOOLS_DIR="$tools/platform"
export PATH="$tools/solana-release/bin:$tools/bun-linux-x64-baseline:$PATH"
printf '%s\n' "$tools/solana-release/bin" "$tools/bun-linux-x64-baseline" >> "$GITHUB_PATH"
solana-test-validator --version
cargo-build-sbf --version
"$platform/rust/bin/rustc" --version
rustup toolchain install 1.98.0 --profile minimal
export RUSTUP_TOOLCHAIN=1.98.0
rustc --version
bun --version
bun install --frozen-lockfile --ignore-scripts
bash scripts/test-fixtures.sh core

for program in gacha payments; do
  cargo build-sbf -j 4 --arch v3 --tools-version v1.57 \
    --manifest-path "programs/$program/Cargo.toml" --sbf-out-dir "$PWD/target/deploy" -- --locked
done
sha256sum target/deploy/gacha.so target/deploy/payments.so .demo/nft/core-release.so
bun build --target=bun tests/e2e/item379-relayer.ts --outdir "$tools/test-entry"
export CARGO_BUILD_JOBS=4 CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
cargo +1.98.0 test --locked --manifest-path tests/integration/Cargo.toml --test localnet --no-run
