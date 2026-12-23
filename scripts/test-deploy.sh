#!/usr/bin/env bash
# Exercise the Devnet deployment, the pool and the key registration on a local validator with throwaway keys.
set -euo pipefail
test -f target/deploy/gacha.so
test "$(solana --version | cut -d' ' -f2)" = 4.4.2
bash scripts/test-fixtures.sh
scratch=$(mktemp -d)
pid=
cleanup() {
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  rm -rf "$scratch"
}
trap cleanup EXIT
mkdir -m 700 "$scratch/keys"
port=${DEPLOY_TEST_PORT:-19799}
rpc="http://127.0.0.1:$port"
# The key exists only in this process and its children, as PRIVATE_KEY does for an operator.
PRIVATE_KEY=$(bun --env-file=/dev/null -p "(await import('bs58')).default.encode((await import('@solana/web3.js')).Keypair.generate().secretKey)")
export PRIVATE_KEY
payer=$(bun --env-file=/dev/null -p "(await import('./scripts/devnet-payer.ts')).devnetPayer({ PRIVATE_KEY: process.env.PRIVATE_KEY }).publicKey.toBase58()")
# The pool belongs to the program ID in the build, so that program is loaded with an interim authority.
solana-keygen new --no-bip39-passphrase --silent -o "$scratch/interim.json" >/dev/null
gacha=$(bun --env-file=/dev/null -p "(await Bun.file('client/idl/gacha.json').json()).address")
env -u PRIVATE_KEY solana-test-validator --quiet --bind-address 127.0.0.1 --ledger "$scratch/ledger" \
  --rpc-port "$port" --faucet-port "$((port+2))" --gossip-port "$((port+3))" \
  --dynamic-port-range "$((port+4))-$((port+54))" --mint "$payer" \
  --upgradeable-program "$gacha" target/deploy/gacha.so "$(solana-keygen pubkey "$scratch/interim.json")" \
  --bpf-program CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d .demo/nft/core-release.so >"$scratch/validator.log" 2>&1 &
pid=$!
ready=false
for ((i=0; i<60; i++)); do
  if ! kill -0 "$pid" 2>/dev/null; then cat "$scratch/validator.log"; exit 1; fi
  if [[ $(solana -u "$rpc" slot --commitment finalized 2>/dev/null) -ge 1 ]]; then ready=true; break; fi
  sleep 1
done
if [[ "$ready" != true ]]; then tail -50 "$scratch/ledger/validator.log"; exit 1; fi
unset DEMO_PAYER
export DEPLOY_TEST_RPC="$rpc"
POOL_TEST_AUTHORITY="$scratch/interim.json" bun --env-file=/dev/null tests/e2e/gacha-pool.ts
bun --env-file=/dev/null tests/e2e/enroll-ecvrf.ts
DEPLOY_TEST_DIR="$scratch/keys" bun --env-file=/dev/null tests/e2e/deploy-gacha.ts
