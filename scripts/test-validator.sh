#!/usr/bin/env bash
set -euo pipefail
bash scripts/require-agave.sh
suite=ecvrf_purchases_proof_delivery_and_refunds
shasum -a 256 -c tests/fixtures/web/SHA256SUMS
bash scripts/test-fixtures.sh
cargo build-sbf --manifest-path tests/fixtures/gacha-cpi/Cargo.toml --arch v3 --tools-version v1.57 --sbf-out-dir target/fixtures -- --locked
core=.demo/nft/core-release.so
scratch=$(mktemp -d)
pid=
indexer_pid=
cleanup() {
  local status=$?
  # The log is deleted with the ledger, and a failure can come from the validator.
  if [[ $status -ne 0 && -f "$scratch/validator.log" ]]; then
    tail -n 40 "$scratch/validator.log" >&2
    if [[ -f "$scratch/ledger/validator.log" ]]; then tail -n 60 "$scratch/ledger/validator.log" >&2; fi
  fi
  if [[ -n "$indexer_pid" ]]; then kill "$indexer_pid" 2>/dev/null || true; wait "$indexer_pid" 2>/dev/null || true; fi
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  rm -rf "$scratch"
}
trap cleanup EXIT
port=${DEMO_NFT_LOCAL_PORT:-19899}
rpc="http://127.0.0.1:$port"
solana-keygen new --no-bip39-passphrase --silent -o "$scratch/payer.json" >/dev/null
payer=$(solana-keygen pubkey "$scratch/payer.json")
program=$(bun -p "(await Bun.file('client/idl/payments.json').json()).address")
gacha_id=$(bun -p "(await Bun.file('client/idl/gacha.json').json()).address")
solana-test-validator --quiet --gossip-port "$((port+3))" --dynamic-port-range "$((port+4))-$((port+54))" --bind-address 127.0.0.1 --ledger "$scratch/ledger" --rpc-port "$port" --faucet-port "$((port+2))" \
  --mint "$payer" --upgradeable-program "$program" target/deploy/payments.so "$payer" \
  --upgradeable-program "$gacha_id" target/deploy/gacha.so "$payer" \
  --upgradeable-program 3cRDTSe3vLkKkGvfG9Rid8cTsPh5kFT6JzAaYCGgH6m4 target/deploy/marketplace.so "$payer" \
  --bpf-program 29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2 target/fixtures/gacha_cpi_fixture.so \
  --bpf-program CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d "$core" >"$scratch/validator.log" 2>&1 &
pid=$!
ready=false
for ((i=0; i<60; i++)); do
  if ! kill -0 "$pid" 2>/dev/null; then cat "$scratch/validator.log"; tail -50 "$scratch/ledger/validator.log"; exit 1; fi
  if [[ $(solana -u "$rpc" slot --commitment confirmed 2>/dev/null) -ge 2 ]] &&
     solana -u "$rpc" balance "$payer" 2>/dev/null | grep -Eq '^[1-9]'; then ready=true; break; fi
  sleep 1
done
if [[ "$ready" != true ]]; then tail -50 "$scratch/ledger/validator.log"; exit 1; fi
bun scripts/wait-programs.ts "$rpc" "$scratch/payer.json" "$program" "$gacha_id" 3cRDTSe3vLkKkGvfG9Rid8cTsPh5kFT6JzAaYCGgH6m4 CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d
export ANCHOR_PROVIDER_URL="$rpc" ANCHOR_WALLET="$scratch/payer.json"
export INDEXER_TEST_URL="http://127.0.0.1:$((port+60))"
INDEXER_PORT="$((port+60))" INDEXER_RPC_URL="$rpc" INDEXER_GENESIS="$(solana -u "$rpc" genesis-hash)" \
  INDEXER_START_SLOT=1 INDEXER_DB="$scratch/index.sqlite" bun indexer/main.ts >"$scratch/index.log" 2>&1 &
indexer_pid=$!
for ((i=0; i<30; i++)); do
  if curl -fs "$INDEXER_TEST_URL/health" >/dev/null; then break; fi
  if ! kill -0 "$indexer_pid" 2>/dev/null; then cat "$scratch/index.log"; exit 1; fi
  sleep 1
done
if ! curl -fs "$INDEXER_TEST_URL/health" >/dev/null; then cat "$scratch/index.log"; exit 1; fi
bun tests/e2e/run.ts || { tail -50 "$scratch/index.log"; exit 1; }
if ! (cd tests/integration && cargo test --locked --test localnet "$suite" -- --ignored --exact --nocapture) | tee "$scratch/test.log"; then
  tail -50 "$scratch/index.log"
  rg -i 'ELF|verification failed|unsupported program|failed to load' "$scratch/ledger/validator.log" | tail -15 || true
  exit 1
fi
grep -Fq "E2E PASS $suite:" "$scratch/test.log"

bun scripts/measure-vrf-costs.ts --test-log "$scratch/test.log"
