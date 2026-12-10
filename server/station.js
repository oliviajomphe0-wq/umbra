// Transmissions: a quiet numbers-station space.
//
// Two kinds of transmission:
//  - Automatic noise, derived deterministically from a local secret seed
//    (HMAC) — 1–3 scheduled transmissions per day, computed on request
//    from the clock. A restart changes nothing; the archive rebuilds
//    itself. No database, no timers.
//  - Written transmissions: plain-text files with front matter under
//    ~/.umbra/transmissions/ (deliberately outside the repo), authored
//    with scripts/new-transmission.sh. A sentence is hidden in the digit
//    groups with a one-time-pad-style addition keyed from an author key
//    expanded via HMAC. That scheme is a puzzle for atmosphere, NOT
//    strong security — real secrets belong in Dead drop.
//
// The seed file (~/.umbra/station-seed, 32 random bytes, mode 0600) is
// created on first start if missing and is never overwritten, logged, or
// shown. An existing but invalid seed is left untouched and an ephemeral
// in-memory seed is used for that process instead.

import { createHmac, createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ContentError, parseFrontMatter } from './content.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const KEY_LABEL = 'umbra-transmissions-v1';
const TRANSMISSION_KEYS = new Set(['datetime', 'codename', 'note']);
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(Z|[+-]\d{2}:?\d{2})?$/;

function fail(file, field, reason) {
  throw new ContentError(file, field, reason);
}

function normalizeSeed(bytes) {
  return createHash('sha256').update(bytes).digest();
}

export function ephemeralSeedKey() {
  return normalizeSeed(randomBytes(32));
}

// Returns a 32-byte seed key. Creates the seed file (32 random bytes,
// mode 0600, exclusive create) only when none exists; an existing file is
// never overwritten. Existing-but-invalid seeds (unreadable, or shorter
// than 16 bytes) fall back to an ephemeral in-memory seed for this
// process and are left exactly as found.
export function loadOrCreateSeed(seedPath) {
  let existing = null;
  try {
    existing = readFileSync(seedPath);
  } catch (err) {
    if (err.code !== 'ENOENT') {
      console.error(`[station] cannot read seed file ${seedPath} (${err.code || 'error'}); using an ephemeral seed for this process (file left unchanged)`);
      return ephemeralSeedKey();
    }
  }
  if (existing) {
    if (existing.length >= 16) return normalizeSeed(existing);
    console.error(`[station] seed file ${seedPath} is invalid (${existing.length} bytes); using an ephemeral seed for this process (file left unchanged)`);
    return ephemeralSeedKey();
  }
  const bytes = randomBytes(32);
  try {
    mkdirSync(path.dirname(seedPath), { recursive: true, mode: 0o700 });
    writeFileSync(seedPath, bytes, { mode: 0o600, flag: 'wx' });
    return normalizeSeed(bytes);
  } catch (err) {
    if (err.code === 'EEXIST') {
      // Lost a creation race: use whatever is now there, never overwrite.
      try {
        const raced = readFileSync(seedPath);
        if (raced.length >= 16) return normalizeSeed(raced);
      } catch { /* fall through to ephemeral */ }
      return ephemeralSeedKey();
    }
    console.error(`[station] cannot create seed file ${seedPath} (${err.code || 'error'}); using an ephemeral seed for this process`);
    return normalizeSeed(bytes);
  }
}

function hmacDigest(seedKey, label) {
  return createHmac('sha256', seedKey).update(label).digest();
}

function dateISOFromMs(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function codenameFor(seedKey, label) {
  const b = hmacDigest(seedKey, `codename:${label}`);
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const num = String(((b[2] << 8) | b[3]) % 1000).padStart(3, '0');
  return `${letters[b[0] % 26]}${letters[b[1] % 26]} ${num}`;
}

function digitStream(seedKey, label, count) {
  let out = '';
  for (let counter = 0; out.length < count; counter++) {
    for (const byte of hmacDigest(seedKey, `${label}:${counter}`)) {
      if (out.length < count) out += String(byte % 10);
    }
  }
  return out;
}

function groupsFor(seedKey, label, groupCount) {
  const digits = digitStream(seedKey, label, groupCount * 5);
  const groups = [];
  for (let i = 0; i < groupCount; i++) groups.push(digits.slice(i * 5, i * 5 + 5));
  return groups;
}

// All noise transmissions scheduled on one UTC date (1–3, irregular times).
export function scheduleForDate(seedKey, dateISO) {
  const [y, mo, d] = dateISO.split('-').map(Number);
  const count = 1 + (hmacDigest(seedKey, `schedule:${dateISO}:count`)[0] % 3);
  const byTime = new Map();
  for (let i = 0; byTime.size < count && i < count + 10; i++) {
    const b = hmacDigest(seedKey, `schedule:${dateISO}:${i}`);
    const ts = Date.UTC(y, mo - 1, d, b[0] % 24, b[1] % 60, b[2] % 60);
    if (!byTime.has(ts)) byTime.set(ts, ts);
  }
  return [...byTime.values()]
    .sort((a, z) => a - z)
    .map((ts) => {
      const when = new Date(ts);
      const label = `${dateISO}:${ts}`;
      const groupCount = 5 + (hmacDigest(seedKey, `noise-count:${label}`)[0] % 6);
      return {
        id: `n${dateISO.replaceAll('-', '')}-${pad2(when.getUTCHours())}${pad2(when.getUTCMinutes())}${pad2(when.getUTCSeconds())}`,
        kind: 'noise',
        codename: codenameFor(seedKey, label),
        note: null,
        timestamp: ts,
        groups: groupsFor(seedKey, `noise:${label}`, groupCount),
      };
    });
}

function noiseBetween(seedKey, fromMs, toMs) {
  const items = [];
  const startDay = Date.UTC(...(() => { const d = new Date(fromMs); return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]; })());
  for (let day = startDay; day <= toMs; day += DAY_MS) {
    for (const item of scheduleForDate(seedKey, dateISOFromMs(day))) {
      if (item.timestamp >= fromMs && item.timestamp <= toMs) items.push(item);
    }
  }
  return items.sort((a, b) => b.timestamp - a.timestamp);
}

// Latest transmission at or before now, plus the last-7-days archive
// (noise + written), newest first. The latest is found by searching back
// up to 31 days, so it exists even if the written archive is empty.
export function buildFeed(seedKey, written, nowMs) {
  const windowStart = nowMs - 7 * DAY_MS;
  const inWindow = noiseBetween(seedKey, windowStart, nowMs).filter(
    (item) => item.timestamp >= windowStart,
  );
  const writtenInWindow = (written || []).filter(
    (item) => item.timestamp >= windowStart && item.timestamp <= nowMs,
  );
  const archive = [...inWindow, ...writtenInWindow].sort(
    (a, b) => b.timestamp - a.timestamp || String(a.id).localeCompare(String(b.id)),
  );
  let latest = archive[0] || null;
  if (!latest) {
    const older = noiseBetween(seedKey, nowMs - 31 * DAY_MS, windowStart - 1);
    latest = older[0] || null;
  }
  return { latest, archive };
}

export function findTransmission(seedKey, written, id, nowMs) {
  const fromWritten = (written || []).find((item) => item.id === id);
  if (fromWritten) return fromWritten;
  const match = /^n(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(String(id || ''));
  if (!match) return null;
  const dateISO = `${match[1]}-${match[2]}-${match[3]}`;
  const found = scheduleForDate(seedKey, dateISO).find((item) => item.id === id);
  if (!found || found.timestamp > nowMs) return null;
  return found;
}

// ---------------------------------------------------------------------------
// Written transmissions (~/.umbra/transmissions/*.txt, outside the repo)
// ---------------------------------------------------------------------------

export function parseTransmissionFile(raw, file, id) {
  const { data, body } = parseFrontMatter(raw, file, TRANSMISSION_KEYS);
  if (!data.datetime) fail(file, 'datetime', 'missing required field "datetime"');
  if (!ISO_DATETIME_RE.test(data.datetime)) {
    fail(file, 'datetime', `must be an ISO date-time like 2026-12-10T21:30:00Z, got "${data.datetime}"`);
  }
  const timestamp = Date.parse(data.datetime);
  if (Number.isNaN(timestamp)) fail(file, 'datetime', `"${data.datetime}" is not a real date-time`);
  if (!data.codename) fail(file, 'codename', 'missing required field "codename"');
  const codename = data.codename.trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9 _-]*$/.test(codename) || codename.length > 40) {
    fail(file, 'codename', 'codename must be 1-40 letters, numbers, spaces, _ or -');
  }
  if (data.note !== undefined && data.note.length > 200) {
    fail(file, 'note', 'note is longer than 200 characters');
  }
  const groups = body.split(/\s+/).filter(Boolean);
  if (groups.length === 0) fail(file, 'groups', 'no digit groups in body');
  if (groups.length > 400) fail(file, 'groups', 'more than 400 digit groups');
  for (const group of groups) {
    if (!/^\d{5}$/.test(group)) fail(file, 'groups', `group "${group}" is not five digits`);
  }
  return {
    id,
    kind: 'written',
    codename,
    note: data.note ? data.note : null,
    timestamp,
    groups,
    file,
  };
}

// Loads every valid written transmission. A broken file is skipped and
// logged with its file name and reason; loading never throws for a bad
// file, so the app always boots. The directory is created if missing.
export function loadWrittenTransmissions(dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    fail(dir, 'directory', 'transmissions directory cannot be created');
  }
  let names;
  try {
    names = readdirSync(dir)
      .filter((name) => name.endsWith('.txt'))
      .sort();
  } catch {
    fail(dir, 'directory', 'transmissions directory cannot be read');
  }
  const items = [];
  for (const name of names) {
    const file = path.join(dir, name);
    const id = name.slice(0, -4);
    try {
      if (!SLUG_RE.test(id)) fail(file, 'slug', `filename "${name}" is not a valid id (lowercase letters, digits, hyphens)`);
      if (!statSync(file).isFile()) fail(file, 'slug', 'not a regular file');
      items.push(parseTransmissionFile(readFileSync(file, 'utf8'), file, id));
    } catch (err) {
      if (err instanceof ContentError) {
        console.error(`[transmissions] skipped ${err.file}: ${err.field}: ${err.reason}`);
      } else {
        console.error(`[transmissions] skipped ${file}: loader: ${err && err.message ? err.message : 'unreadable file'}`);
      }
    }
  }
  return items.sort((a, b) => a.timestamp - b.timestamp);
}

// ---------------------------------------------------------------------------
// Puzzle encoding: one-time-pad-style digit addition.
//
// Plaintext bytes become a digit stream: a 6-digit byte-length prefix,
// then each byte as three digits. Each digit is added (mod 10) to a
// digit from the keystream — HMAC-SHA256(key, label:counter) blocks —
// and the result is padded with zeros to a whole number of 5-digit
// groups. Decoding subtracts the same keystream. A wrong key therefore
// decodes to plausible gibberish of exactly the same shape: there is no
// checksum, no error, and no "wrong key" signal. This is atmosphere,
// NOT strong cryptography (see README: real secrets belong in Dead drop).
// ---------------------------------------------------------------------------

function keystreamDigits(key, count) {
  const keyBytes = Buffer.from(String(key ?? ''), 'utf8');
  return digitStream(keyBytes, KEY_LABEL, count);
}

export function encodeSentence(sentence, key) {
  const plain = Buffer.from(String(sentence), 'utf8');
  if (plain.length > 4096) throw new Error('sentence too long');
  const plainDigits =
    String(plain.length).padStart(6, '0') +
    [...plain].map((b) => String(b).padStart(3, '0')).join('');
  const stream = keystreamDigits(key, plainDigits.length);
  let cipher = '';
  for (let i = 0; i < plainDigits.length; i++) {
    cipher += String((Number(plainDigits[i]) + Number(stream[i])) % 10);
  }
  cipher = cipher.padEnd(Math.ceil(cipher.length / 5) * 5, '0');
  const groups = [];
  for (let i = 0; i < cipher.length; i += 5) groups.push(cipher.slice(i, i + 5));
  return groups;
}

export function decodeGroups(groups, key) {
  const digits = String(Array.isArray(groups) ? groups.join(' ') : groups).replace(/\D/g, '');
  if (digits.length < 9) return '';
  const stream = keystreamDigits(key, digits.length);
  let plain = '';
  for (let i = 0; i < digits.length; i++) {
    plain += String((Number(digits[i]) - Number(stream[i]) + 10) % 10);
  }
  const declared = Number.parseInt(plain.slice(0, 6), 10);
  const available = Math.floor((plain.length - 6) / 3);
  const count = Math.max(0, Math.min(declared || 0, available, 4096));
  const bytes = [];
  for (let i = 0; i < count; i++) {
    bytes.push(Number.parseInt(plain.slice(6 + i * 3, 6 + i * 3 + 3), 10));
  }
  return Buffer.from(bytes)
    .toString('utf8')
    .replace(/[\u0000-\u001f\u007f]/g, '�');
}

// ---------------------------------------------------------------------------
// Display helpers (server-rendered; no JavaScript involved)
// ---------------------------------------------------------------------------

export function formatTimestamp(ts) {
  return `${new Date(ts).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC')}`;
}

export function formatRelative(ts, nowMs) {
  const diff = nowMs - ts;
  if (diff < 0) return 'in the future';
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}
