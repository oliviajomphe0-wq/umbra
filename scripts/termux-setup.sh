#!/usr/bin/env bash
# Umbra setup for Termux (Android) — no Docker.
#
# Installs nodejs, tor and age with pkg, runs npm install, and writes a torrc
# for a v3 onion service at $HOME/.umbra/torrc:
#
#   HiddenServiceDir $HOME/.umbra/tor
#   HiddenServicePort 80 127.0.0.1:3000
#
# Run once, from the umbra folder:
#   bash scripts/termux-setup.sh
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

echo "==> Installing packages (nodejs, tor, age)..."
if command -v pkg >/dev/null 2>&1; then
  pkg update -y
  pkg install -y nodejs tor age
else
  echo "    (pkg not found — not Termux? checking for existing tools instead)"
fi

missing=""
for cmd in node npm tor age; do
  command -v "$cmd" >/dev/null 2>&1 || missing="$missing $cmd"
done
if [ -n "$missing" ]; then
  echo "error: missing tool(s):$missing" >&2
  echo "on Termux run:  pkg install -y nodejs tor age" >&2
  exit 1
fi

echo "==> Installing app dependencies (npm install)..."
npm install

echo "==> Writing $TORRC ..."
mkdir -p "$HIDDEN_DIR"
chmod 700 "$UMBRA_HOME" "$HIDDEN_DIR"

# HiddenServicePoWDefensesEnabled needs Tor >= 0.4.8. Older Tor builds abort
# on the unknown option, so only write the line when this tor supports it.
POW_LINE=""
TOR_VERSION="$(tor --version 2>/dev/null | head -n 1 || true)"
TOR_MAJOR="$(printf '%s' "$TOR_VERSION" | sed -n 's/.*Tor version \([0-9][0-9]*\)\..*/\1/p')"
TOR_MINOR="$(printf '%s' "$TOR_VERSION" | sed -n 's/.*Tor version [0-9][0-9]*\.\([0-9][0-9]*\)\..*/\1/p')"
TOR_PATCH="$(printf '%s' "$TOR_VERSION" | sed -n 's/.*Tor version [0-9][0-9]*\.[0-9][0-9]*\.\([0-9][0-9]*\).*/\1/p')"
if [ "${TOR_MAJOR:-0}" -gt 0 ] \
  || { [ "${TOR_MINOR:-0}" -gt 4 ]; } \
  || { [ "${TOR_MINOR:-0}" -eq 4 ] && [ "${TOR_PATCH:-0}" -ge 8 ]; }; then
  POW_LINE="HiddenServicePoWDefensesEnabled 1"
else
  echo "    ($TOR_VERSION: PoW defenses need Tor >= 0.4.8 — omitting that line)"
fi

cat > "$TORRC" <<EOF
# Loopback SOCKS for tools/session-runner (per-session auth isolation).
# Hidden service below is unaffected.
SocksPort 127.0.0.1:9050
IsolateSOCKSAuth 1
ControlPort 0
RunAsDaemon 0
DataDirectory $UMBRA_HOME/tor-data
Log notice stdout

HiddenServiceDir $HIDDEN_DIR
HiddenServiceVersion 3
HiddenServicePort 80 127.0.0.1:3000
$POW_LINE
EOF
chmod 600 "$TORRC"

# Belt and braces: if this tor rejects the PoW option anyway, drop just that
# line instead of leaving a torrc Tor refuses to start with.
if ! verify_out="$(tor --verify-config -f "$TORRC" 2>&1)"; then
  if printf '%s' "$verify_out" | grep -qi 'powdefenses'; then
    sed -i '/HiddenServicePoWDefensesEnabled/d' "$TORRC"
    echo "    (this Tor rejected PoW defenses; removed that line from $TORRC)"
  fi
fi

echo
echo "Done. Now start Umbra with:"
echo "  bash scripts/termux-start.sh"
