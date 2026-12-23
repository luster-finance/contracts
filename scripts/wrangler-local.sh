#!/usr/bin/env bash
# Run a command that uses Wrangler without metrics, login state, .env files or writes outside the checkout.
set -euo pipefail
state="$(cd "$(dirname "$0")/.." && pwd)/.demo/wrangler"
mkdir -p "$state/tmp"
# Wrangler derives its log, registry, login and cache paths from these two XDG directories.
export XDG_CONFIG_HOME="$state/config" XDG_CACHE_HOME="$state/cache" TMPDIR="$state/tmp"
export WRANGLER_LOG_PATH="$state/logs" WRANGLER_REGISTRY_PATH="$state/registry" WRANGLER_CACHE_DIR="$state/cache"
export WRANGLER_SEND_METRICS=false WRANGLER_SEND_ERROR_REPORTS=false WRANGLER_LOG_SANITIZE=true
export CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false CLOUDFLARE_INCLUDE_PROCESS_ENV=false
exec "$@"
