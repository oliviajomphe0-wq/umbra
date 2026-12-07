#!/bin/sh
set -eu

# Tor owns /var/lib/tor/umbra; the app only ever sees the public hostname.
mkdir -p /var/lib/tor/umbra /shared
chown -R tor:tor /var/lib/tor
chmod 700 /var/lib/tor/umbra
chown root:root /shared 2>/dev/null || true
chmod 755 /shared

# Publish the public .onion address on a tiny shared volume. Secret keys stay
# in the tor container's volume and never cross this boundary.
(
  while :; do
    if [ -s /var/lib/tor/umbra/hostname ]; then
      if cp /var/lib/tor/umbra/hostname /shared/.hostname.tmp 2>/dev/null; then
        chmod 644 /shared/.hostname.tmp
        mv /shared/.hostname.tmp /shared/hostname
      fi
    fi
    sleep 2
  done
) &

exec tor -f /etc/tor/torrc
