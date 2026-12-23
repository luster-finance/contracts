#!/usr/bin/env bash
# Measure one condition of the 96-slot deadline on a fresh validator. Needs `just build` first.
set -euo pipefail
condition=${1:?Use a condition name of scripts/settlement-slots.ts}
output=${2:-.demo/settlement-slots}
# Every attempt leaves a result, also one that stops before its first purchase.
bun scripts/measure-settlement.ts begin "$condition" "$output"
bash scripts/require-agave.sh
ticks=$(bun scripts/measure-settlement.ts ticks "$condition")
bash scripts/test-fixtures.sh
# Only this condition separates the cores. The settler keeps sharing its cores with the whole load.
validator_run=()
settler_run=()
if [[ "$condition" == load ]]; then
  cores=$(nproc)
  if ((cores < 4)); then echo "The load condition needs four cores, and this machine has $cores" >&2; exit 1; fi
  VALIDATOR_CORES=$(seq -s, 0 $((cores / 2 - 1)))
  SETTLER_CORES=$(seq -s, $((cores / 2)) $((cores - 1)))
  export VALIDATOR_CORES SETTLER_CORES
  validator_run=(taskset -c "$VALIDATOR_CORES")
  settler_run=(taskset -c "$SETTLER_CORES")
  echo "cores=$cores validator=$VALIDATOR_CORES settler=$SETTLER_CORES"
fi
scratch=$(mktemp -d)
pid=
cleanup() {
  local status=$?
  if [[ $status -ne 0 && -f "$scratch/validator.log" ]]; then
    tail -n 40 "$scratch/validator.log" >&2
    if [[ -f "$scratch/ledger/validator.log" ]]; then tail -n 60 "$scratch/ledger/validator.log" >&2; fi
  fi
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  rm -rf "$scratch"
}
trap cleanup EXIT
port=${DEMO_NFT_LOCAL_PORT:-19899}
rpc="http://127.0.0.1:$port"
solana-keygen new --no-bip39-passphrase --silent -o "$scratch/payer.json" >/dev/null
payer=$(solana-keygen pubkey "$scratch/payer.json")
payments=$(bun -p "(await Bun.file('client/idl/payments.json').json()).address")
gacha=$(bun -p "(await Bun.file('client/idl/gacha.json').json()).address")
${validator_run[@]+"${validator_run[@]}"} solana-test-validator --quiet --ticks-per-slot "$ticks" --gossip-port "$((port+3))" --dynamic-port-range "$((port+4))-$((port+54))" \
  --bind-address 127.0.0.1 --ledger "$scratch/ledger" --rpc-port "$port" --faucet-port "$((port+2))" --mint "$payer" \
  --upgradeable-program "$payments" target/deploy/payments.so "$payer" \
  --upgradeable-program "$gacha" target/deploy/gacha.so "$payer" \
  --bpf-program CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d .demo/nft/core-release.so >"$scratch/validator.log" 2>&1 &
pid=$!
ready=false
for ((i=0; i<60; i++)); do
  if ! kill -0 "$pid" 2>/dev/null; then cat "$scratch/validator.log"; exit 1; fi
  if [[ $(solana -u "$rpc" slot --commitment finalized 2>/dev/null) -ge 1 ]]; then ready=true; break; fi
  sleep 1
done
if [[ "$ready" != true ]]; then cat "$scratch/validator.log"; exit 1; fi
bun scripts/wait-programs.ts "$rpc" "$scratch/payer.json" "$payments" "$gacha" CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d
ANCHOR_PROVIDER_URL="$rpc" ANCHOR_WALLET="$scratch/payer.json" ${settler_run[@]+"${settler_run[@]}"} bun scripts/measure-settlement.ts run "$condition" "$output"
