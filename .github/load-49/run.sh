#!/usr/bin/env bash
# Repeat test files while busy loops keep the CPU full. Usage: run.sh <busy loops per core> <runs> <test arguments...>
set -uo pipefail
per_core=$1 runs=$2
shift 2
cores=$(nproc)
out=${RESULTS:?}
command=(bun test)
# "0.4 0.03" pauses the tests for 0.4 seconds after every 0.03 seconds.
read -ra pauses <<<"${PAUSES:-}"
[[ ${#pauses[@]} -eq 0 ]] || command=(bash "$(dirname "$0")/pauses.sh" "${pauses[@]}")
mkdir -p "$out"

# One second of work on an idle core, so the slowdown under load is a measured number.
probe() { bun -e 'const t = performance.now(); let x = 0; for (let i = 0; i < 1.2e9; i++) x = (x + i) | 0; console.log(Math.round(performance.now() - t))'; }
load() { cut -d' ' -f1-4 /proc/loadavg; }

echo "cores $cores, busy loops $((per_core * cores)), subject $(git rev-parse HEAD)"
echo "probe without load: $(probe) ms, $(probe) ms"
busy=()
for ((i = 0; i < per_core * cores; i++)); do
  (while :; do :; done) &
  busy+=($!)
done
trap 'kill "${busy[@]}" 2>/dev/null' EXIT
# The load average is a moving mean, so it needs a while to show the load.
[[ $per_core -eq 0 ]] || sleep 60
echo "probe under load: $(probe) ms, load $(load)"

passed=0
for ((run = 1; run <= runs; run++)); do
  before=$(load) from=$(date +%s%N)
  /usr/bin/time -f '%U %S' -o "$out/time" "${command[@]}" "$@" >"$out/$run.log" 2>&1
  code=$?
  wall=$((($(date +%s%N) - from) / 1000000))
  [[ $code -ne 0 ]] || passed=$((passed + 1))
  echo "=== run $run: exit $code, wall $wall ms, CPU (user system) $(tail -1 "$out/time") s, load before $before, after $(load)"
  # Each test with its time, and the whole reason of a failure.
  if [[ $code -eq 0 ]]; then grep -E '^\((pass|fail)\)|^ *[0-9]+ (pass|fail)' "$out/$run.log"; else cat "$out/$run.log"; fi
done
echo "RESULT: $passed of $runs runs passed: bun test $*"
[[ $passed -eq $runs ]]
