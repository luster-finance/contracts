#!/usr/bin/env bash
set -euo pipefail
root=$(pwd)
cache="$root/.demo/nft"
mkdir -p "$cache"
core="$cache/core-release.so"
if [[ ! -f "$core" ]]; then
  curl -fsSL --retry 3 'https://github.com/metaplex-foundation/mpl-core/releases/download/release/core%400.15.3/mpl_core_program.so' -o "$core.tmp"
  mv "$core.tmp" "$core"
fi
echo "5b4dacdae4af476d3c9d8aa6712883f559ba0e13705f9b244d96d1fd0dd56ce5  $core" | shasum -a 256 -c -
orao="$cache/orao.so"
if [[ ! -f "$orao" ]]; then
  solana -u devnet program dump VRFzZoJdhFWL8rkvu87LpKM3RbcVezpMEc6X5GVDr7y "$orao.tmp"
  mv "$orao.tmp" "$orao"
fi
echo "fe879afa2f899ad0fa2efbc876bccfea0529d89df4c1d46963292f9e05675330  $orao" | shasum -a 256 -c -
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
program=$(bun -p "(await Bun.file('client/idl/coin_draw.json').json()).address")
solana-test-validator --quiet --gossip-port "$((port+3))" --dynamic-port-range "$((port+4))-$((port+54))" --bind-address 127.0.0.1 --ledger "$scratch/ledger" --rpc-port "$port" --faucet-port "$((port+2))" \
  --mint "$payer" --upgradeable-program "$program" target/deploy/coin_draw.so "$payer" \
  --bpf-program "$(bun -p "(await Bun.file('client/idl/coin_nft.json').json()).address")" target/deploy/coin_nft.so \
  --upgradeable-program 23zgpnQBPdeDgmb4dukJE9zouBhx2JWpVzaEq6TNdUzf target/deploy/inventory_draw.so "$payer" \
  --upgradeable-program 3cRDTSe3vLkKkGvfG9Rid8cTsPh5kFT6JzAaYCGgH6m4 target/deploy/marketplace.so "$payer" \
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
export INDEXER_TEST_URL="http://127.0.0.1:$((port+60))"
INDEXER_PORT="$((port+60))" INDEXER_RPC_URL="$rpc" INDEXER_GENESIS="$(solana -u "$rpc" genesis-hash)" \
  INDEXER_START_SLOT=1 INDEXER_DB="$scratch/index.sqlite" bun indexer/main.ts >"$scratch/index.log" 2>&1 &
indexer_pid=$!
for ((i=0; i<30; i++)); do
  if curl -fs "$INDEXER_TEST_URL/v1/health" >/dev/null; then break; fi
  if ! kill -0 "$indexer_pid" 2>/dev/null; then cat "$scratch/index.log"; exit 1; fi
  sleep 1
done
if ! curl -fs "$INDEXER_TEST_URL/v1/health" >/dev/null; then cat "$scratch/index.log"; exit 1; fi
anchor test --provider.cluster "$rpc" --provider.wallet "$scratch/payer.json" --skip-build --skip-local-validator --skip-deploy || { tail -50 "$scratch/index.log"; exit 1; }
