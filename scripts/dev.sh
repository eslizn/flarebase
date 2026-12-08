#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CLI_ENTRY="$ROOT_DIR/packages/cli/dist/index.js"
if [[ ! -f "$CLI_ENTRY" ]]; then
    echo "Build the CLI first: pnpm --filter @flarebase/cli build" >&2
    exit 1
fi
# Keep fixture creation explicit: never initialize a contributor's checkout or
# remove Wrangler state as a side effect of starting the development servers.
PROJECT_DIR="${FLAREBASE_PROJECT_DIR:-$ROOT_DIR}"
if [[ ! -f "$PROJECT_DIR/flarebase.config.ts" ]]; then
    echo "No flarebase.config.ts in $PROJECT_DIR. See the workspace dev setup in CONTRIBUTING.md." >&2
    exit 1
fi
PROJECT_DIR="$(cd "$PROJECT_DIR" && pwd)"

# ── Colors ──
BOLD='\033[1m'
CYAN='\033[36m'
RESET='\033[0m'
ADMIN_PORT="${FLAREBASE_ADMIN_PORT:-5180}"
DEFAULT_SERVER_PORT="${FLAREBASE_SERVER_PORT:-8787}"

find_available_port() {
    local port="$1"
    while lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; do
        port=$((port + 1))
    done
    echo "$port"
}

SERVER_PORT="$(find_available_port "$DEFAULT_SERVER_PORT")"

echo -e "${BOLD}${CYAN}FlareBase Dev${RESET}"
echo ""

# ── Start dev servers ──
echo -e "${BOLD}Starting servers...${RESET}"
echo -e "  Server  → ${CYAN}http://localhost:${SERVER_PORT}${RESET}"
echo -e "  Admin   → ${CYAN}http://localhost:${ADMIN_PORT}/admin${RESET}"
echo ""

cd "$ROOT_DIR"

# Keep the default local workflow on stable ports for the admin dashboard.
# The CLI owns local bindings, state selection and any explicit database reset.
# Use `pnpm dev:turbo` when you want every workspace watcher.

DASH_PID=""
SERVER_PID=""

cleanup() {
    if [ -n "$DASH_PID" ] && kill -0 "$DASH_PID" 2>/dev/null; then
        kill "$DASH_PID" 2>/dev/null || true
    fi
    if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
        kill "$SERVER_PID" 2>/dev/null || true
    fi
}

trap cleanup EXIT INT TERM

FLAREBASE_ADMIN_PORT="$ADMIN_PORT" FLAREBASE_SERVER_PORT="$SERVER_PORT" pnpm --filter @flarebase/dashboard run dev &
DASH_PID=$!

(cd "$PROJECT_DIR" && exec node -- "$CLI_ENTRY" dev --port "$SERVER_PORT" "$@") &
SERVER_PID=$!

wait "$SERVER_PID"
EXIT_CODE=$?

cleanup
wait "$DASH_PID" "$SERVER_PID" 2>/dev/null || true

exit "$EXIT_CODE"
