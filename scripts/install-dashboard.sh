#!/usr/bin/env bash
# One-time Umbra Control setup: set the dashboard password and add a guarded
# block to ~/.bashrc that starts the supervisor whenever Termux opens.
# Idempotent; prints exactly what it changes.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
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
BASHRC="${BASHRC:-$HOME/.bashrc}"
PORT="${UMBRA_CONTROL_PORT:-3100}"
MARK_BEGIN="# >>> Umbra Control >>>"
MARK_END="# <<< Umbra Control <<<"

echo "Setting the dashboard password..."
bash "$ROOT/scripts/set-dashboard-password.sh"

touch "$BASHRC"
first_install=1
if grep -qF "$MARK_BEGIN" "$BASHRC"; then
  # Regenerate the block (rather than leaving it) so re-running the installer
  # repairs blocks written by older versions — e.g. one whose UMBRA_HOME
  # export kept a literal "~/.umbra" from the shell environment.
  tmp_bashrc="$(mktemp)"
  awk -v begin="$MARK_BEGIN" -v end="$MARK_END" '
    $0 == begin { skip = 1; next }
    $0 == end { skip = 0; next }
    !skip
  ' "$BASHRC" > "$tmp_bashrc" && mv "$tmp_bashrc" "$BASHRC"
  first_install=0
fi
{
  cat <<BLOCK
$MARK_BEGIN
# Umbra Control supervisor (loopback only). Safe to re-run install-dashboard.sh.
export UMBRA_HOME="$UMBRA_HOME"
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
} >> "$BASHRC"
if [ "$first_install" = "1" ]; then
  echo "Appended the Umbra Control block to $BASHRC (dashboard starts when Termux opens)."
else
  echo "Refreshed the Umbra Control block in $BASHRC."
fi

if [ "$first_install" = "1" ] && command -v termux-open-url >/dev/null 2>&1; then
  termux-open-url "http://127.0.0.1:$PORT" >/dev/null 2>&1 || true
  echo "Tried to open the dashboard in your browser (first install only)."
fi

echo "Done. Open a new Termux session (or run: source ~/.bashrc), then visit:"
echo "  http://127.0.0.1:$PORT"
