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

UMBRA_HOME="${UMBRA_HOME:-$HOME/.umbra}"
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
HiddenServicePoWDefensesEnabled 1
EOF
chmod 600 "$TORRC"

echo
echo "Done. Now start Umbra with:"
echo "  bash scripts/termux-start.sh"
