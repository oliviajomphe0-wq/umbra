#!/usr/bin/env bash
# Round-trip test for scripts/backup-keys.sh + restore-keys.sh (age passphrase
# mode), using a stub `docker` so no daemon is needed.
#
# Prerequisites: age, util-linux `script`, tar, sha256sum.
# Run:  bash tests/backup-age.test.sh
set -euo pipefail

cd "$(dirname "$0")/.."

for cmd in age script tar sha256sum; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "SKIP: '$cmd' not installed" >&2
    exit 77
  fi
done

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

export FAKE_TOR_ROOT="$tmp/torfs"
export FAKE_RESTORE_ROOT="$tmp/restoredfs"
mkdir -p "$FAKE_TOR_ROOT/umbra" "$FAKE_RESTORE_ROOT/var/lib/tor" "$tmp/bin"

printf 'fakefakefakefakefakefakefakefakefakefakefakefakefakefake.onion\n' > "$FAKE_TOR_ROOT/umbra/hostname"
printf 'HS_ED25519_SECRET_KEY_TEST_MATERIAL\n' > "$FAKE_TOR_ROOT/umbra/hs_ed25519_secret_key"
printf 'HS_ED25519_PUBLIC_KEY_TEST_MATERIAL\n' > "$FAKE_TOR_ROOT/umbra/hs_ed25519_public_key"

cat > "$tmp/bin/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
# Minimal stand-in for: docker compose ps|exec|run
if [ "${1:-} ${2:-}" = "compose ps" ]; then
  echo tor
  exit 0
fi
if [ "${1:-} ${2:-}" = "compose exec" ]; then
  shift 2 # -> -T tor <cmd...>
  shift 2 # drop -T tor
  case "$1" in
    tar) tar -C "$FAKE_TOR_ROOT" -czf - umbra ;;
    sh) cat "$FAKE_TOR_ROOT/umbra/hostname" ;;
    *) echo "stub docker: unexpected exec cmd: $*" >&2; exit 1 ;;
  esac
  exit 0
fi
if [ "${1:-} ${2:-}" = "compose run" ]; then
  # Restore path: stdin is the keys tarball; "container" fs is FAKE_RESTORE_ROOT.
  mkdir -p "$FAKE_RESTORE_ROOT/var/lib/tor"
  tar -C "$FAKE_RESTORE_ROOT/var/lib/tor" -xzf -
  chmod 700 "$FAKE_RESTORE_ROOT/var/lib/tor/umbra"
  exit 0
fi
echo "stub docker: unexpected args: $*" >&2
exit 1
STUB
chmod +x "$tmp/bin/docker"

export PATH="$tmp/bin:$PATH"
PASS='correct horse battery staple — a long passphrase'

echo "== backup =="
UMBRA_BACKUP_PASSPHRASE="$PASS" ./scripts/backup-keys.sh "$tmp/backup.tar.gz.age"

test -s "$tmp/backup.tar.gz.age"
head -1 "$tmp/backup.tar.gz.age" | grep -qx 'age-encryption.org/v1'
grep -q 'scrypt' "$tmp/backup.tar.gz.age" && echo "ok: scrypt passphrase recipient"
test -s "$tmp/backup.tar.gz.age.sha256"

echo "== restore (correct passphrase) =="
UMBRA_BACKUP_PASSPHRASE="$PASS" ./scripts/restore-keys.sh "$tmp/backup.tar.gz.age"

diff -u "$FAKE_TOR_ROOT/umbra/hs_ed25519_secret_key" \
        "$FAKE_RESTORE_ROOT/var/lib/tor/umbra/hs_ed25519_secret_key"
diff -u "$FAKE_TOR_ROOT/umbra/hostname" \
        "$FAKE_RESTORE_ROOT/var/lib/tor/umbra/hostname"
echo "ok: round-trip preserved keys"

echo "== restore (wrong passphrase must fail) =="
if UMBRA_BACKUP_PASSPHRASE='definitely the wrong passphrase' \
     ./scripts/restore-keys.sh "$tmp/backup.tar.gz.age" >/dev/null 2>&1; then
  echo "FAIL: wrong passphrase was accepted" >&2
  exit 1
fi
echo "ok: wrong passphrase rejected"

echo "backup-age test passed"
