#!/usr/bin/env bash
# Restore Umbra v3 onion service keys from an age-encrypted backup.
#
#   docker compose stop tor app
#   ./scripts/restore-keys.sh umbra-keys-....tar.gz.age
#   docker compose up -d
#
# Requires: age. See backup-keys.sh for how the passphrase is supplied
# (interactive prompt, or UMBRA_BACKUP_PASSPHRASE + util-linux `script`).
set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v age >/dev/null 2>&1; then
  echo "error: 'age' is not installed (https://age-encryption.org)" >&2
  echo "  Debian/Ubuntu: sudo apt install age" >&2
  echo "  macOS:         brew install age" >&2
  exit 1
fi

in="${1:-}"
if [ -z "$in" ] || [ ! -f "$in" ]; then
  echo "usage: $0 <backup.tar.gz.age>" >&2
  exit 1
fi

pass="${UMBRA_BACKUP_PASSPHRASE:-}"
have_script=0
command -v script >/dev/null 2>&1 && have_script=1

if [ -z "$pass" ]; then
  if [ ! -t 0 ]; then
    echo "error: no passphrase and stdin is not a terminal" >&2
    echo "run interactively, or set UMBRA_BACKUP_PASSPHRASE=..." >&2
    exit 1
  fi
  if [ "$have_script" -eq 1 ]; then
    read -r -s -p "Backup passphrase: " pass
    echo
    if [ -z "$pass" ]; then
      echo "error: empty passphrase" >&2
      exit 1
    fi
  fi
  # Without `script`, age prompts directly during decryption below.
fi

if [ -n "$pass" ] && [ "$have_script" -eq 0 ]; then
  echo "error: feeding a passphrase to age needs the util-linux 'script' command" >&2
  echo "install it (e.g. apt install util-linux), or run this script interactively" >&2
  exit 1
fi

if [ -f "$in.sha256" ]; then
  echo "verifying checksum..."
  sha256sum -c "$in.sha256"
fi

umask 077
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "decrypting archive with age..."
if [ -n "$pass" ]; then
  printf '%s\n' "$pass" \
    | UMBRA_AGE_IN="$in" UMBRA_AGE_OUT="$tmp/keys.tar.gz" \
      script -qec 'age --decrypt -o "$UMBRA_AGE_OUT" "$UMBRA_AGE_IN"' /dev/null >/dev/null
else
  age --decrypt -o "$tmp/keys.tar.gz" "$in"
fi
unset UMBRA_BACKUP_PASSPHRASE pass

echo "verifying archive contents..."
tar -tzf "$tmp/keys.tar.gz" >/dev/null

echo "writing keys into the tor-keys volume..."
docker compose run --rm -T --no-deps --entrypoint sh tor -c '
    tar -C /var/lib/tor -xzf - &&
    chown -R tor:tor /var/lib/tor/umbra &&
    chmod 700 /var/lib/tor/umbra
  ' < "$tmp/keys.tar.gz"

echo "restored. start with: docker compose up -d"
