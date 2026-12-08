#!/usr/bin/env bash
# Set the instance moderator password (hashed with scrypt; the plaintext is
# never stored, echoed, or passed as a process argument).
#
#   bash scripts/set-mod-password.sh
#   UMBRA_MOD_PASSWORD_FILE=/path/to/file bash scripts/set-mod-password.sh
set -euo pipefail

target="${UMBRA_MOD_PASSWORD_FILE:-$HOME/.umbra/mod-password-hash}"
dir="$(dirname "$target")"

if ! command -v node >/dev/null 2>&1; then
  echo "error: node is required to hash the password (pkg install nodejs)" >&2
  exit 1
fi

mkdir -p "$dir"
chmod 700 "$dir" 2>/dev/null || true

IFS= read -r -s -p "New moderator password: " pass1
echo >&2
IFS= read -r -s -p "Confirm moderator password: " pass2
echo >&2

if [ "$pass1" != "$pass2" ]; then
  unset pass1 pass2
  echo "Passwords do not match." >&2
  exit 1
fi
if [ "${#pass1}" -lt 12 ]; then
  unset pass1 pass2
  echo "Password must be at least 12 characters." >&2
  exit 1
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

tmp="$(mktemp "$dir/.mod-hash.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
(umask 077 && printf '%s\n' "$hash_line" > "$tmp")
chmod 600 "$tmp"
mv "$tmp" "$target"
chmod 600 "$target"
trap - EXIT

echo "Mod password set. Restart Umbra."
