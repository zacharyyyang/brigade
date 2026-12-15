#!/usr/bin/env bash
# Runs the dashboard's built Worker (apps/web/.open-next, from `scripts/deploy/workers.sh build web`)
# in workerd, as Cloudflare runs it, and fails when a page answers with a server error or the Worker
# logs one. A build can succeed and still give a Worker that throws on every request: Next 16.5.0
# with @opennextjs/cloudflare 1.20.7 did (ReferenceError: e is not defined, #1099), and only
# production saw it.
#   scripts/ci/worker-smoke.sh [wrangler config, default wrangler.jsonc]
set -euo pipefail
cd "$(dirname "$0")/../../apps/web"
CONFIG=${1:-wrangler.jsonc}
PORT=${SMOKE_PORT:-8799}
LOG=$(mktemp)
[ -f .open-next/worker.js ] || { echo "No .open-next/worker.js: build the Worker first" >&2; exit 1; }

# --local: no Cloudflare account; the routes and the self-reference binding stay unused.
WRANGLER_SEND_METRICS=false pnpm exec wrangler dev -c "$CONFIG" --local --port "$PORT" \
  --ip 127.0.0.1 --show-interactive-dev-session=false >"$LOG" 2>&1 &
PID=$!
trap 'kill $PID 2>/dev/null || true; wait $PID 2>/dev/null || true; rm -f "$LOG"' EXIT

for _ in $(seq 1 90); do
  curl -s -o /dev/null --max-time 5 "http://127.0.0.1:$PORT/" && break
  kill -0 $PID 2>/dev/null || { cat "$LOG"; echo "wrangler dev exited" >&2; exit 1; }
  sleep 1
done

fail=0
# The landing, sign-in, pricing, the app and an RSC request: each a page or a redirect (signed out,
# /app may send to sign-in; the demo sends / and /sign-in to /app), never a server error.
for path in / /sign-in /pricing /app "/app?_rsc=smoke"; do
  code=$(curl -s -o /dev/null --max-time 30 -w '%{http_code}' "http://127.0.0.1:$PORT$path" || echo 000)
  if [[ "$code" =~ ^[23][0-9][0-9]$ ]]; then
    echo "ok   $path $code"
  else
    echo "FAIL $path $code"
    fail=1
  fi
done

if grep -q 'wrangler:error' "$LOG"; then
  echo "The Worker logged errors:"
  grep -A8 'wrangler:error' "$LOG" | head -60
  fail=1
fi
[ "$fail" = 0 ] || { echo "--- wrangler dev log ---"; tail -80 "$LOG"; exit 1; }
