#!/usr/bin/env bash
# Run a program build and fail when a function or its call arguments need more than one stack frame.
# The compiler prints one of two errors, but cargo build-sbf still writes the ELF and succeeds.
set -euo pipefail
log=$(mktemp)
trap 'rm -f "$log"' EXIT
"$@" 2>&1 | tee "$log"
if grep -Fq -e 'overflows the maximum allowed frame space' -e 'overwrites values in the frame' "$log"; then
  echo 'The build has a function over the SBF stack frame limit' >&2
  exit 1
fi
