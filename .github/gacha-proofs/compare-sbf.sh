#!/usr/bin/env bash
set -euo pipefail

if (( $# != 2 )); then
  echo "Usage: $0 <base commit> <head commit>" >&2
  exit 2
fi

base=$(git rev-parse --verify "$1^{commit}")
head=$(git rev-parse --verify "$2^{commit}")
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT

build() {
  local commit=$1
  local label=$2
  shift 2
  rm -rf -- "$scratch/source" "$scratch/target"
  mkdir "$scratch/source"
  git archive "$commit" | tar -xf - -C "$scratch/source"
  (
    cd "$scratch/source"
    CARGO_TARGET_DIR="$scratch/target" bash scripts/build-sbf.sh cargo build-sbf \
      --manifest-path programs/gacha/Cargo.toml --arch v3 --tools-version v1.57 \
      --sbf-out-dir "$scratch/$label" "$@"
  )
}

digest() {
  sha256sum "$scratch/$1/gacha.so" | cut -d ' ' -f 1
}

# compare <build name> [cargo options]
compare() {
  local kind=$1
  shift
  build "$base" base "$@"
  build "$head" head "$@"
  printf '%s build\nBase %s gacha.so SHA-256 %s\nHead %s gacha.so SHA-256 %s\n' \
    "$kind" "$base" "$(digest base)" "$head" "$(digest head)"
  if [[ $(digest base) == "$(digest head)" ]]; then
    echo "The $kind binary is byte-identical"
    return
  fi
  build "$base" base-repeat "$@"
  printf 'Second base %s gacha.so SHA-256 %s\n' "$base" "$(digest base-repeat)"
  if [[ $(digest base) != "$(digest base-repeat)" ]]; then
    echo "Two builds of the base produced different $kind binaries" >&2
  else
    echo "The head $kind binary differs from the reproducible base" >&2
  fi
  different=1
}

different=0
compare default
# The same options as the build-gacha-recovery recipe.
compare recovery --no-default-features
exit "$different"
