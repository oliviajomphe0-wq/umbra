#!/usr/bin/env bash
# Test scripts/set-admin-password.sh + cross-password refusal + clear-lockout
# under a pty: silent reads, 16-char minimum, equality refusal both ways,
# 0600 output, and the lockout-clear touch.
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
export UMBRA_MOD_PASSWORD_FILE="$tmp/mod-password-hash"
export UMBRA_ADMIN_PASSWORD_FILE="$tmp/admin-password-hash"
export UMBRA_MOD_CLEAR_FILE="$tmp/mod-lockout-clear"

echo "== set mod password (baseline) =="
printf 'shared-password-123\nshared-password-123\n' | script -qec 'bash scripts/set-mod-password.sh' /dev/null >/dev/null
test -f "$UMBRA_MOD_PASSWORD_FILE"

echo "== admin refuses the mod password =="
if printf 'shared-password-123\nshared-password-123\n' | script -qec 'bash scripts/set-admin-password.sh' /dev/null >/dev/null 2>&1; then
  echo "FAIL: admin accepted the mod password" >&2
  exit 1
fi
test ! -f "$UMBRA_ADMIN_PASSWORD_FILE"

echo "== admin refuses a 15-char password =="
if printf 'fifteen-chars-x\nfifteen-chars-x\n' | script -qec 'bash scripts/set-admin-password.sh' /dev/null >/dev/null 2>&1; then
  echo "FAIL: 15-char admin password was accepted" >&2
  exit 1
fi
test ! -f "$UMBRA_ADMIN_PASSWORD_FILE"

echo "== valid admin password =="
out="$(printf 'owner-admin-password-123\nowner-admin-password-123\n' | script -qec 'bash scripts/set-admin-password.sh' /dev/null)"
printf '%s\n' "$out" | grep -q 'Admin password set. Restart Umbra.'
test -f "$UMBRA_ADMIN_PASSWORD_FILE"
test "$(stat -c %a "$UMBRA_ADMIN_PASSWORD_FILE")" = "600"
grep -Eq '^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$' "$UMBRA_ADMIN_PASSWORD_FILE"
if grep -Fq 'owner-admin-password-123' "$UMBRA_ADMIN_PASSWORD_FILE"; then
  echo "FAIL: plaintext admin password was written to the file" >&2
  exit 1
fi

echo "== mod refuses the admin password (file unchanged) =="
before="$(sha256sum "$UMBRA_MOD_PASSWORD_FILE")"
if printf 'owner-admin-password-123\nowner-admin-password-123\n' | script -qec 'bash scripts/set-mod-password.sh' /dev/null >/dev/null 2>&1; then
  echo "FAIL: mod accepted the admin password" >&2
  exit 1
fi
after="$(sha256sum "$UMBRA_MOD_PASSWORD_FILE")"
test "$before" = "$after"

echo "== clear-lockout touches its file =="
out="$(bash scripts/clear-lockout.sh)"
printf '%s\n' "$out" | grep -q 'Mod lockout cleared.'
test -f "$UMBRA_MOD_CLEAR_FILE"

echo "admin-password script test passed"
