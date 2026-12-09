#!/usr/bin/env bash
set -euo pipefail
scratch=$(mktemp -d)
validator_pid=
export DEMO_LOCAL_PORT=${DEMO_LOCAL_PORT:-18899}
rpc_url="http://127.0.0.1:$DEMO_LOCAL_PORT"
cleanup() {
  if [[ -n "$validator_pid" ]]; then
    kill "$validator_pid" 2>/dev/null || true
    wait "$validator_pid" 2>/dev/null || true
  fi
  rm -rf "$scratch"
}
trap cleanup EXIT
solana-keygen new --no-bip39-passphrase --silent -o "$scratch/payer.json" >/dev/null
program=$(bun -p "(await Bun.file('client/clusters.json').json()).devnet.programId")
solana-test-validator --quiet --ledger "$scratch/ledger" --rpc-port "$DEMO_LOCAL_PORT" --faucet-port "$((DEMO_LOCAL_PORT + 2))" \
  --mint "$(solana-keygen pubkey "$scratch/payer.json")" --bpf-program "$program" target/deploy/luster_gacha.so \
  >"$scratch/validator.log" 2>&1 &
validator_pid=$!
ready=false
for ((i=0; i<60; i++)); do
  if ! kill -0 "$validator_pid" 2>/dev/null; then cat "$scratch/validator.log"; exit 1; fi
  if solana --url "$rpc_url" balance "$(solana-keygen pubkey "$scratch/payer.json")" 2>/dev/null | grep -Eq '^[1-9]'; then
    ready=true
    break
  fi
  sleep 1
done
if [[ "$ready" != true ]]; then cat "$scratch/validator.log"; exit 1; fi
bun scripts/draw.mjs local "$scratch/payer.json"
bun scripts/check-inventory.mjs "$scratch/payer.json"
