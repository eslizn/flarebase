#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SERVER_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT_DIR="$(cd "$SERVER_DIR/../.." && pwd)"

# Default server-package dev to the FlareBase CLI so local runtime bindings stay
# derived from flarebase.config.ts. Advanced raw wrangler flows still exist via
# `pnpm dev:raw` or an explicit --config flag.
if [[ "${FLAREBASE_USE_RAW_WRANGLER_DEV:-}" == "1" ]]; then
    cd "$SERVER_DIR"
    exec pnpm exec wrangler dev "$@"
fi

for arg in "$@"; do
    if [[ "$arg" == "--config" || "$arg" == --config=* ]]; then
        cd "$SERVER_DIR"
        exec pnpm exec wrangler dev "$@"
    fi
done

if [[ ! -f "$ROOT_DIR/flarebase.config.ts" ]]; then
    echo "flarebase.config.ts not found at repo root; falling back to raw wrangler dev." >&2
    cd "$SERVER_DIR"
    exec pnpm exec wrangler dev "$@"
fi

cd "$ROOT_DIR"
exec pnpm --dir packages/cli exec tsx src/index.ts dev "$@"
