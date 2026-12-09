#!/usr/bin/env bash
# One-time Umbra Control setup: set the dashboard password and add a guarded
# block to ~/.bashrc that starts the supervisor whenever Termux opens.
# Idempotent; prints exactly what it changes.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BASHRC="${BASHRC:-$HOME/.bashrc}"
PORT="${UMBRA_CONTROL_PORT:-3100}"
MARK_BEGIN="# >>> Umbra Control >>>"
MARK_END="# <<< Umbra Control <<<"

echo "Setting the dashboard password..."
bash "$ROOT/scripts/set-dashboard-password.sh"

touch "$BASHRC"
if grep -qF "$MARK_BEGIN" "$BASHRC"; then
  echo "bashrc block already present — leaving it unchanged."
  first_install=0
else
  cat >> "$BASHRC" <<BLOCK
$MARK_BEGIN
# Umbra Control supervisor (loopback only). Safe to re-run install-dashboard.sh.
export UMBRA_HOME="\${UMBRA_HOME:-\$HOME/.umbra}"
if [ -f "\$UMBRA_HOME/run/control.pid" ] && kill -0 "\$(cat "\$UMBRA_HOME/run/control.pid" 2>/dev/null)" 2>/dev/null; then
  :
else
  mkdir -p "\$UMBRA_HOME/run"
  if command -v termux-wake-lock >/dev/null 2>&1; then termux-wake-lock >/dev/null 2>&1 || true; fi
  setsid nohup node "$ROOT/tools/control/server.mjs" >>"\$UMBRA_HOME/run/control.log" 2>&1 &
fi
echo "Umbra Control: http://127.0.0.1:$PORT"
$MARK_END
BLOCK
  echo "Appended the Umbra Control block to $BASHRC (dashboard starts when Termux opens)."
  first_install=1
fi

if [ "$first_install" = "1" ] && command -v termux-open-url >/dev/null 2>&1; then
  termux-open-url "http://127.0.0.1:$PORT" >/dev/null 2>&1 || true
  echo "Tried to open the dashboard in your browser (first install only)."
fi

echo "Done. Open a new Termux session (or run: source ~/.bashrc), then visit:"
echo "  http://127.0.0.1:$PORT"
