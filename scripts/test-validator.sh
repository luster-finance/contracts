#!/usr/bin/env bash
set -euo pipefail
if [[ $# == 0 ]]; then
  bash scripts/vrf-fixtures.sh
  bash "$0" orao
  bash "$0" magic
  exec bash "$0" ecvrf
fi
case "$1" in
  orao) suite=orao_upgrade_and_fifo_transactions ;;
  magic) suite=magicblock_purchases_outage_recovery_and_buyback ;;
  ecvrf) suite=ecvrf_purchases_proof_delivery_and_refunds ;;
  *) exit 2 ;;
esac
shasum -a 256 -c tests/fixtures/web/SHA256SUMS
bash scripts/test-fixtures.sh
core=.demo/nft/core-release.so
orao=.demo/nft/orao.so
scratch=$(mktemp -d)
pid=
indexer_pid=
cleanup() {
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
gacha_image=.demo/vrf/pr18/inventory_draw.so
if [[ "$1" == ecvrf ]]; then gacha_image=target/deploy/gacha.so; fi
if [[ "$1" == magic ]]; then gacha_image=.demo/vrf/pr20/gacha.so; fi
gacha_id=$(bun -p "(await Bun.file('client/idl/gacha.json').json()).address")
solana-test-validator --quiet --gossip-port "$((port+3))" --dynamic-port-range "$((port+4))-$((port+54))" --bind-address 127.0.0.1 --ledger "$scratch/ledger" --rpc-port "$port" --faucet-port "$((port+2))" \
  --mint "$payer" --upgradeable-program "$program" target/deploy/payments.so "$payer" \
  --upgradeable-program "$gacha_id" "$gacha_image" "$payer" \
  --upgradeable-program 3cRDTSe3vLkKkGvfG9Rid8cTsPh5kFT6JzAaYCGgH6m4 target/deploy/marketplace.so "$payer" \
  --upgradeable-program Vrf1RNUjXmQGjmQrQLvJHs9SNkvDJEsRVFPkfSQUwGz .demo/vrf/cacbdd8213727fbf1747a52bb394a32f5f881e4d/target/deploy/solana_vrf_program.so "$payer" \
  --bpf-program VRFzZoJdhFWL8rkvu87LpKM3RbcVezpMEc6X5GVDr7y "$orao" \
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
if [[ "$1" == orao ]]; then
  bun tests/e2e/run.ts || { tail -50 "$scratch/index.log"; exit 1; }
fi
if ! (cd tests/integration && cargo test --locked --test localnet "$suite" -- --ignored --exact --nocapture) | tee "$scratch/test.log"; then
  tail -50 "$scratch/index.log"
  rg -i 'ELF|verification failed|unsupported program|failed to load' "$scratch/ledger/validator.log" | tail -15 || true
  exit 1
fi
grep -Fq "E2E PASS $suite:" "$scratch/test.log"

if [[ "$1" != orao ]]; then
  bun scripts/measure-vrf-costs.ts --test-log "$scratch/test.log"
fi
