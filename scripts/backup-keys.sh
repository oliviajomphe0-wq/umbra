#!/usr/bin/env bash
# Export the Umbra v3 onion service keys as an age-encrypted archive
# (passphrase / scrypt mode — no key files to manage).
#
#   ./scripts/backup-keys.sh [output.age]
#   UMBRA_BACKUP_PASSPHRASE=... ./scripts/backup-keys.sh   (non-interactive)
#
# Requires: age. For the non-interactive passphrase path it also uses the
# util-linux `script` command to give age a terminal to prompt on; without
# it, run the script interactively and age will prompt directly.
set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v age >/dev/null 2>&1; then
  echo "error: 'age' is not installed (https://age-encryption.org)" >&2
  echo "  Debian/Ubuntu: sudo apt install age" >&2
  echo "  macOS:         brew install age" >&2
  exit 1
fi

out="${1:-umbra-keys-$(date -u +%Y%m%dT%H%M%SZ).tar.gz.age}"
pass="${UMBRA_BACKUP_PASSPHRASE:-}"
have_script=0
command -v script >/dev/null 2>&1 && have_script=1

# age reads passphrases from the terminal only (never stdin/env). So:
#  - if we already have a passphrase, feed it to age under a pty via `script`;
#  - interactively with `script`, read+confirm it here (so we can enforce a
#    minimum length) and feed it the same way;
#  - interactively without `script`, let age prompt directly.
age_encrypt() { # $1=in $2=out
  if [ -n "$pass" ]; then
    printf '%s\n%s\n' "$pass" "$pass" \
      | UMBRA_AGE_IN="$1" UMBRA_AGE_OUT="$2" \
        script -qec 'age --encrypt --passphrase -o "$UMBRA_AGE_OUT" "$UMBRA_AGE_IN"' /dev/null >/dev/null
  else
    age --encrypt --passphrase -o "$2" "$1"
  fi
}

if [ -z "$pass" ]; then
  if [ ! -t 0 ]; then
    echo "error: no passphrase and stdin is not a terminal" >&2
    echo "run interactively, or set UMBRA_BACKUP_PASSPHRASE=..." >&2
    exit 1
  fi
  if [ "$have_script" -eq 1 ]; then
    read -r -s -p "Backup passphrase: " pass
    echo
    read -r -s -p "Confirm passphrase: " pass2
    echo
    if [ "$pass" != "$pass2" ]; then
      echo "error: passphrases do not match" >&2
      exit 1
    fi
    if [ "${#pass}" -lt 12 ]; then
      echo "error: use a passphrase of at least 12 characters" >&2
      exit 1
    fi
  fi
  # Without `script` we fall through to age's own prompt. Choose a long
  # passphrase there, and do NOT leave it empty (age would autogenerate one
  # you would then have to save separately).
fi

if [ -n "$pass" ] && [ "$have_script" -eq 0 ]; then
  echo "error: feeding a passphrase to age needs the util-linux 'script' command" >&2
  echo "install it (e.g. apt install util-linux), or run this script interactively" >&2
  exit 1
fi

if ! docker compose ps --status running --services 2>/dev/null | grep -qx tor; then
  echo "error: the tor service is not running (docker compose up -d)" >&2
  exit 1
fi

umask 077
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "reading keys from the tor container..."
docker compose exec -T tor tar -C /var/lib/tor -czf - umbra > "$tmp/keys.tar.gz"
chmod 600 "$tmp/keys.tar.gz"

if [ ! -s "$tmp/keys.tar.gz" ]; then
  echo "error: the key archive is empty" >&2
  exit 1
fi

echo "encrypting with age (passphrase / scrypt recipient)..."
age_encrypt "$tmp/keys.tar.gz" "$out"
unset UMBRA_BACKUP_PASSPHRASE pass

chmod 600 "$out"
sha256sum "$out" > "$out.sha256"

address="$(docker compose exec -T tor sh -c 'cat /var/lib/tor/umbra/hostname 2>/dev/null || true' | tr -d '\r\n')"

echo
echo "wrote    $out"
echo "checksum $out.sha256"
[ -n "$address" ] && echo "address  http://$address"
echo
echo "Restore with:  ./scripts/restore-keys.sh $out"
echo "Keep this file offline. Anyone with it can impersonate your onion service."
