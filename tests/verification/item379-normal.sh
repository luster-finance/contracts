#!/usr/bin/env bash
set -euo pipefail

case "${1:-}" in
  item379_fixed_settle|item379_fixed_refund) scenario=$1 ;;
  *) exit 2 ;;
esac
export CARGO_BUILD_JOBS=4 CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
umask 077
scratch=$(mktemp -d "$RUNNER_TEMP/item379.XXXXXX")
validator_pid=
indexer_pid=
export ITEM379_FINALIZED="$scratch/finalized.jsonl"
export ANCHOR_WALLET="$scratch/payer.json"
export ANCHOR_PROVIDER_URL=http://127.0.0.1:19899
export INDEXER_TEST_URL=http://127.0.0.1:19959
touch "$ITEM379_FINALIZED" "$scratch/test.log"

cleanup() {
  local status=$?
  if [[ -n "$indexer_pid" ]]; then kill "$indexer_pid" 2>/dev/null || true; wait "$indexer_pid" 2>/dev/null || true; fi
  if [[ -n "$validator_pid" ]]; then kill "$validator_pid" 2>/dev/null || true; wait "$validator_pid" 2>/dev/null || true; fi
  python3 - "$scenario" "$status" "$scratch/test.log" "$ITEM379_FINALIZED" <<'PY' >> "$GITHUB_STEP_SUMMARY" || true
import json
import sys

scenario, status, test_log, relayer_log = sys.argv[1:]
rows = []
for path in (test_log, relayer_log):
    with open(path) as handle:
        for line in handle:
            if not line.startswith('{"case":'):
                continue
            try:
                row = json.loads(line)
            except ValueError:
                continue
            if row.get("signature") or row.get("case") == "relayer observation":
                rows.append(row)

signatures = {row["signature"] for row in rows if "signature" in row}
result = "PASS" if status == "0" else "FAIL"
print(f"\n### {scenario}\n\n{result}. Finalized application transactions: {len(signatures)}.\n")
if rows:
    print("```jsonl")
    for row in rows:
        print(json.dumps(row, ensure_ascii=False))
    print("```")
PY
  rm -r -- "$scratch"
}
trap cleanup EXIT
solana-keygen new --no-bip39-passphrase --silent -o "$ANCHOR_WALLET" >/dev/null
payer=$(solana-keygen pubkey "$ANCHOR_WALLET")
payments=$(bun -p "(await Bun.file('client/idl/payments.json').json()).address")
gacha=$(bun -p "(await Bun.file('client/idl/gacha.json').json()).address")
solana-test-validator --quiet --gossip-port 19902 --dynamic-port-range 19903-19953 \
  --bind-address 127.0.0.1 --ledger "$scratch/ledger" --rpc-port 19899 --faucet-port 19901 --mint "$payer" \
  --upgradeable-program "$payments" target/deploy/payments.so "$payer" \
  --upgradeable-program "$gacha" target/deploy/gacha.so "$payer" \
  --bpf-program CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d .demo/nft/core-release.so \
  >"$scratch/validator.log" 2>&1 &
validator_pid=$!
rpc_ready=false
for ((i=0; i<90; i++)); do
  if ! kill -0 "$validator_pid" 2>/dev/null; then break; fi
  slot=$(solana -u "$ANCHOR_PROVIDER_URL" slot --commitment finalized 2>/dev/null || true)
  if [[ "$slot" =~ ^[0-9]+$ && "$slot" -ge 2 ]]; then rpc_ready=true; break; fi
  sleep 1
done
if [[ "$rpc_ready" != true ]]; then
  echo 'Agave loopback validator failed to reach finalized slot 2.'
  grep -Ei "io_uring|panicked|assertion failed|address already in use|error:" \
    "$scratch/validator.log" "$scratch/ledger/validator.log" 2>/dev/null | tail -20 || true
  exit 1
fi
echo "Agave loopback finalized slot $slot"
INDEXER_HOST=127.0.0.1 INDEXER_PORT=19959 INDEXER_RPC_URL="$ANCHOR_PROVIDER_URL" \
  INDEXER_GENESIS="$(solana -u "$ANCHOR_PROVIDER_URL" genesis-hash)" INDEXER_START_SLOT=1 \
  INDEXER_DB="$scratch/index.sqlite" bun indexer/main.ts >"$scratch/indexer.log" 2>&1 &
indexer_pid=$!
for ((i=0; i<45; i++)); do
  if curl -fsS "$INDEXER_TEST_URL/health" >/dev/null; then break; fi
  if ! kill -0 "$indexer_pid" 2>/dev/null; then break; fi
  sleep 1
done
if ! curl -fsS "$INDEXER_TEST_URL/health" >/dev/null; then
  echo 'Local indexer failed its health check.'
  tail -20 "$scratch/indexer.log"
  exit 1
fi

cargo +1.98.0 test --offline --locked --manifest-path tests/integration/Cargo.toml --test localnet \
  "ecvrf::item379::$scenario" -- --ignored --exact --nocapture | tee "$scratch/test.log"
grep -Fq "E2E PASS $scenario:" "$scratch/test.log"
