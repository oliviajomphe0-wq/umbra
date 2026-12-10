#!/bin/sh
# Author a written transmission: encodes a sentence into 5-digit groups
# and writes a front-matter file under ~/.umbra/transmissions/ (override
# with UMBRA_TRANSMISSIONS_DIR). The sentence and key are read silently
# (read -s) and passed to the encoder over stdin — never in shell
# history or process arguments.
#
# Scheme (must match decodeGroups in server/station.js): the sentence's
# UTF-8 bytes become digits (a 6-digit byte-length prefix, then 3 digits
# per byte). Each digit is added mod 10 to a digit from an HMAC-SHA256
# keystream block (label "umbra-transmissions-v1:<counter>"), then the
# result is zero-padded to whole 5-digit groups. A wrong key decodes to
# plausible gibberish — by design there is no checksum and no error.
# This is a puzzle for atmosphere, NOT strong security: real secrets
# belong in Dead drop.
set -eu
umask 077

printf 'Sentence: ' >&2
IFS= read -r -s sentence || exit 1
printf '\n' >&2
printf 'Key: ' >&2
IFS= read -r -s key || exit 1
printf '\n' >&2
printf 'Codename: ' >&2
IFS= read -r codename
printf 'Note (optional): ' >&2
IFS= read -r note
printf 'Date-time UTC (blank = now): ' >&2
IFS= read -r when

if [ -z "$sentence" ] || [ -z "$key" ]; then
  echo "Sentence and key are both required." >&2
  exit 1
fi

dir=${UMBRA_TRANSMISSIONS_DIR:-$HOME/.umbra/transmissions}

printf '%s\n%s\n%s\n%s\n%s\n' "$sentence" "$key" "$codename" "$note" "$when" | python3 -c '
import sys, os, hmac, hashlib, datetime, re
lines = sys.stdin.read().splitlines()
while len(lines) < 5:
    lines.append("")
sentence, key = lines[0], lines[1]
codename, note, when = (x.strip() for x in lines[2:5])
if not sentence or not key:
    sys.exit("Sentence and key are both required.")
plain = sentence.encode("utf-8")
if len(plain) > 4096:
    sys.exit("Sentence is too long.")
plain_digits = f"{len(plain):06d}" + "".join(f"{b:03d}" for b in plain)
stream = []
counter = 0
while len(stream) < len(plain_digits):
    block = hmac.new(key.encode("utf-8"), f"umbra-transmissions-v1:{counter}".encode("utf-8"), hashlib.sha256).digest()
    stream.extend(b % 10 for b in block)
    counter += 1
cipher = "".join(str((int(p) + stream[i]) % 10) for i, p in enumerate(plain_digits))
cipher = cipher.ljust(((len(cipher) + 4) // 5) * 5, "0")
groups = [cipher[i:i + 5] for i in range(0, len(cipher), 5)]
codename = codename.upper() or "UNKNOWN"
if not re.fullmatch(r"[A-Z0-9][A-Z0-9 _-]*", codename) or len(codename) > 40:
    sys.exit("Codename may contain letters, numbers, spaces, _ or - (max 40).")
if when:
    try:
        dt = datetime.datetime.fromisoformat(when.replace("Z", "+00:00"))
    except ValueError:
        sys.exit("Date-time must look like 2026-12-10T21:30:00Z.")
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=datetime.timezone.utc)
    dt = dt.astimezone(datetime.timezone.utc)
else:
    dt = datetime.datetime.now(datetime.timezone.utc)
when_iso = dt.strftime("%Y-%m-%dT%H:%M:%SZ")
directory = sys.argv[1]
os.makedirs(directory, exist_ok=True)
stamp = dt.strftime("%Y%m%d%H%M%S")
slug = re.sub(r"[^a-z0-9]+", "-", codename.lower()).strip("-") or "transmission"
path = os.path.join(directory, f"{stamp}-{slug}.txt")
base = path
n = 2
while os.path.exists(path):
    path = base[:-4] + f"-{n}.txt"
    n += 1
fm = ["---", f"datetime: {when_iso}", f"codename: {codename}"]
if note:
    fm.append(f"note: {note}")
fm.append("---")
fm.append("")
content = "\n".join(fm) + " ".join(groups) + "\n"
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, "w", encoding="utf-8") as f:
    f.write(content)
print("Wrote " + path)
print(" ".join(groups))
' "$dir"
