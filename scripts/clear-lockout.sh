#!/usr/bin/env bash
# Reset the global MOD-login lockout. Only someone with local shell access to
# this host can run this; the server watches the touched file and clears the
# failure counter/backoff on its next config refresh.
#
#   bash scripts/clear-lockout.sh
#   UMBRA_MOD_CLEAR_FILE=/path/to/file bash scripts/clear-lockout.sh
set -euo pipefail

target="${UMBRA_MOD_CLEAR_FILE:-$HOME/.umbra/mod-lockout-clear}"
mkdir -p "$(dirname "$target")"
touch "$target"

echo "Mod lockout cleared."
