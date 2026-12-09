#!/usr/bin/env bash
# Reset the global MOD-login lockout. Only someone with local shell access to
# this host can run this; the server watches the touched file and clears the
# failure counter/backoff on its next config refresh.
#
#   bash scripts/clear-lockout.sh
#   UMBRA_MOD_CLEAR_FILE=/path/to/file bash scripts/clear-lockout.sh
set -euo pipefail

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
target="${UMBRA_MOD_CLEAR_FILE:-$UMBRA_HOME/mod-lockout-clear}"
mkdir -p "$(dirname "$target")"
touch "$target"

echo "Mod lockout cleared."
