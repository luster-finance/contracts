#!/usr/bin/env bash
# The programs use SBPF version 3. An older validator starts with them and then answers "Program is not
# deployed" to every call.
set -euo pipefail
required=4.4.2
for tool in solana solana-test-validator; do
  version=$("$tool" --version | awk '{print $2}')
  if [[ "$version" != "$required" ]]; then
    echo "$tool is $version at $(command -v "$tool"), and the local validator needs $required" >&2
    exit 1
  fi
done
