#!/usr/bin/env bash
# Run one harness and print every detail. The output can point at a program defect, so in this public
# repository only check-proofs.sh may call it from a workflow.
# With assertions as the second argument, the program is mutated and each of them must fail.
# Exit status: 0 as expected, 10 not as expected, 124 stopped at the time limit, any other no result.
set -euo pipefail

if (( $# < 1 || $# > 2 )); then
  echo "Usage: $0 <fully qualified harness> [expected failed assertions joined by |]" >&2
  exit 2
fi

report=$(mktemp)
trap 'rm -f -- "$report"' EXIT
limit=${GACHA_PROOF_LIMIT:-20m}
# A runner has 16 GiB. One that runs out loses its job, its log and the harnesses that were left.
# Within 13 GiB, CBMC reports that it is out of memory, and this harness alone has no result.
ulimit -v $((13 * 1024 * 1024))
lock_digest=$(sha256sum Cargo.lock)
export CARGO_NET_OFFLINE=true
export CARGO_TERM_COLOR=never
status=0
timeout --kill-after=15s "$limit" cargo kani --verbose -Z stubbing -Z export-json -p gacha --lib \
  --exact --harness "$1" --export-json "$report" || status=$?
if (( status == 124 || status == 137 )); then
  echo "TIME LIMIT: $1 did not finish within $limit. Nothing is proved." >&2
  exit 124
fi
if [[ $(sha256sum Cargo.lock) != "$lock_digest" ]]; then
  echo "NO RESULT: Kani changed Cargo.lock." >&2
  exit 3
fi
if ! jq -e --arg harness "$1" '
  .schema_version == "0.1.0" and .tools.kani == "0.69.0" and .run_state == "COMPLETE"
  and (.harnesses | length == 1)
  and (.harnesses[0] | .name == $harness and .outcome.kind == "COMPLETED")
' "$report" >/dev/null; then
  echo "NO RESULT: Kani did not build or finish $1 (exit status $status)." >&2
  exit 3
fi

if ! jq -e --arg expected "${2:-}" --argjson status "$status" '
  .harnesses[0] |
  if $expected == "" then
    $status == 0 and .outcome.verdict == "SUCCESS"
    and .checks.success > 0
    and .covers.total > 0
    and .covers.total == (.covers.satisfied | length)
  else
    .failed_properties as $failed
    | $status != 0 and .outcome.verdict == "FAILURE"
    and all($expected | split("|")[]; . as $assertion |
      any($failed[];
        .class == "assertion" and .status == "FAILURE" and .description == $assertion))
  end
' "$report" >/dev/null; then
  if [[ -n ${2:-} ]]; then
    echo "MISSED: $1 did not fail every assertion in: $2" >&2
  else
    echo "FAILED: an assertion or a cover of $1 does not hold." >&2
  fi
  exit 10
fi
