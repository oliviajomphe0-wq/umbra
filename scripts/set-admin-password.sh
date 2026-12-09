#!/usr/bin/env bash
# Set the instance ADMIN password (scrypt hash; owner-only, above moderator).
# The plaintext is never stored, echoed, or passed as a process argument, and
# it must differ from the moderator password.
#
#   bash scripts/set-admin-password.sh
#   UMBRA_ADMIN_PASSWORD_FILE=/path/to/file bash scripts/set-admin-password.sh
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
target="${UMBRA_ADMIN_PASSWORD_FILE:-$UMBRA_HOME/admin-password-hash}"
other="${UMBRA_MOD_PASSWORD_FILE:-$UMBRA_HOME/mod-password-hash}"
dir="$(dirname "$target")"

if ! command -v node >/dev/null 2>&1; then
  echo "error: node is required to hash the password (pkg install nodejs)" >&2
  exit 1
fi

mkdir -p "$dir"
chmod 700 "$dir" 2>/dev/null || true

IFS= read -r -s -p "New admin password: " pass1
echo >&2
IFS= read -r -s -p "Confirm admin password: " pass2
echo >&2

if [ "$pass1" != "$pass2" ]; then
  unset pass1 pass2
  echo "Passwords do not match." >&2
  exit 1
fi
if [ "${#pass1}" -lt 16 ]; then
  unset pass1 pass2
  echo "Admin password must be at least 16 characters." >&2
  exit 1
fi

# Refuse the current moderator password (candidate travels only on stdin).
if [ -f "$other" ]; then
  if ! printf '%s' "$pass1" | UMBRA_OTHER_HASH_FILE="$other" node -e '
let pw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { pw += d; });
process.stdin.on("end", () => {
  const fs = require("fs"), c = require("crypto");
  let line = "";
  try {
    line = (fs.readFileSync(process.env.UMBRA_OTHER_HASH_FILE, "utf8").split(/\r?\n/).map((s) => s.trim()).find((s) => s && !s.startsWith("#")) || "");
  } catch { process.exit(0); }
  const parts = line.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") process.exit(0);
  const N = Number(parts[1]), r = Number(parts[2]), p = Number(parts[3]);
  const salt = Buffer.from(parts[4], "base64");
  const hash = Buffer.from(parts[5], "base64");
  let derived;
  try { derived = c.scryptSync(pw, salt, hash.length, { N, r, p, maxmem: 128 * 1024 * 1024 }); }
  catch { process.exit(0); }
  process.exit(derived.length === hash.length && c.timingSafeEqual(derived, hash) ? 2 : 0);
});
' 2>/dev/null; then
    unset pass1 pass2
    echo "Admin password must differ from the mod password." >&2
    exit 1
  fi
fi

# The password reaches node only on stdin (never in argv or the shell history).
hash_line="$(printf '%s' "$pass1" | node -e '
let pw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => { pw += d; });
process.stdin.on("end", () => {
  const c = require("crypto");
  const salt = c.randomBytes(16);
  const N = 16384, r = 8, p = 1;
  const h = c.scryptSync(pw, salt, 32, { N, r, p });
  process.stdout.write(["scrypt", N, r, p, salt.toString("base64"), h.toString("base64")].join("$") + "\n");
});
')"
unset pass1 pass2

tmp="$(mktemp "$dir/.admin-hash.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
(umask 077 && printf '%s\n' "$hash_line" > "$tmp")
chmod 600 "$tmp"
mv "$tmp" "$target"
chmod 600 "$target"
trap - EXIT

echo "Admin password set. Restart Umbra."
