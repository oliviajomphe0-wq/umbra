#!/usr/bin/env bash
# Test scripts/set-mod-password.sh under a pty: silent reads, length and
# confirmation checks, 0600 output, and the exact success line.
set -euo pipefail

cd "$(dirname "$0")/.."

for cmd in node script stat; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "SKIP: '$cmd' not installed" >&2
    exit 77
  fi
done

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
target="$tmp/mod-password-hash"
export UMBRA_MOD_PASSWORD_FILE="$target"

run_script() { # stdin lines on $1
  printf '%s\n' "$1" | script -qec 'bash scripts/set-mod-password.sh' /dev/null
}

echo "== too short is rejected =="
if printf 'short\nshort\n' | script -qec 'bash scripts/set-mod-password.sh' /dev/null >/dev/null 2>&1; then
  echo "FAIL: short password was accepted" >&2
  exit 1
fi
test ! -f "$target"

echo "== mismatch is rejected =="
if printf 'longenoughpassword1\nlongenoughpassword2\n' | script -qec 'bash scripts/set-mod-password.sh' /dev/null >/dev/null 2>&1; then
  echo "FAIL: mismatched passwords were accepted" >&2
  exit 1
fi
test ! -f "$target"

echo "== valid password =="
out="$(printf 'a-very-long-password\na-very-long-password\n' | script -qec 'bash scripts/set-mod-password.sh' /dev/null)"
printf '%s\n' "$out" | grep -q 'Mod password set. Restart Umbra.'
test -f "$target"
mode="$(stat -c %a "$target")"
test "$mode" = "600"
grep -Eq '^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$' "$target"
if grep -Fq 'a-very-long-password' "$target"; then
  echo "FAIL: plaintext password was written to the file" >&2
  exit 1
fi

echo "mod-password script test passed"
