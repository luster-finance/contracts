#!/usr/bin/env bash
# Run a program build and fail when a function needs more than one stack frame.
# The compiler prints that error, but cargo build-sbf still writes the ELF and succeeds.
set -euo pipefail
log=$(mktemp)
trap 'rm -f "$log"' EXIT
"$@" 2>&1 | tee "$log"
if grep -Fq 'overflows the maximum allowed frame space' "$log"; then
  echo 'The build has a function over the SBF stack frame limit' >&2
  exit 1
fi
