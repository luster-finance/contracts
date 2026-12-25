#!/usr/bin/env bash
# Run one harness and print every detail. The output can point at a program defect, so in this public
# repository only check-proofs.sh may call it from a workflow.
# With assertions as the second argument, the program is mutated and each of them must fail.
# Exit status: 0 as expected, 10 when a property failed or a mutation passed, 124 stopped at the time
# limit, any other no result.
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
# With --verbose, kani-compiler 0.69.0 can panic while it prints statistics that nothing here needs.
timeout --kill-after=15s "$limit" cargo kani -Z stubbing -Z export-json -p gacha --lib \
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

# `failed` counts only as a failed property. The other classes say that Kani could not check a path.
# CBMC can also stop in the solver, for example without memory. The checks that it did not decide are
# then errors, and Kani calls the whole harness a failure although no property failed.
result=$(jq -r --arg expected "${2:-}" --argjson status "$status" '
  .harnesses[0]
  | [.failed_properties[]
      | select(.class | IN("unwind", "recursion", "unsupported_construct", "missing_definition") | not)
      | select(.description | contains("unwinding assertion") | not)
    ] as $failed
  | ([.checks, .covers | .undetermined, .error, .unknown, .other | length] | add) as $undecided
  | (.outcome.verdict == "SUCCESS" and $status == 0 and $undecided == 0
      and .checks.success > 0) as $passed
  | if $expected != "" then
      if all($expected | split("|")[]; . as $assertion |
        any($failed[]; .class == "assertion" and .description == $assertion)) then "good"
      elif $passed then "missed"
      elif $undecided > 0 then "undecided"
      else "other" end
    elif ($failed | length) > 0 then "failed"
    elif $passed | not then "undecided"
    elif .covers.total > 0 and .covers.total == (.covers.satisfied | length) then "good"
    else "uncovered" end
' "$report")
case $result in
  good) ;;
  failed) echo "FAILED: a property of $1 does not hold." >&2; exit 10 ;;
  missed) echo "MISSED: $1 still holds. Each of these had to fail: $2" >&2; exit 10 ;;
  undecided) echo "NO RESULT: Kani did not decide every check of $1." >&2; exit 3 ;;
  uncovered) echo "NO RESULT: $1 does not reach every case that it must cover." >&2; exit 3 ;;
  *) echo "NO RESULT: $1 failed, but not every assertion in: $2" >&2; exit 3 ;;
esac
