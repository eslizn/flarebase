#!/usr/bin/env bash

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${FLAREBASE_TEST_PORT:-8688}"
LOG_PATH="${FLAREBASE_TEST_LOG_PATH:-${ROOT_DIR}/.tmp/flarebase-test-server.log}"
PID_PATH="${FLAREBASE_TEST_PID_PATH:-${ROOT_DIR}/.tmp/flarebase-test-server.pid}"
mkdir -p "$(dirname "$LOG_PATH")" "$(dirname "$PID_PATH")"
rm -f "$PID_PATH"
if [[ ! -f "$ROOT_DIR/packages/shared/dist/index.js" || ! -f "$ROOT_DIR/packages/sdk/core/dist/index.js" ]]; then
  (cd "$ROOT_DIR" && pnpm build @flarebase/server)
fi

cd "$ROOT_DIR"
nohup env \
  TMPDIR="${TMPDIR:-/tmp}" \
  XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-/tmp}" \
  pnpm --dir packages/server exec wrangler dev --config wrangler.test.toml --port "$PORT" \
  >"$LOG_PATH" 2>&1 &

SERVER_PID=$!
echo "$SERVER_PID" > "$PID_PATH"

echo "Started FlareBase test server on port ${PORT}"
echo "PID: ${SERVER_PID}"
echo "Log: ${LOG_PATH}"
