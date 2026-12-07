#!/usr/bin/env bash
# Seal Race: local two-player test on one Mac.
# Starts the game server (127.0.0.1:5288) and a dev client (http://127.0.0.1:5287)
# whose /ws is proxied to the server. Ctrl-C stops both.
#   SEAL_RACE_PORT=5288 CLIENT_PORT=5287 apps/seal-race-server/scripts/play-local.sh
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
SERVER_PORT="${SEAL_RACE_PORT:-5288}"
CLIENT_PORT="${CLIENT_PORT:-5287}"

cleanup() {
  trap - INT TERM EXIT
  [[ -n "${SERVER_PID:-}" ]] && kill "$SERVER_PID" 2>/dev/null || true
  [[ -n "${CLIENT_PID:-}" ]] && kill "$CLIENT_PID" 2>/dev/null || true
  wait 2>/dev/null || true
}
trap cleanup INT TERM EXIT

if lsof -nP -iTCP:"$SERVER_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Port $SERVER_PORT is busy (a game server already running?). Set SEAL_RACE_PORT to another port." >&2
  exit 1
fi

(cd "$ROOT/apps/seal-race-server" && SEAL_RACE_PORT="$SERVER_PORT" SEAL_RACE_TRUST_PROXY=1 \
  node --experimental-strip-types --no-warnings=ExperimentalWarning src/main.ts) &
SERVER_PID=$!

for _ in $(seq 1 50); do
  curl -fsS "http://127.0.0.1:$SERVER_PORT/health" >/dev/null 2>&1 && break
  sleep 0.1
done

(cd "$ROOT/apps/seal-race" && SEAL_RACE_SERVER="http://127.0.0.1:$SERVER_PORT" \
  npx vite --host 127.0.0.1 --port "$CLIENT_PORT" --strictPort) &
CLIENT_PID=$!

cat <<MSG

  Seal Race local multiplayer
  ---------------------------
  Game server : ws://127.0.0.1:$SERVER_PORT/ws   (health: http://127.0.0.1:$SERVER_PORT/health)
  Client      : http://127.0.0.1:$CLIENT_PORT/

  1. Window 1: open http://127.0.0.1:$CLIENT_PORT/ , enter the lobby (this creates a room), copy the invite link.
  2. Window 2: open the invite link (a second window or a private window), pick a name.
  3. Both press Ready; the host presses Start race.
  Each tab keeps its own seat (the resume token is per tab), so two tabs of the same browser work too.
  Without the lobby UI, use the browser console:  __sealNet.net.createRoom('Alpha')  /  __sealNet.net.joinRoom('CODE', 'Bravo')
  Ctrl-C stops both.

MSG
wait
