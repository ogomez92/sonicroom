#!/usr/bin/env bash
# Deploy SonicRoom on this box: check, build the client, restart the server.
#
#   ./deploy.sh               refuse if anyone is in a call, recording or streaming
#   ./deploy.sh --wait        wait until nobody is, then deploy
#   ./deploy.sh --force       deploy anyway (drops live calls, stops recordings)
#   ./deploy.sh --skip-tests  skip the test suites (type checks and lint still run)
#   ./deploy.sh --client-only rebuild the client only — no restart, no calls dropped
#   ./deploy.sh --check       just say what is live now (exit 0 idle, 1 live, 2 unknown)
#
# A restart drops every call and stops every recording in progress (what was
# recorded so far is kept and retrievable). So before restarting, this asks the
# running server what is live: its loopback-only status port (status.ts), or —
# for a server that predates it — the /admin API with ADMIN_UI_PASSWORD from
# .env. If it can't tell, it refuses unless --force.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"

FORCE=0 WAIT=0 TESTS=1 CLIENT_ONLY=0 CHECK=0
for arg in "$@"; do
  case "$arg" in
    --force) FORCE=1 ;;
    --wait) WAIT=1 ;;
    --skip-tests) TESTS=0 ;;
    --client-only) CLIENT_ONLY=1 ;;
    --check) CHECK=1 ;;
    -h | --help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg (see --help)" >&2; exit 2 ;;
  esac
done

SERVICE=sonicroom
# The system pnpm — a broken 11.11 shadows it on some shells' PATH.
PNPM=$([ -x /usr/bin/pnpm ] && echo /usr/bin/pnpm || echo pnpm)
envval() { sed -n "s/^$1=//p" .env 2>/dev/null | tail -1 | sed 's/^["'\'']//; s/["'\'']$//'; }
PORT=${PORT:-$(envval PORT)}; PORT=${PORT:-3100}
STATUS_PORT=${STATUS_PORT:-$(envval STATUS_PORT)}; STATUS_PORT=${STATUS_PORT:-3101}

step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
die() { printf '\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

# Prints one line describing what is live and returns 0 if idle, 1 if not,
# 2 if it can't tell.
live_check() {
  local json
  if json=$(curl -sf --max-time 3 "http://127.0.0.1:$STATUS_PORT/status"); then
    jq -r '"\(.participants) in \(.rooms) room(s), \(.recording) recording, \(.streaming) streaming"' <<<"$json"
    [ "$(jq -r .idle <<<"$json")" = true ] && return 0 || return 1
  fi
  if ! systemctl is-active --quiet "$SERVICE"; then
    echo "$SERVICE is not running"
    return 0
  fi
  # A server from before the status port: ask /admin. (A recording or stream
  # there needs someone in the room, so the head count is enough.)
  local pw jar
  pw=$(envval ADMIN_UI_PASSWORD)
  if [ -n "$pw" ]; then
    jar=$(mktemp)
    if curl -sf --max-time 5 -c "$jar" -H 'content-type: application/json' \
      -H 'x-sonicroom-admin: 1' -d "$(jq -n --arg p "$pw" '{password: $p}')" \
      "http://127.0.0.1:$PORT/api/admin/login" >/dev/null &&
      json=$(curl -sf --max-time 5 -b "$jar" "http://127.0.0.1:$PORT/api/admin/state"); then
      rm -f "$jar"
      jq -r '"\([.rooms[].participants] | add // 0) in \(.rooms | length) room(s) (via /admin)"' <<<"$json"
      [ "$(jq '.rooms | length' <<<"$json")" = 0 ] && return 0 || return 1
    fi
    rm -f "$jar"
  fi
  echo "could not ask the server what is live"
  return 2
}

# Returns only once it's OK to restart (or exits).
require_idle() {
  local what rc
  while :; do
    rc=0; what=$(live_check) || rc=$?
    [ "$rc" = 0 ] && { echo "idle: $what"; return; }
    if [ "$FORCE" = 1 ]; then echo "live, but --force: $what"; return; fi
    if [ "$WAIT" = 1 ] && [ "$rc" = 1 ]; then
      echo "$(date +%T) waiting — live: $what"; sleep 20; continue
    fi
    [ "$rc" = 1 ] && die "Refusing to restart — live now: $what. Use --wait, or --force to drop them."
    die "Refusing to restart — $what. Use --force if you're sure nobody is on."
  done
}

if [ "$CHECK" = 1 ]; then
  rc=0; live_check || rc=$?
  exit "$rc"
fi

step "Checks: types + lint"
$PNPM --filter server exec tsc --noEmit
$PNPM --filter client run paraglide >/dev/null
$PNPM --filter client exec tsc -b
$PNPM lint
if [ "$TESTS" = 1 ]; then
  step "Tests: server + client"
  $PNPM --filter server test >/tmp/sonicroom-deploy-server-tests.log 2>&1 ||
    { tail -40 /tmp/sonicroom-deploy-server-tests.log; die "server tests failed (full log: /tmp/sonicroom-deploy-server-tests.log)"; }
  echo "server tests pass"
  (cd client && $PNPM exec vitest run >/tmp/sonicroom-deploy-client-tests.log 2>&1) ||
    { tail -40 /tmp/sonicroom-deploy-client-tests.log; die "client tests failed (full log: /tmp/sonicroom-deploy-client-tests.log)"; }
  echo "client tests pass"
fi

[ "$CLIENT_ONLY" = 1 ] || { step "Who is live?"; require_idle; }

# Build next to the live bundle and swap it in at the end, so a failed build
# never leaves the running server without a client.
step "Build client"
rm -rf client/dist.next
(cd client && $PNPM exec vite build --outDir dist.next --emptyOutDir --logLevel warn)
rm -rf client/dist && mv client/dist.next client/dist
echo "client/dist updated"

if [ "$CLIENT_ONLY" = 1 ]; then
  echo "Client-only deploy: served from the next page load, no restart."
  exit 0
fi

step "Restart $SERVICE"
require_idle # again: someone may have joined during the build
systemctl restart "$SERVICE"
for _ in $(seq 1 60); do
  curl -sf --max-time 2 "http://127.0.0.1:$PORT/health" >/dev/null && break
  sleep 0.5
done
if ! curl -sf --max-time 2 "http://127.0.0.1:$PORT/health" >/dev/null; then
  journalctl -u "$SERVICE" -n 40 --no-pager
  die "$SERVICE did not come back up"
fi
echo "up: $(curl -s "http://127.0.0.1:$PORT/health")"
curl -sf --max-time 2 "http://127.0.0.1:$STATUS_PORT/status" >/dev/null ||
  echo "warning: status port $STATUS_PORT not answering — the next deploy falls back to /admin"
journalctl -u "$SERVICE" -n 12 --no-pager -o cat | grep -E '^\[(recording|status|env)\]|listening' || true
