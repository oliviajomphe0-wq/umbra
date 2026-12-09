#!/usr/bin/env bash
# Start Umbra on Termux (Android) — no Docker.
#
# Starts the app on 127.0.0.1:3000 (Tor forwards the onion service there) and
# Tor in the foreground, waits for the .onion address, and prints it clearly.
#
#   bash scripts/termux-start.sh
# Press Ctrl+C to stop everything.
set -euo pipefail

cd "$(dirname "$0")/.."

resolve_umbra_home() {
  local raw="${UMBRA_HOME:-}"
  if [ -z "$raw" ]; then
    UMBRA_HOME="$HOME/.umbra"
  elif [ "$raw" = "~" ]; then
    UMBRA_HOME="$HOME"
  else
    case "$raw" in
      "~/"*) UMBRA_HOME="$HOME/${raw#\~/}" ;;
      *) UMBRA_HOME="$raw" ;;
    esac
  fi
  case "$UMBRA_HOME" in
    /*) ;;
    *) echo "error: UMBRA_HOME must be an absolute path or ~/... (got: $raw)" >&2; exit 1 ;;
  esac
  export UMBRA_HOME
}
resolve_umbra_home
HIDDEN_DIR="$UMBRA_HOME/tor"
TORRC="$UMBRA_HOME/torrc"
HOSTNAME_FILE="$HIDDEN_DIR/hostname"
APP_LOG="$UMBRA_HOME/app.log"
TOR_LOG="$UMBRA_HOME/tor.log"

# The app binds to loopback only: reachable by Tor on this phone, never by
# the local network. Health stays on its own loopback port (3001).
export HOST=127.0.0.1
export PORT=3000
export HEALTH_PORT=3001
export HEALTH_HOST=127.0.0.1
export ONION_HOSTNAME_FILE="$HOSTNAME_FILE"

# Moderator + admin password hashes (scrypt). Set them with
# scripts/set-mod-password.sh and scripts/set-admin-password.sh; a missing
# file disables that login. The clear file lets a local shell user reset the
# brute-force lockout (scripts/clear-lockout.sh).
export UMBRA_MOD_PASSWORD_FILE="${UMBRA_MOD_PASSWORD_FILE:-$UMBRA_HOME/mod-password-hash}"
export UMBRA_ADMIN_PASSWORD_FILE="${UMBRA_ADMIN_PASSWORD_FILE:-$UMBRA_HOME/admin-password-hash}"
export UMBRA_MOD_CLEAR_FILE="${UMBRA_MOD_CLEAR_FILE:-$UMBRA_HOME/mod-lockout-clear}"

if [ ! -f "$TORRC" ]; then
  echo "error: $TORRC not found." >&2
  echo "run the setup first:  bash scripts/termux-setup.sh" >&2
  exit 1
fi
for cmd in node tor; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "error: '$cmd' not found. Run:  bash scripts/termux-setup.sh" >&2
    exit 1
  fi
done

mkdir -p "$HIDDEN_DIR"
chmod 700 "$HIDDEN_DIR"

# Keep the phone awake while Umbra runs (if the helper is available).
if command -v termux-wake-lock >/dev/null 2>&1; then
  termux-wake-lock >/dev/null 2>&1 || true
fi

APP_PID=""
TOR_PID=""
cleanup() {
  [ -n "$APP_PID" ] && kill "$APP_PID" >/dev/null 2>&1 || true
  [ -n "$TOR_PID" ] && kill "$TOR_PID" >/dev/null 2>&1 || true
  [ -n "$APP_PID" ] && wait "$APP_PID" 2>/dev/null || true
  [ -n "$TOR_PID" ] && wait "$TOR_PID" 2>/dev/null || true
}
trap cleanup INT TERM EXIT

echo "Starting Umbra app on 127.0.0.1:3000 ..."
node server/index.js >"$APP_LOG" 2>&1 &
APP_PID=$!

echo "Starting Tor ..."
tor -f "$TORRC" >"$TOR_LOG" 2>&1 &
TOR_PID=$!

echo "Waiting for your .onion address (can take a minute on first run)..."
for _ in $(seq 1 180); do
  if [ -s "$HOSTNAME_FILE" ]; then
    break
  fi
  if ! kill -0 "$APP_PID" 2>/dev/null; then
    echo "error: the Umbra app stopped. Log:" >&2
    tail -n 20 "$APP_LOG" >&2 || true
    exit 1
  fi
  if ! kill -0 "$TOR_PID" 2>/dev/null; then
    echo "error: Tor stopped. Log:" >&2
    tail -n 20 "$TOR_LOG" >&2 || true
    exit 1
  fi
  sleep 1
done

if [ ! -s "$HOSTNAME_FILE" ]; then
  echo "error: Tor did not publish an address in time. Log:" >&2
  tail -n 20 "$TOR_LOG" >&2 || true
  exit 1
fi

ADDRESS="$(tr -d '\r\n' < "$HOSTNAME_FILE")"

echo
echo "============================================================"
echo "  YOUR UMBRA ADDRESS — keep this secret:"
echo
echo "        http://$ADDRESS"
echo
echo "  Open that address in Tor Browser on this phone."
echo "  Press Ctrl+C here to stop Umbra."
echo "============================================================"
echo

# Stay in the foreground until Tor, the app, or Ctrl+C stops us.
while kill -0 "$APP_PID" 2>/dev/null && kill -0 "$TOR_PID" 2>/dev/null; do
  sleep 1
done

if ! kill -0 "$APP_PID" 2>/dev/null; then
  echo "The Umbra app stopped. Log:" >&2
  tail -n 20 "$APP_LOG" >&2 || true
else
  echo "Tor stopped. Log:" >&2
  tail -n 20 "$TOR_LOG" >&2 || true
fi
exit 1
