#!/usr/bin/env bash
# Remove the Umbra Control autostart block and stop the supervisor.
# The dashboard password and settings are kept (delete ~/.umbra/dashboard-password-hash
# yourself to fully reset).
set -euo pipefail

BASHRC="${BASHRC:-$HOME/.bashrc}"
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
MARK_BEGIN="# >>> Umbra Control >>>"
MARK_END="# <<< Umbra Control <<<"

if [ -f "$BASHRC" ] && grep -qF "$MARK_BEGIN" "$BASHRC"; then
  tmp="$(mktemp)"
  awk -v begin="$MARK_BEGIN" -v end="$MARK_END" '
    $0 == begin { skip = 1; next }
    $0 == end { skip = 0; next }
    !skip
  ' "$BASHRC" > "$tmp" && mv "$tmp" "$BASHRC"
  echo "Removed the Umbra Control block from $BASHRC."
else
  echo "No Umbra Control block found in $BASHRC — nothing to remove."
fi

pid_file="$UMBRA_HOME/run/control.pid"
if [ -f "$pid_file" ]; then
  pid="$(cat "$pid_file" 2>/dev/null || true)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    echo "Stopped the control supervisor (pid $pid)."
  fi
  rm -f "$pid_file"
fi

echo "Uninstall done. The dashboard password ($UMBRA_HOME/dashboard-password-hash) and settings were kept."
