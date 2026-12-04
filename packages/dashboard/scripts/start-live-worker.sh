#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../../.." && pwd)"
API_PORT="${FLAREBASE_LIVE_API_PORT:-8788}"
mkdir -p "$ROOT_DIR/.tmp"
PROJECT_DIR="$(mktemp -d "$ROOT_DIR/.tmp/dashboard-live.XXXXXX")"
WORKER_PID=""
cleanup() {
	if [[ -n "$WORKER_PID" ]]; then
		kill -TERM "$WORKER_PID" 2>/dev/null || true
		wait "$WORKER_PID" 2>/dev/null || true
	fi
	rm -rf -- "$PROJECT_DIR"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cd "$PROJECT_DIR"
cat > flarebase.config.ts <<'EOF'
import config from '../../packages/server/flarebase.test.config';
const { database, ...rest } = config;
const tables = database?.tables ?? {};
export default {
  ...rest,
  release: false,
  database: { tables: { posts: tables.posts, categories: tables.categories } },
};
EOF

umask 077
printf '# Explicit, disposable browser fixture\n' > .env.browser-test
printf 'FLAREBASE_LOCAL_DEV_BUILD=1\n' > .env.development
printf 'FLAREBASE_LOCAL_DEV_BUILD=1\n' > .dev.vars
node -- "$ROOT_DIR/packages/cli/dist/index.js" dev --env-file .env.browser-test --port "$API_PORT" --host 127.0.0.1 --isolated browser &
WORKER_PID="$!"
wait "$WORKER_PID"
