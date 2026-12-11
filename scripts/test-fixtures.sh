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
if [[ "${1:-all}" == core ]]; then exit 0; fi
orao="$cache/orao.so"
if [[ ! -f "$orao" ]]; then
  solana -u devnet program dump VRFzZoJdhFWL8rkvu87LpKM3RbcVezpMEc6X5GVDr7y "$orao.tmp"
  mv "$orao.tmp" "$orao"
fi
echo "fe879afa2f899ad0fa2efbc876bccfea0529d89df4c1d46963292f9e05675330  $orao" | shasum -a 256 -c -
