#!/usr/bin/env bash
set -euo pipefail
scratch=$(mktemp -d)
validator_pid=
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
solana-test-validator --quiet --ledger "$scratch/ledger" --rpc-port 18899 --faucet-port 18901 \
  --mint "$(solana-keygen pubkey "$scratch/payer.json")" --bpf-program "$program" target/deploy/luster_gacha.so \
  >"$scratch/validator.log" 2>&1 &
validator_pid=$!
for ((i=0; i<60; i++)); do
  if ! kill -0 "$validator_pid" 2>/dev/null; then cat "$scratch/validator.log"; exit 1; fi
  if solana --url http://127.0.0.1:18899 balance "$(solana-keygen pubkey "$scratch/payer.json")" | grep -Eq '^[1-9]'; then break; fi
  sleep 1
done
bun scripts/draw.mjs local "$scratch/payer.json"
bun scripts/check-inventory.mjs "$scratch/payer.json"
