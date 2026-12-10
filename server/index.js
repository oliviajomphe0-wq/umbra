import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import formbody from '@fastify/formbody';
import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { esc, landingPage, roomPage, notFoundPage, errorPage, modPage, dropCreatePage, dropRevealPage, dropStatusPage, dropCreatedPage, simplePage, transmissionsPage, nameScreenPage } from './render.js';
import { createContentStore, ContentError } from './content.js';
import { loadOrCreateSeed, ephemeralSeedKey, loadWrittenTransmissions, buildFeed, findTransmission, decodeGroups, formatRelative, formatTimestamp } from './station.js';
import { SPACES } from './spaces.js';
import { COLORS, isReservedHandle, NICK_RE, isValidNick, nameSkeleton, NAME_TAKEN_MESSAGE, randomHandle } from './words.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Policy knobs (env overrides exist for the integration tests; defaults are
// the production values)
// ---------------------------------------------------------------------------
function envInt(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const ONION_HOSTNAME_FILE = process.env.ONION_HOSTNAME_FILE || '/var/lib/tor/umbra/hostname';
// Health lives on its own loopback-only port. Tor only forwards port 80 ->
// app:3000, so /health is unreachable through the onion service (defense in
// depth: it is also removed from the public Fastify app entirely).
const HEALTH_PORT = envInt('HEALTH_PORT', 3001);
const HEALTH_HOST = process.env.HEALTH_HOST || '127.0.0.1';

const TTL_MS = envInt('UMBRA_TTL_MS', 24 * 60 * 60 * 1000); // messages live 24h
const ROOM_IDLE_MS = envInt('UMBRA_ROOM_IDLE_MS', TTL_MS);  // evict idle rooms
const SWEEP_MS = envInt('UMBRA_SWEEP_MS', 60 * 1000);       // sweep every minute
const MAX_ROOMS = envInt('UMBRA_MAX_ROOMS', 200);
const MAX_MESSAGES_PER_ROOM = 500;
const MAX_PLAINTEXT = 2000;                  // characters, plaintext messages
const MAX_ENVELOPE = 4000;                   // base64url ciphertext length
const RATE_PER_SEC = 3;
const RATE_BURST = 6;
const RATE_STRIKES = 30;
const MAX_CREATES_PER_MIN = 60;
const MAX_WAITERS_PER_ROOM = 256;

// HTTP long-polling transport (the only transport: no WebSocket anywhere).
const POLL_MS = envInt('UMBRA_POLL_MS', 25 * 1000);        // max hold per poll
const POLL_RETRY_MS = 1000;                                // client base backoff
const NOJS_REFRESH_S = envInt('UMBRA_NOJS_REFRESH_S', 20); // meta refresh interval

// Presence states, derived server-side from timestamps only (the client can
// never set its own state): joined <30s, active = interacted <2min and tab
// visible, idle = polling but no interaction for 2min+, away = tab hidden or
// no poll for 60s+, left = beacon leave or 10min silence (removed).
const JOINED_MS = envInt('UMBRA_JOINED_MS', 30 * 1000);
const ACTIVE_MS = envInt('UMBRA_ACTIVE_MS', 2 * 60 * 1000);   // interaction window
const AWAY_SILENCE_MS = envInt('UMBRA_AWAY_MS', 60 * 1000);   // no poll this long => away
const GONE_MS = envInt('UMBRA_GONE_MS', 10 * 60 * 1000);
const LEAVE_GRACE_MS = envInt('UMBRA_LEAVE_GRACE_MS', 20 * 1000);
// Hidden/away with no real interaction for this long counts as LEFT, even if
// polls keep arriving (a background tab must not stay "present" forever).
const ABANDON_MS = envInt('UMBRA_ABANDON_MS', 15 * 60 * 1000);
const ACTIVITY_THROTTLE_MS = 15 * 1000; // server-side cap on activity flips
const NOTICE_MIN_MS = envInt('UMBRA_NOTICE_MIN_MS', 30 * 1000);
const COOKIE_MAX_AGE = envInt('UMBRA_COOKIE_MAX_AGE', 24 * 60 * 60);

const SLUG_RE = /^[a-z0-9]{12}$/;
const HANDLE_RE = /^[a-z]{2,16}(?:-[a-z]{2,16}){1,2}$/;
const SLUG_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
// The permanent public lobby: plaintext, no invite, no key. Its slug is
// special-cased (never generated randomly, cannot be created or closed).
const LOBBY_SLUG = 'lobby';
const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;     // session token
const CID_RE = /^[A-Za-z0-9_-]{8,64}$/;     // client-generated message id
const MAX_NOTICE_CHARS = 500;
const COOKIE_NAME = 'umbra_sid';
// Dead drop: one-read notes. Memory only; restart wipes everything.
const DROP_NOJS = process.env.UMBRA_DROP_NOJS === '1';
const DROP_MAX_STORED = envInt('UMBRA_DROP_MAX', 500);
const DROP_MAX_TTL_S = envInt('UMBRA_DROP_MAX_TTL_S', 7 * 24 * 60 * 60);
const DROP_DEFAULT_TTL_S = Math.min(24 * 60 * 60, DROP_MAX_TTL_S);
const DROP_CREATES_PER_MIN = envInt('UMBRA_DROP_CREATES_PER_MIN', 60);
const DROP_REVEAL_FAILS_PER_MIN = envInt('UMBRA_DROP_REVEAL_FAILS_PER_MIN', 30);
const DROP_REVEAL_DELAY_MS = envInt('UMBRA_DROP_DELAY_MS', 250);
const DROP_CT_MAX_BYTES = 8 * 1024;
const DROP_RECEIPT_KEEP_MS = 24 * 60 * 60 * 1000;
// Moderator password login: the password itself is never stored. Only a
// scrypt hash (per-hash salt) in this file is. Missing/invalid file = MOD
// login disabled ("mod not configured").
// UMBRA_HOME is the data directory itself (default $HOME/.umbra), identical
// to the scripts, the control server and the runner. "~" is expanded;
// relative values fail loudly instead of silently pointing elsewhere.
function expandHomePrefix(raw) {
  const text = String(raw || '').trim();
  if (text === '~') return os.homedir();
  if (text.startsWith('~/')) return path.join(os.homedir(), text.slice(2));
  return text;
}
function resolveUmbraHome() {
  const raw = String(process.env.UMBRA_HOME || '').trim();
  if (!raw) return path.join(os.homedir(), '.umbra');
  const expanded = expandHomePrefix(raw);
  if (!path.isAbsolute(expanded)) {
    throw new Error(`UMBRA_HOME must be an absolute path or ~/... (got "${raw}")`);
  }
  return path.resolve(expanded);
}
function configuredFile(value, fallback) {
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  const expanded = expandHomePrefix(raw);
  if (!path.isAbsolute(expanded)) {
    throw new Error(`configured path must be absolute or ~/... (got "${raw}")`);
  }
  return path.resolve(expanded);
}
const UMBRA_HOME = resolveUmbraHome();
const MOD_PASSWORD_FILE = configuredFile(
  process.env.UMBRA_MOD_PASSWORD_FILE,
  path.join(UMBRA_HOME, 'mod-password-hash'),
);
// Owner password: strictly above moderator. Missing file = admin login off.
const ADMIN_PASSWORD_FILE = configuredFile(
  process.env.UMBRA_ADMIN_PASSWORD_FILE,
  path.join(UMBRA_HOME, 'admin-password-hash'),
);
// Local shell-only lockout reset: touching this file clears the global lockout.
const MOD_CLEAR_FILE = configuredFile(
  process.env.UMBRA_MOD_CLEAR_FILE,
  path.join(path.dirname(MOD_PASSWORD_FILE), 'mod-lockout-clear'),
);
const MOD_TTL_MS = envInt('UMBRA_MOD_TTL_MS', 12 * 60 * 60 * 1000);
const MOD_DELAY_MS = envInt('UMBRA_MOD_DELAY_MS', 1000); // constant delay on every login attempt
const MOD_MAX_FAILS = envInt('UMBRA_MOD_MAX_FAILS', 5);
const MOD_FAIL_WINDOW_MS = envInt('UMBRA_MOD_FAIL_WINDOW_MS', 10 * 60 * 1000);
const MOD_LOCK_BASE_MS = envInt('UMBRA_MOD_LOCK_BASE_MS', 60 * 1000);
const MOD_LOCK_MAX_MS = envInt('UMBRA_MOD_LOCK_MAX_MS', 60 * 60 * 1000);
// Test-only fake clock (loopback health port, off unless enabled).
const TEST_CLOCK = process.env.UMBRA_TEST_CLOCK === '1';

// ---------------------------------------------------------------------------
// Clock (real time, plus a test-only offset for time-travel tests)
// ---------------------------------------------------------------------------
let clockOffset = 0;
function now() {
  return Date.now() + clockOffset;
}

// ---------------------------------------------------------------------------
// State (memory only; a restart wipes everything)
// ---------------------------------------------------------------------------
/** @type {Map<string, Room>} */
const rooms = new Map();
const startedAt = now();
// Dead drops: id -> record. Ciphertext/plaintext is deleted on first reveal
// or expiry; a small metadata tombstone (receipt hash + times) is kept so
// the creator's receipt can still report read/expired. Restart wipes all.
const drops = new Map();
const dropCreateTimes = []; // real timestamps, for the global create limit
const dropFailTimes = [];   // real timestamps, for the global failed-reveal limit
const dropCreatedEvents = []; // real timestamps, last-hour diagnostics
const dropBurnedEvents = [];  // real timestamps, last-hour diagnostics

function createRoom(slug, kind = 'private') {
  const room = {
    slug,
    kind, // 'private' (encrypted, invite-based) | 'lobby' (public plaintext)
    createdAt: now(),
    lastActivity: now(),
    messages: [],   // { id (monotonic), cid, handle, color, kind, ..., mod, ts }
    seq: 0,         // last message id
    byCid: new Map(), // client message id -> message id (idempotent sends)
    sessions: new Map(), // sid -> { sid, handle, color, isMod, muted, lastSeen, tokens, lastRefill }
    waiters: new Set(),  // held long-poll requests
    stateVersion: 0,     // bumps on presence/nick/mod/lock/notice changes
    clearCount: 0,       // increments when a moderator clears history
    noticeTimes: new Map(), // handle-lower -> last system-notice timestamp
    handles: new Set(),
    posters: new Map(), // handle -> { ts, color, mod } (no-JS posters)
    // Moderator state lives on sessions (session.isMod + expiry), granted only
    // after a successful password login. There is no per-room token.
    locked: false,
    notice: '',
    bannedSids: new Set(),
    bannedHandles: new Set(),
    mutedHandles: new Set(),
    kickedHandles: new Set(),
  };
  rooms.set(slug, room);
  return room;
}

// The lobby always exists (its messages still expire on the normal TTL;
// the room itself is never evicted, capped, or closable).
function ensureLobby() {
  if (!rooms.has(LOBBY_SLUG)) createRoom(LOBBY_SLUG, 'lobby');
  return rooms.get(LOBBY_SLUG);
}
ensureLobby();

function privateRoomCount() {
  let n = 0;
  for (const room of rooms.values()) {
    if (room.kind !== 'lobby') n += 1;
  }
  return n;
}

function dropReceiptHash(receipt) {
  return createHash('sha256').update(String(receipt), 'utf8').digest('hex');
}

function receiptMatches(record, receipt) {
  if (!record || typeof receipt !== 'string' || !receipt) return false;
  const given = Buffer.from(dropReceiptHash(receipt), 'hex');
  const stored = Buffer.from(record.receiptHash, 'hex');
  return given.length === stored.length && timingSafeEqual(given, stored);
}

function pruneRealWindow(list, windowMs) {
  const cutoff = Date.now() - windowMs;
  while (list.length && list[0] < cutoff) list.shift();
}

function activeDropCount() {
  let n = 0;
  for (const record of drops.values()) {
    if (record.state === 'active') n += 1;
  }
  return n;
}

function expireDropRecord(record, t = now()) {
  if (record.state === 'active' && t >= record.expiresAt) {
    record.ct = null;
    record.iv = null;
    record.text = null;
    record.state = 'expired';
  }
}

function sweepDrops(t = now()) {
  for (const [id, record] of drops) {
    expireDropRecord(record, t);
    const keepUntil = Math.max(record.readAt || 0, record.expiresAt) + DROP_RECEIPT_KEEP_MS;
    if (t > keepUntil) drops.delete(id);
  }
  pruneRealWindow(dropCreatedEvents, 60 * 60 * 1000);
  pruneRealWindow(dropBurnedEvents, 60 * 60 * 1000);
}

function dropCounts() {
  pruneRealWindow(dropCreatedEvents, 60 * 60 * 1000);
  pruneRealWindow(dropBurnedEvents, 60 * 60 * 1000);
  return {
    stored: activeDropCount(),
    createdLastHour: dropCreatedEvents.length,
    burnedLastHour: dropBurnedEvents.length,
  };
}

function randomSlug() {
  let out = '';
  while (out.length < 12) {
    const byte = randomInt(256);
    if (byte < 248) out += SLUG_ALPHABET[byte % SLUG_ALPHABET.length];
  }
  return out;
}

function validSlug(slug) {
  return typeof slug === 'string' && (SLUG_RE.test(slug) || slug === LOBBY_SLUG);
}

// --- moderator password (scrypt file, hot-reloaded) --------------------------
// File format (one line, written by scripts/set-mod-password.sh):
//   scrypt$N$r$p$<salt base64>$<hash base64>
// The plaintext password is never stored, logged, or echoed.
const scryptAsync = promisify(scrypt);
const modGrants = new Map(); // session token -> { role: 'mod'|'admin', expires }
let modRecord = null;
let modRecordRaw = null; // null = not loaded yet
let adminRecord = null;
let adminRecordRaw = null; // null = not loaded yet
let modLockClearSeen = null; // mtime of the lockout-clear file at last check
let modFailures = []; // timestamps (now()-clock) of recent failures
let modLockUntil = 0;
let modLockLevel = 0;

function parseModRecord(raw) {
  if (typeof raw !== 'string') return null;
  const line = raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s && !s.startsWith('#'));
  if (!line) return null;
  const parts = line.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return null;
  if (N < 1024 || N > 1048576 || (N & (N - 1)) !== 0 || r < 1 || r > 8 || p < 1 || p > 4) {
    return null;
  }
  let salt;
  let hash;
  try {
    salt = Buffer.from(parts[4], 'base64');
    hash = Buffer.from(parts[5], 'base64');
  } catch {
    return null;
  }
  if (salt.length < 8 || salt.length > 64 || hash.length < 16 || hash.length > 64) return null;
  return { salt, hash, N, r, p };
}

function revokeRoleSessions(roleToRevoke) {
  for (const [sid, grant] of modGrants) {
    if (grant.role === roleToRevoke) modGrants.delete(sid);
  }
  for (const room of rooms.values()) {
    let changed = false;
    for (const session of room.sessions.values()) {
      if (session.role === roleToRevoke) {
        session.role = null;
        session.isMod = false;
        session.modExpiresAt = null;
        changed = true;
      }
    }
    if (changed) bumpState(room);
  }
}

function readPasswordRecord(file) {
  let raw = '';
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    raw = '';
  }
  return { raw, record: parseModRecord(raw) };
}

// A local shell user (scripts/clear-lockout.sh) touches this file to reset
// the global brute-force lockout. Checked on every config refresh.
function checkLockoutClearFile() {
  let mtime = 0;
  try {
    mtime = statSync(MOD_CLEAR_FILE).mtimeMs;
  } catch {
    mtime = 0;
  }
  if (modLockClearSeen === null) {
    modLockClearSeen = mtime;
    return;
  }
  if (mtime > modLockClearSeen) {
    modLockClearSeen = mtime;
    modFailures = [];
    modLockUntil = 0;
    modLockLevel = 0;
  }
}

// Re-read both password files. A changed hash (rotation, or removal) revokes
// only that role's live sessions immediately.
function refreshPasswordConfig() {
  checkLockoutClearFile();
  if (modRecordRaw === null) {
    const m = readPasswordRecord(MOD_PASSWORD_FILE);
    modRecordRaw = m.raw;
    modRecord = m.record;
    const a = readPasswordRecord(ADMIN_PASSWORD_FILE);
    adminRecordRaw = a.raw;
    adminRecord = a.record;
    return { modRecord, adminRecord };
  }
  if (modRecordRaw !== null) {
    const m = readPasswordRecord(MOD_PASSWORD_FILE);
    if (m.raw !== modRecordRaw) {
      modRecordRaw = m.raw;
      modRecord = m.record;
      modFailures = [];
      modLockUntil = 0;
      modLockLevel = 0;
      revokeRoleSessions('mod');
    }
  }
  if (adminRecordRaw !== null) {
    const a = readPasswordRecord(ADMIN_PASSWORD_FILE);
    if (a.raw !== adminRecordRaw) {
      adminRecordRaw = a.raw;
      adminRecord = a.record;
      modFailures = [];
      modLockUntil = 0;
      modLockLevel = 0;
      revokeRoleSessions('admin');
    }
  }
  return { modRecord, adminRecord };
}

function refreshModConfig() {
  return refreshPasswordConfig().modRecord;
}

function passwordsConfigured() {
  const records = refreshPasswordConfig();
  return records.modRecord !== null || records.adminRecord !== null;
}

function modConfiguredNow() {
  return passwordsConfigured();
}

async function verifyRecord(record, password) {
  if (!record || typeof password !== 'string') return false;
  try {
    const derived = await scryptAsync(password, record.salt, record.hash.length, {
      N: record.N,
      r: record.r,
      p: record.p,
      maxmem: 128 * 1024 * 1024,
    });
    return derived.length === record.hash.length && timingSafeEqual(derived, record.hash);
  } catch {
    return false;
  }
}

async function verifyModPassword(password) {
  return verifyRecord(refreshPasswordConfig().modRecord, password);
}

// Global brute-force state: every visitor looks like the same IP over Tor,
// so the limit is instance-wide.
function recordModFailure() {
  const t = now();
  modFailures = modFailures.filter((ts) => t - ts < MOD_FAIL_WINDOW_MS);
  modFailures.push(t);
  if (modFailures.length >= MOD_MAX_FAILS) {
    const duration = Math.min(MOD_LOCK_MAX_MS, MOD_LOCK_BASE_MS * 2 ** modLockLevel);
    modLockUntil = t + duration;
    modLockLevel = Math.min(modLockLevel + 1, 16);
    modFailures = [];
  }
}

function modLockedOut() {
  return now() < modLockUntil;
}

const sleepReal = (ms) => new Promise((r) => setTimeout(r, ms));

// Constant ~MOD_DELAY_MS total response time on every login attempt, so
// success/failure/lockout are indistinguishable by timing.
async function waitModDelay(startedReal) {
  const wait = MOD_DELAY_MS - (Date.now() - startedReal);
  if (wait > 0) await sleepReal(wait);
}

// A session token's role grant is instance-wide and expires after MOD_TTL_MS.
// Syncing is how "rights in every room" works without tying anything to a
// connection. A session has exactly one role; the client never decides it.
function syncModGrant(session) {
  if (!session) return null;
  const grant = modGrants.get(session.sid);
  if (!grant || grant.expires <= now()) {
    if (grant) modGrants.delete(session.sid);
    session.role = null;
    session.isMod = false;
    session.modExpiresAt = null;
    return null;
  }
  session.role = grant.role;
  session.isMod = true;
  session.modExpiresAt = grant.expires;
  return grant.role;
}

function effectiveRole(session) {
  return session ? syncModGrant(session) : null;
}

function effectiveMod(session) {
  return effectiveRole(session) !== null;
}

function grantRole(session, role) {
  const expires = now() + MOD_TTL_MS;
  modGrants.set(session.sid, { role, expires });
  session.role = role;
  session.isMod = true;
  session.modExpiresAt = expires;
  return expires;
}

function clearModForSid(sid) {
  modGrants.delete(sid);
  for (const room of rooms.values()) {
    const session = room.sessions.get(sid);
    if (session && (session.role || session.isMod)) {
      session.role = null;
      session.isMod = false;
      session.modExpiresAt = null;
      bumpState(room);
    }
  }
}

function formField(value) {
  // formbody can yield an array when a field name repeats (the composer has
  // both a JS-filled hidden field and a noscript-visible one). Take the
  // first non-empty string.
  if (Array.isArray(value)) {
    const found = value.find((v) => typeof v === 'string' && v.trim());
    return found ? found.trim() : '';
  }
  return typeof value === 'string' ? value.trim() : '';
}

function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function sanitizePlain(input) {
  if (typeof input !== 'string') return null;
  const text = input.replace(/\r\n/g, '\n').replace(/\u0000/g, '').trim();
  if (!text || text.length > MAX_PLAINTEXT) return null;
  return text;
}

// ---------------------------------------------------------------------------
// Presence: last-seen timestamps, never connection state
// ---------------------------------------------------------------------------
function presenceState(lastSeen, t = now()) {
  const age = t - lastSeen;
  if (age < ACTIVE_MS) return 'active';
  if (age < GONE_MS) return 'away';
  return 'gone';
}

// Full five-state derivation for a session. Timestamps only: joinedAt (first
// handle), lastSeen (any request), lastActiveAt (throttled interaction flag
// or a send), visible (last reported tab visibility), leftAt (beacon leave).
function isAbandoned(session, t = now()) {
  if (session.leftAt != null) return false;
  const interactAge = t - (session.lastActiveAt ?? session.joinedAt ?? session.lastSeen);
  // Explicitly hidden (vis=0) + no interaction: polling must not keep it alive.
  // A visibly-present tab goes idle but is never abandoned; unknown
  // visibility falls back to silence-based away.
  const awayLike =
    session.visible === false ||
    (session.visible == null && t - session.lastSeen >= AWAY_SILENCE_MS);
  return awayLike && interactAge >= ABANDON_MS;
}

function sessionPresenceState(session, t = now()) {
  if (session.leftAt != null) return 'gone'; // hidden now; record kept for grace
  const seenAge = t - session.lastSeen;
  if (seenAge >= GONE_MS) return 'gone';
  // Hidden (or silent) + no real interaction for ABANDON_MS counts as left,
  // even if polls keep refreshing lastSeen.
  if (isAbandoned(session, t)) return 'gone';
  if (session.visible === false) return 'away';
  if (session.joinedAt != null && t - session.joinedAt < JOINED_MS) return 'joined';
  if (seenAge >= AWAY_SILENCE_MS) return 'away';
  if (!session.hasActivitySignal) {
    // No-JS / poll-only fallback: polling itself counts as activity.
    return 'active';
  }
  const interactAge = t - (session.lastActiveAt ?? session.lastSeen);
  return interactAge < ACTIVE_MS ? 'active' : 'idle';
}

function presenceReason(session, state, t = now()) {
  if (state === 'joined') return 'joined within the last 30s';
  if (state === 'away') {
    return session.visible === false ? 'tab hidden' : 'no poll for 60s+';
  }
  if (state === 'idle') return 'no interaction for 2m+ (still polling, tab visible)';
  if (state === 'active') {
    return session.hasActivitySignal ? 'interacted recently' : 'polling (no activity signal)';
  }
  return state;
}

// No-JS posters have no activity signal: joined briefly, then active while
// recent, away after a minute of silence, gone after GONE_MS.
function posterPresenceState(poster, t = now()) {
  const age = t - (poster?.ts ?? 0);
  if (age >= GONE_MS) return 'gone';
  if (poster?.joinedAt != null && t - poster.joinedAt < JOINED_MS) return 'joined';
  if (age >= AWAY_SILENCE_MS) return 'away';
  return 'active';
}

// Every unique member with its presence state. Sessions are keyed by session
// token; no-JS posters by handle. Handles are deduped.
function presentMembers(room, { includeSid = false } = {}) {
  const t = now();
  const members = [];
  const seen = new Set();
  for (const session of room.sessions.values()) {
    const s = sessionPresenceState(session, t);
    if (s === 'gone' || !session.handle || seen.has(session.handle)) continue;
    seen.add(session.handle);
    members.push({
      handle: session.handle,
      color: session.color,
      mod: effectiveRole(session) !== null,
      role: effectiveRole(session),
      state: s,
      muted: session.muted === true,
      kind: 'session',
      ...(includeSid
        ? {
            sid: session.sid,
            role: effectiveRole(session),
            sinceInteractionSec: Math.max(0, Math.round((t - (session.lastActiveAt ?? session.lastSeen)) / 1000)),
            sincePollSec: Math.max(0, Math.round((t - session.lastSeen) / 1000)),
            visible: session.visible,
            reason: presenceReason(session, s, t),
          }
        : {}),
    });
  }
  for (const [handle, poster] of room.posters) {
    const s = posterPresenceState(poster, t);
    if (s === 'gone') continue;
    if (seen.has(handle)) continue;
    seen.add(handle);
    members.push({
      handle,
      color: poster?.color ?? 0,
      mod: poster?.mod === true,
      role: poster?.mod === true ? 'mod' : null,
      state: s,
      muted: room.mutedHandles.has(handle),
      kind: 'plain',
      ...(includeSid
        ? {
            sid: null,
            role: poster?.mod === true ? 'mod' : null,
            sinceInteractionSec: Math.max(0, Math.round((t - (poster?.ts ?? t)) / 1000)),
            sincePollSec: Math.max(0, Math.round((t - (poster?.ts ?? t)) / 1000)),
            visible: null,
            reason: 'no-JS poster (last post)',
          }
        : {}),
    });
  }
  return members;
}

function presenceCounts(room) {
  let here = 0;
  let away = 0;
  for (const member of presentMembers(room)) {
    if (member.state === 'away') away += 1;
    else here += 1; // joined + active + idle
  }
  return { here, away };
}

function presenceOf(room) {
  // Header count = joined + active + idle. Away is reported separately.
  return presenceCounts(room).here;
}

function publicMembers(room) {
  return presentMembers(room).map((m) => ({
    handle: m.handle,
    color: m.color,
    mod: m.mod,
    role: m.role || null,
    state: m.state,
    kind: m.kind,
  }));
}

function modMembers(room) {
  return presentMembers(room, { includeSid: true });
}

function roomSummaries() {
  return [...rooms.values()]
    .sort((a, b) => {
      if (a.kind === 'lobby') return -1;
      if (b.kind === 'lobby') return 1;
      return b.lastActivity - a.lastActivity;
    })
    .slice(0, 24)
    .map((r) => ({ slug: r.slug, count: r.messages.filter((m) => m.kind !== 'system').length, kind: r.kind }));
}

// ---------------------------------------------------------------------------
// Onion address
// ---------------------------------------------------------------------------
const envOnion = (process.env.UMBRA_ONION_ADDRESS || process.env.ONION_ADDRESS || '').trim();
let onion = /^[a-z2-7]{56}\.onion$/.test(envOnion) ? envOnion : null;

async function readOnion() {
  if (onion) return;
  try {
    const text = await readFile(ONION_HOSTNAME_FILE, 'utf8');
    const candidate = text.trim();
    if (/^[a-z2-7]{56}\.onion$/.test(candidate)) {
      onion = candidate;
      console.log(`[umbra] onion service ready: http://${onion}`);
    }
  } catch {
    /* tor has not written the hostname yet; keep polling */
  }
}

if (onion) console.log(`[umbra] onion service ready: http://${onion}`);
await readOnion();
const onionTimer = setInterval(() => {
  if (onion) {
    clearInterval(onionTimer);
    return;
  }
  readOnion();
}, 3000);
onionTimer.unref?.();

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------
const app = Fastify({
  logger: false,
  trustProxy: false,
  bodyLimit: 32 * 1024,
});

await app.register(formbody);

app.addHook('onSend', async (_req, reply, payload) => {
  reply.header(
    'Content-Security-Policy',
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
  );
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Cache-Control', 'no-store');
  reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), interest-cohort=()');
  reply.header('Cross-Origin-Opener-Policy', 'same-origin');
  reply.header('X-Frame-Options', 'DENY');
  return payload;
});

await app.register(fastifyStatic, {
  root: path.join(__dirname, '..', 'public'),
  index: false,
  cacheControl: false,
  immutable: false,
  etag: false,
  lastModified: false,
});

// --- helpers ----------------------------------------------------------------
function originAllowed(req) {
  const origin = req.headers.origin;
  // No Origin header, or "null": normal for same-origin form posts without
  // JavaScript (and some Tor Browser configurations). There is no ambient
  // authority to ride: anonymous posts carry no credentials, and the session
  // cookie is SameSite=Strict, so a cross-site request never receives it.
  if (!origin || origin === 'null') return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Sessions: a random token in an HttpOnly SameSite=Strict cookie scoped to the
// room path (sessionStorage `sid` param as fallback when cookies are blocked).
// The token owns nickname, color, moderator state, mute and ban. Nothing is
// tied to a TCP connection, so dropped requests cannot change identity.
// ---------------------------------------------------------------------------
function cookieHeader(room, token) {
  // Path=/ so the same session token (and its moderator grant) works in
  // every room and on the global /mod/login endpoint.
  void room;
  return `${COOKIE_NAME}=${token}; HttpOnly; Path=/; Max-Age=${COOKIE_MAX_AGE}; SameSite=Strict`;
}

function requestToken(req, fallbackToken = '') {
  const fromCookie = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (fromCookie && SID_RE.test(fromCookie)) return fromCookie;
  const fromQuery = typeof req.query?.sid === 'string' ? req.query.sid : '';
  if (fromQuery && SID_RE.test(fromQuery)) return fromQuery;
  if (fallbackToken && SID_RE.test(fallbackToken)) return fallbackToken;
  return null;
}

// Resolve (or create) the caller's session. Returns { banned } for a banned
// token, otherwise { session, token, minted }.
function ensureSession(req, reply, room, { touch = true, bodyToken = '' } = {}) {
  refreshPasswordConfig();
  let token = requestToken(req, bodyToken);
  let minted = false;
  if (!token) {
    token = randomBytes(24).toString('base64url');
    minted = true;
  }
  if (room.bannedSids.has(token)) return { banned: true, token };

  let session = room.sessions.get(token);
  if (!session) {
    session = {
      sid: token,
      handle: null,
      color: null,
      isMod: false,
      role: null,
      modExpiresAt: null,
      muted: false,
      lastSeen: now(),
      lastActiveAt: null,
      joinedAt: null,
      visible: null,
      hasActivitySignal: false,
      reportedState: null,
      leftAt: null,
      lastHandle: null,
      lastNickChangeAt: 0,
      tokens: RATE_BURST,
      lastRefill: now(),
    };
    room.sessions.set(token, session);
  }
  syncModGrant(session);
  if (touch) {
    // A real request resumes a beacon-left session (grace cancelled).
    session.leftAt = null;
    session.lastSeen = now();
  }
  if (minted) reply.header('set-cookie', cookieHeader(room, token));
  return { session, token, minted };
}

// Client-reported interaction/visibility, piggybacked on normal requests.
// The client can never set its own state: the server only records timestamps
// (throttled) and derives joined/active/idle/away/left from them.
function applyActivitySignal(session, source) {
  if (!session || !source || typeof source !== 'object') return;
  const vis = source.vis;
  if (vis === '1' || vis === 'true' || vis === true) {
    session.visible = true;
    session.hasActivitySignal = true;
  } else if (vis === '0' || vis === 'false' || vis === false) {
    session.visible = false;
    session.hasActivitySignal = true;
  }
  const act = source.act;
  if (act === '1' || act === 'true' || act === true) {
    session.hasActivitySignal = true;
    const t = now();
    if (session.lastActiveAt == null || t - session.lastActiveAt >= ACTIVITY_THROTTLE_MS) {
      session.lastActiveAt = t;
    }
  }
}

// System lines ("<nick> joined" / "<nick> left"): server-generated, plain
// text only (just the nickname), monotonic ids like real messages, same 24h
// TTL, rate-limited to one notice per person per NOTICE_MIN_MS.
function emitSystemNotice(room, type, handle, previousHandle = null) {
  if (!handle) return;
  const key = String(previousHandle || handle).toLowerCase();
  const t = now();
  if (t - (room.noticeTimes.get(key) || 0) < NOTICE_MIN_MS) return;
  room.noticeTimes.set(key, t);
  room.seq += 1;
  const msg = {
    id: room.seq,
    cid: null,
    handle,
    color: 0,
    kind: 'system',
    text:
      type === 'join'
        ? `${handle} joined`
        : type === 'leave'
          ? `${handle} left`
          : `${previousHandle} is now ${handle}`,
    mod: false,
    ts: t,
  };
  room.messages.push(msg);
  room.lastActivity = t;
  if (room.messages.length > MAX_MESSAGES_PER_ROOM) {
    room.messages.splice(0, room.messages.length - MAX_MESSAGES_PER_ROOM);
  }
  bumpState(room);
}

function sessionColor(session, wantColor) {
  if (session.color != null) return session.color;
  const n = Number(wantColor);
  session.color = Number.isInteger(n) && n >= 0 && n < COLORS ? n : randomInt(COLORS);
  return session.color;
}

// --- chosen names -----------------------------------------------------------
// First-come-first-served per room. A name exists only once a session
// confirms one (claimName); there is no automatic assignment anywhere.
// Uniqueness is case-insensitive and skeleton-based (see words.js), and
// the check-and-set in claimName is fully synchronous, so simultaneous
// submissions produce exactly one winner. A name stays taken while its
// holder is present or away, and is released at the same points the
// sweeper deletes gone sessions (leave grace expiry, silence past
// GONE_MS, or abandonment).
const NICK_CHANGE_COOLDOWN_MS = 5 * 60 * 1000;
const LAST_NAME_COOKIE = 'umbra_last_name';

function sessionNameLive(session, t = now()) {
  if (!session || !session.handle) return false;
  if (session.leftAt != null) return t - session.leftAt < LEAVE_GRACE_MS;
  if (t - session.lastSeen >= GONE_MS) return false;
  if (isAbandoned(session, t)) return false;
  return true;
}

function nameTakenBy(room, skeleton, exceptSession) {
  if (!skeleton) return true;
  const t = now();
  for (const s of room.sessions.values()) {
    if (s !== exceptSession && s.handle && sessionNameLive(s, t) && nameSkeleton(s.handle) === skeleton) {
      return true;
    }
  }
  for (const [handle, poster] of room.posters) {
    if (posterPresenceState(poster, t) !== 'gone' && nameSkeleton(handle) === skeleton) {
      return true;
    }
  }
  return false;
}

function lastNameCookieHeader(handle) {
  return `${LAST_NAME_COOKIE}=${encodeURIComponent(handle)}; HttpOnly; Path=/; Max-Age=${COOKIE_MAX_AGE}; SameSite=Strict`;
}

function appendSetCookie(reply, value) {
  const existing = reply.getHeader('set-cookie');
  if (!existing) {
    reply.header('set-cookie', value);
  } else {
    reply.header('set-cookie', [...[].concat(existing), value]);
  }
}

function suggestedNameFor(room, session, req) {
  if (req?.query?.random === '1') {
    for (let i = 0; i < 16; i += 1) {
      const candidate = randomHandle();
      if (isValidNick(candidate) && !nameTakenBy(room, nameSkeleton(candidate), session)) {
        return candidate;
      }
    }
    return '';
  }
  const candidates = [];
  if (session?.lastHandle) candidates.push(session.lastHandle);
  if (typeof req?.query?.h === 'string') candidates.push(req.query.h);
  const cookieValue = parseCookies(req?.headers?.cookie)[LAST_NAME_COOKIE];
  if (cookieValue) {
    try {
      candidates.push(decodeURIComponent(cookieValue));
    } catch {
      /* malformed cookie: ignore */
    }
  }
  for (const candidate of candidates) {
    const name = typeof candidate === 'string' ? candidate.trim() : '';
    if (name && isValidNick(name) && !nameTakenBy(room, nameSkeleton(name), session)) {
      return name;
    }
  }
  return '';
}

// Claim (first join) or change a session's name. Synchronous check-and-set:
// no await exists between the taken check and the assignment, so racing
// submissions have exactly one winner. Returns {ok:false} uniformly for
// invalid, reserved, taken or confusable names — callers surface only
// NAME_TAKEN_MESSAGE and never reveal who holds a name or why it failed.
function claimName(room, session, rawName) {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!name || !NICK_RE.test(name) || isReservedHandle(name)) return { ok: false };
  if (session.handle === name) return { ok: true, handle: name, changed: false, joined: false };
  if (nameTakenBy(room, nameSkeleton(name), session)) return { ok: false };
  const previous = session.handle;
  sessionColor(session);
  if (previous) {
    room.handles.delete(previous);
    session.lastHandle = previous;
  }
  session.handle = name;
  room.handles.add(name);
  if (session.joinedAt == null) session.joinedAt = now();
  if (session.lastActiveAt == null) session.lastActiveAt = session.joinedAt;
  if (!previous) {
    emitSystemNotice(room, 'join', name);
  } else {
    session.lastNickChangeAt = now();
    emitSystemNotice(room, 'rename', name, previous);
  }
  return { ok: true, handle: name, changed: !!previous, joined: !previous, previous };
}

// --- room state notifications ----------------------------------------------
function bumpState(room) {
  room.stateVersion += 1;
  wakeWaiters(room);
}

function wakeWaiters(room) {
  if (!room.waiters.size) return;
  for (const waiter of [...room.waiters]) {
    room.waiters.delete(waiter);
    waiter.finish();
  }
}

function publicMessage(m) {
  const base = {
    id: m.id,
    handle: m.handle,
    color: m.color,
    kind: m.kind,
    role: m.role || (m.mod === true ? 'mod' : null),
    mod: m.mod === true,
    ts: m.ts,
  };
  if (m.kind === 'enc') return { ...base, iv: m.iv, ct: m.ct };
  if (m.kind === 'plain' || m.kind === 'system') return { ...base, text: m.text };
  return base; // removed tombstone
}

function buildPoll(room, sinceRaw, session, sinceVersion) {
  const since = Number.parseInt(String(sinceRaw ?? ''), 10);
  const validSince = Number.isInteger(since) && since >= 0;

  const messages = [];
  const removed = [];
  for (const m of room.messages) {
    if (!validSince || m.id > since) {
      messages.push(publicMessage(m));
    } else if (m.kind === 'removed') {
      // Clients that already got this message need to learn it was removed.
      removed.push(m.id);
    }
  }

  const version = Number(sinceVersion);
  const payload = {
    ok: true,
    sid: session.sid,
    modConfigured: modRecord !== null || adminRecord !== null,
    v: room.stateVersion,
    cursor: room.seq,
    messages: messages.slice(-200),
    removed,
    cleared: room.clearCount,
    presence: (() => {
      const counts = presenceCounts(room);
      return { n: counts.here, here: counts.here, away: counts.away, members: publicMembers(room) };
    })(),
    you: {
      handle: session.handle,
      color: session.color,
      role: effectiveRole(session),
      mod: effectiveRole(session) !== null,
      muted: session.muted === true,
    },
    locked: room.locked === true,
    notice: room.notice,
    hasNews:
      messages.length > 0 ||
      !Number.isFinite(version) ||
      version !== room.stateVersion,
  };
  if (effectiveMod(session)) payload.modMembers = modMembers(room);
  return payload;
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------
// The front door: a static landing page. Visiting "/" creates no session, no
// cookie and no presence entry — the lobby still lives at /r/lobby.
app.get('/', async (_req, reply) => {
  reply.type('text/html; charset=utf-8');
  return landingPage({ onion, spaces: SPACES });
});

app.get('/welcome', async (_req, reply) => {
  return reply.code(303).header('location', '/').send();
});

// ---------------------------------------------------------------------------
// Retained for the Transmissions admin reload (Phase 2). The Guide
// routes are retired; this admin-cookie check is reused as-is there.
// Admin check WITHOUT minting a session: cookie token only (never the
// query-string sid), looked up in the same grant table mod login uses.
function hasAdminCookie(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!token || !SID_RE.test(token)) return false;
  refreshPasswordConfig();
  const grant = modGrants.get(token);
  if (!grant || grant.expires <= now()) {
    if (grant) modGrants.delete(token);
    return false;
  }
  return grant.role === 'admin';
}

// ---------------------------------------------------------------------------
// Transmissions: deterministic noise from a local secret seed, plus written
// transmissions from ~/.umbra/transmissions/ (outside the repo). Computed
// on request from the clock — no timers, no database. The seed file is
// created on first start if missing and is never overwritten or logged.
// ---------------------------------------------------------------------------
const STATION_SEED_FILE =
  process.env.UMBRA_STATION_SEED_FILE || path.join(os.homedir(), '.umbra', 'station-seed');
const TRANSMISSIONS_DIR =
  process.env.UMBRA_TRANSMISSIONS_DIR || path.join(os.homedir(), '.umbra', 'transmissions');

let stationSeed;
try {
  stationSeed = loadOrCreateSeed(STATION_SEED_FILE);
} catch (err) {
  console.error(`[station] seed unavailable (${err && err.message ? err.message : 'error'}); using an ephemeral seed for this process`);
  stationSeed = ephemeralSeedKey();
}

const writtenStore = createContentStore({
  load: () => loadWrittenTransmissions(TRANSMISSIONS_DIR),
  label: 'transmissions',
  onLoad: (items) => console.log(`[transmissions] loaded ${items.length} written transmission(s)`),
});
writtenStore.loadInitial();

function decorateTransmission(item, nowMs) {
  return item
    ? { ...item, formatted: formatTimestamp(item.timestamp), relative: formatRelative(item.timestamp, nowMs) }
    : null;
}

function stationFeed(nowMs) {
  const feed = buildFeed(stationSeed, writtenStore.get() || [], nowMs);
  return {
    latest: decorateTransmission(feed.latest, nowMs),
    archive: feed.archive.map((item) => decorateTransmission(item, nowMs)),
  };
}

// Global decode rate limit: every visitor arrives via Tor looking like the
// same client, so attempts are counted instance-wide, never per-session.
// Every attempt pays the same small constant delay first.
const DECODE_WINDOW_MS = 60_000;
const DECODE_MAX_PER_WINDOW = 10;
const DECODE_DELAY_MS = 250;
let decodeTimes = [];
async function decodeGate() {
  const now = Date.now();
  decodeTimes = decodeTimes.filter((t) => now - t < DECODE_WINDOW_MS);
  const limited = decodeTimes.length >= DECODE_MAX_PER_WINDOW;
  decodeTimes.push(now);
  await new Promise((resolve) => setTimeout(resolve, DECODE_DELAY_MS));
  return limited;
}

app.post('/transmissions/reload', async (req, reply) => {
  if (!originAllowed(req)) {
    reply.code(403).type('text/html; charset=utf-8');
    return simplePage({
      onion,
      title: 'Reload refused',
      body: '<h1 class="tx-title">Reload refused</h1><p>The request origin did not match this site.</p><p><a href="/transmissions">Back to transmissions</a></p>',
    });
  }
  if (!hasAdminCookie(req)) {
    reply.code(403).type('text/html; charset=utf-8');
    return simplePage({
      onion,
      title: 'Reload refused',
      body: '<h1 class="tx-title">Admins only</h1><p>Reloading written transmissions requires an admin login.</p><p><a href="/transmissions">Back to transmissions</a></p>',
    });
  }
  const result = writtenStore.reload();
  if (result.ok) {
    return reply.code(303).header('location', '/transmissions').send();
  }
  const err = result.error;
  reply.code(422).type('text/html; charset=utf-8');
  const detail =
    err instanceof ContentError
      ? `<p class="guide-error">Content problem in <code>${esc(err.file)}</code><br>Field: <code>${esc(err.field)}</code><br>${esc(err.reason)}</p>`
      : '<p class="guide-error">Written transmissions could not be loaded.</p>';
  return simplePage({
    onion,
    title: 'Reload failed',
    body: `<h1 class="tx-title">Reload failed</h1><p>${writtenStore.get() ? 'The previously loaded transmissions are still live.' : 'No written transmissions are loaded.'} Fix the problem below, then reload again.</p>${detail}<p><a href="/transmissions">Back to transmissions</a></p>`,
  });
});

app.get('/transmissions', async (req, reply) => {
  reply.type('text/html; charset=utf-8');
  const now = Date.now();
  const feed = stationFeed(now);
  return transmissionsPage({
    onion,
    latest: feed.latest,
    archive: feed.archive,
    isAdmin: hasAdminCookie(req),
  });
});

app.get('/transmissions/:id', async (req, reply) => {
  const now = Date.now();
  const item = findTransmission(stationSeed, writtenStore.get() || [], req.params.id, now);
  if (!item) {
    reply.code(404).type('text/html; charset=utf-8');
    return notFoundPage({ onion, rooms: roomSummaries() });
  }
  reply.type('text/html; charset=utf-8');
  const feed = stationFeed(now);
  return transmissionsPage({
    onion,
    latest: feed.latest,
    archive: feed.archive,
    selected: decorateTransmission(item, now),
    isAdmin: hasAdminCookie(req),
  });
});

app.post('/transmissions/:id/decode', async (req, reply) => {
  const limited = await decodeGate();
  const now = Date.now();
  const item = findTransmission(stationSeed, writtenStore.get() || [], req.params.id, now);
  if (!item) {
    reply.code(404).type('text/html; charset=utf-8');
    return notFoundPage({ onion, rooms: roomSummaries() });
  }
  const decorated = decorateTransmission(item, now);
  const feed = stationFeed(now);
  if (limited) {
    reply.code(429).type('text/html; charset=utf-8');
    return transmissionsPage({
      onion,
      latest: feed.latest,
      archive: feed.archive,
      selected: decorated,
      decoded: null,
      rateLimited: true,
      isAdmin: hasAdminCookie(req),
    });
  }
  const key = formField(req.body?.key);
  const decoded = decodeGroups(item.groups, key);
  reply.type('text/html; charset=utf-8');
  return transmissionsPage({
    onion,
    latest: feed.latest,
    archive: feed.archive,
    selected: decorated,
    decoded,
    isAdmin: hasAdminCookie(req),
  });
});

app.get('/r/:slug', async (req, reply) => {
  const { slug } = req.params;
  const room = validSlug(slug) ? rooms.get(slug) : null;
  if (!room) {
    reply.code(404).type('text/html; charset=utf-8');
    return notFoundPage({ onion, rooms: roomSummaries() });
  }

  const resolved = ensureSession(req, reply, room);
  if (resolved.banned) {
    reply.code(403).type('text/html; charset=utf-8');
    return errorPage({
      onion,
      rooms: roomSummaries(),
      status: 403,
      message: 'You are banned from this room.',
    });
  }
  const { session } = resolved;

  // No chosen name yet: the name screen, before any join. The session
  // exists (cookie) but is not present, listed, counted, or noticed
  // until a name is accepted. The ?h= left by an older no-JS refresh is
  // only ever a suggestion in the field, never an assignment.
  if (!session.handle) {
    reply.type('text/html; charset=utf-8');
    return nameScreenPage({
      onion,
      rooms: roomSummaries(),
      room,
      suggested: suggestedNameFor(room, session, req),
      error: req.query?.nameError === 'taken' ? NAME_TAKEN_MESSAGE : '',
    });
  }
  const handle = session.handle;
  const color = sessionColor(session);

  reply.type('text/html; charset=utf-8');
  const counts = presenceCounts(room);
  return roomPage({
    onion,
    rooms: roomSummaries(),
    room,
    handle,
    color,
    present: counts.here,
    away: counts.away,
    members: publicMembers(room),
    notice: room.notice,
    locked: room.locked === true,
    kind: room.kind,
    refreshSeconds: NOJS_REFRESH_S,
    role: effectiveRole(session),
    isMod: effectiveMod(session),
    modConfigured: modRecord !== null || adminRecord !== null,
    nameError: req.query?.nameError === 'taken',
  });
});

// ---------------------------------------------------------------------------
// Room creation
// ---------------------------------------------------------------------------
let createWindow = Date.now();
let createCount = 0;

function allowCreate() {
  const nowMs = Date.now();
  if (nowMs - createWindow > 60_000) {
    createWindow = nowMs;
    createCount = 0;
  }
  if (createCount >= MAX_CREATES_PER_MIN) return false;
  createCount += 1;
  return true;
}

app.post('/rooms', async (req, reply) => {
  if (!originAllowed(req)) return reply.code(403).send();
  if (!allowCreate()) {
    return reply
      .code(429)
      .type('text/html; charset=utf-8')
      .send(errorPage({ onion, rooms: roomSummaries(), status: 429 }));
  }

  const requested = typeof req.body?.slug === 'string' ? req.body.slug.toLowerCase() : '';
  const slug = validSlug(requested) && requested !== LOBBY_SLUG ? requested : randomSlug();

  if (!rooms.has(slug) && privateRoomCount() >= MAX_ROOMS) {
    return reply
      .code(503)
      .type('text/html; charset=utf-8')
      .send(errorPage({ onion, rooms: roomSummaries(), status: 503 }));
  }

  if (rooms.has(slug)) {
    return reply.code(303).header('location', `/r/${slug}`).send();
  }

  createRoom(slug, 'private');
  return reply.code(303).header('location', `/r/${slug}`).send();
});

app.post('/api/rooms', async (req, reply) => {
  if (!originAllowed(req)) return reply.code(403).send({ error: 'origin' });
  if (!allowCreate()) return reply.code(429).send({ error: 'slow down' });

  const requested = typeof req.body?.slug === 'string' ? req.body.slug.toLowerCase() : '';
  if (!validSlug(requested) || requested === LOBBY_SLUG) {
    return reply.code(400).send({ error: 'slug' });
  }
  if (rooms.has(requested)) return reply.code(409).send({ error: 'taken' });
  if (privateRoomCount() >= MAX_ROOMS) return reply.code(503).send({ error: 'capacity' });

  createRoom(requested, 'private');
  return reply.code(201).send({ slug: requested });
});

// ---------------------------------------------------------------------------
// Long-poll endpoint: the primary transport
// ---------------------------------------------------------------------------
app.get('/r/:slug/poll', async (req, reply) => {
  const { slug } = req.params;
  const room = validSlug(slug) ? rooms.get(slug) : null;
  if (!room) return reply.code(404).send({ ok: false, error: 'no room' });

  // Touching here refreshes presence; a failed/aborted request that never
  // reaches this handler changes nothing, and nothing is tied to a socket.
  const resolved = ensureSession(req, reply, room);
  if (resolved.banned) return reply.code(403).send({ ok: false, error: 'banned' });
  const { session } = resolved;

  if (!session.handle) {
    // Unnamed sessions poll for nothing: no messages leak before joining,
    // and they are never counted as present.
    const counts = presenceCounts(room);
    return reply.send({
      ok: true,
      needsName: true,
      sid: session.sid,
      modConfigured: modRecord !== null || adminRecord !== null,
      v: room.stateVersion,
      cursor: room.seq,
      messages: [],
      removed: [],
      cleared: room.clearCount,
      presence: { n: counts.here, here: counts.here, away: counts.away, members: publicMembers(room) },
      you: {
        handle: null,
        color: session.color,
        role: effectiveRole(session),
        mod: effectiveRole(session) !== null,
        muted: false,
      },
      locked: room.locked === true,
      notice: room.notice,
    });
  }
  const beforeSignalState = sessionPresenceState(session);
  applyActivitySignal(session, req.query);
  if (sessionPresenceState(session) !== beforeSignalState) {
    // e.g. tab hidden -> away: wake every held poll with the new state now.
    session.reportedState = sessionPresenceState(session);
    bumpState(room);
  }
  const since = req.query?.since ?? '';
  const version = req.query?.v ?? '';

  const immediate = buildPoll(room, since, session, version);
  if (immediate.hasNews || room.waiters.size >= MAX_WAITERS_PER_ROOM) {
    delete immediate.hasNews;
    return reply.send(immediate);
  }

  // Hold the request until something happens (message, presence, mod action)
  // or the timeout expires. Each waiter re-builds its own snapshot, so every
  // client gets exactly what it has not seen yet. A dropped request (Tor or
  // client abort) releases its waiter immediately and changes nothing else.
  return await new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reply.raw.removeListener('close', onAbort);
      const payload = buildPoll(room, since, session, version);
      delete payload.hasNews;
      resolve(payload);
    };
    const onAbort = () => {
      room.waiters.delete(waiter);
      finish();
    };
    const timer = setTimeout(() => {
      room.waiters.delete(waiter);
      finish();
    }, POLL_MS);
    timer.unref?.();
    const waiter = { session, since, version, finish };
    reply.raw.on('close', onAbort);
    room.waiters.add(waiter);
  });
});

// ---------------------------------------------------------------------------
// Explicit leave (navigator.sendBeacon on pagehide / tab hidden). The session
// disappears from listings immediately; resuming within LEAVE_GRACE_MS (any
// poll/send/page touching the session) cancels the leave. The record itself
// is deleted by the sweeper once the grace expires.
// ---------------------------------------------------------------------------
app.post('/r/:slug/leave', async (req, reply) => {
  const room = validSlug(req.params.slug) ? rooms.get(req.params.slug) : null;
  if (!room) return reply.code(404).send({ ok: false, error: 'no room' });

  const resolved = ensureSession(req, reply, room, {
    touch: false,
    bodyToken: formField(req.body?.sid),
  });
  if (resolved.banned) return reply.code(204).send();
  const session = resolved.session;
  if (resolved.minted || !session) return reply.code(204).send();

  session.leftAt = now();
  session.lastSeen = session.leftAt;
  bumpState(room);
  return reply.send({ ok: true });
});

// ---------------------------------------------------------------------------
// Send endpoint (JSON for the JS client, urlencoded for the no-JS page).
// Idempotent: a repeated client message id returns the original message id.
// ---------------------------------------------------------------------------
function refillSession(session) {
  const t = now();
  const elapsed = (t - session.lastRefill) / 1000;
  session.tokens = Math.min(RATE_BURST, session.tokens + elapsed * RATE_PER_SEC);
  session.lastRefill = t;
  if (session.tokens < 1) return false;
  session.tokens -= 1;
  return true;
}

function acceptEnvelope(input) {
  if (!input || typeof input !== 'object') return null;
  if (input.k === 'aes-gcm') {
    const iv = String(input.iv || '');
    const ct = String(input.ct || '');
    if (!/^[A-Za-z0-9_-]{16}$/.test(iv)) return null;
    if (ct.length < 8 || ct.length > MAX_ENVELOPE || !/^[A-Za-z0-9_-]+$/.test(ct)) return null;
    return { kind: 'enc', iv, ct };
  }
  if (typeof input.p === 'string') {
    const text = sanitizePlain(input.p);
    if (!text) return null;
    return { kind: 'plain', text };
  }
  return null;
}

async function handleSend(req, reply) {
  if (!originAllowed(req)) return reply.code(403).send({ ok: false, error: 'origin' });

  const { slug } = req.params;
  const room = validSlug(slug) ? rooms.get(slug) : null;
  if (!room) {
    reply.code(404).type('text/html; charset=utf-8');
    return notFoundPage({ onion, rooms: roomSummaries() });
  }

  const resolved = ensureSession(req, reply, room);
  if (resolved.banned) {
    return reply.code(403).send({ ok: false, error: 'banned' });
  }
  const { session } = resolved;

  if (!session.handle) {
    // Sending never assigns a name: joining happens only on the name
    // screen. (Renames happen via /nick only, never via send fields.)
    if (/application\/json/.test(String(req.headers['content-type'] || ''))) {
      return reply.code(409).send({ ok: false, error: 'name-required' });
    }
    return reply.code(303).header('location', `/r/${room.slug}`).send();
  }

  applyActivitySignal(session, req.body);
  if (session.muted) return reply.code(403).send({ ok: false, error: 'muted' });
  if (room.locked && !effectiveMod(session)) {
    return reply.code(403).send({ ok: false, error: 'room locked' });
  }
  if (!refillSession(session)) {
    return reply.code(429).send({ ok: false, error: 'slow down' });
  }

  // Idempotency: a retried request with the same client id never duplicates.
  const cid = formField(req.body?.cid);
  if (cid && CID_RE.test(cid) && room.byCid.has(cid)) {
    return reply.send({ ok: true, id: room.byCid.get(cid), duplicate: true });
  }

  // Envelope: JSON clients send `m` ({k,iv,ct} or {p}); no-JS forms send text.
  let envelope = acceptEnvelope(req.body?.m);
  if (!envelope && typeof req.body?.text === 'string') {
    envelope = acceptEnvelope({ p: req.body.text });
  }
  if (!envelope) return reply.code(400).send({ ok: false, error: 'invalid message' });

  // Kind enforcement: private rooms are ciphertext-only, the lobby is
  // plaintext-only.
  if (room.kind === 'lobby' && envelope.kind === 'enc') {
    return reply.code(400).send({ ok: false, error: 'lobby is plaintext only' });
  }
  if (room.kind !== 'lobby' && envelope.kind === 'plain') {
    return reply
      .code(403)
      .send({ ok: false, error: 'private rooms only accept encrypted messages' });
  }

  // Moderator badge comes only from the session's verified flag. Any
  // password/token/role fields in a send body are ignored: POST to
  // /mod/login first.
  const senderRole = effectiveRole(session);
  const isMod = senderRole !== null;

  room.seq += 1;
  const message = {
    id: room.seq,
    cid: cid || null,
    handle: session.handle,
    color: session.color,
    ...envelope,
    // Server-stamped from the verified session state only.
    role: senderRole,
    mod: isMod === true,
    ts: now(),
  };
  session.lastActiveAt = now();
  if (/application\/json/.test(String(req.headers['content-type'] || ''))) {
    session.hasActivitySignal = true;
  }
  room.messages.push(message);
  room.lastActivity = message.ts;
  if (cid) room.byCid.set(cid, message.id);
  if (room.messages.length > MAX_MESSAGES_PER_ROOM) {
    room.messages.splice(0, room.messages.length - MAX_MESSAGES_PER_ROOM);
  }
  room.handles.add(session.handle);
  if (room.kind === 'lobby' && session.handle) room.posters.delete(session.handle);
  wakeWaiters(room);

  const wantsHtml =
    !/application\/json/.test(String(req.headers['content-type'] || '')) &&
    typeof req.body === 'object' &&
    req.body !== null &&
    typeof req.body.text === 'string';
  if (wantsHtml) {
    return reply
      .code(303)
      .header('location', `/r/${room.slug}?h=${encodeURIComponent(session.handle)}&c=${session.color}`)
      .send();
  }
  return reply.send({ ok: true, id: message.id });
}

app.post('/r/:slug/send', handleSend);
app.post('/r/:slug/post', handleSend); // legacy alias for the no-JS form

// ---------------------------------------------------------------------------
// Chosen names: claim on first join, rename afterwards (all rooms).
// POST /r/:slug/nick { nick } — JSON for JS clients, form for no-JS.
// Every rejection (invalid, reserved, taken, confusable, cooldown) uses
// the same generic shape and message, so responses never reveal who
// holds a name or why a candidate failed. Form posts redirect: success
// to the room, failure back to the name screen (unnamed) or the room
// (named) with ?nameError=taken, which renders only the generic text.
// ---------------------------------------------------------------------------
app.post('/r/:slug/nick', async (req, reply) => {
  const isJson = /application\/json/.test(String(req.headers['content-type'] || ''));
  if (!originAllowed(req)) {
    return isJson
      ? reply.code(403).send({ ok: false, error: 'taken' })
      : reply.code(403).type('text/html; charset=utf-8').send('Forbidden');
  }
  const room = validSlug(req.params.slug) ? rooms.get(req.params.slug) : null;
  if (!room) {
    return isJson
      ? reply.code(404).send({ ok: false, error: 'taken' })
      : reply.code(404).type('text/html; charset=utf-8').send('Not found');
  }

  const resolved = ensureSession(req, reply, room);
  if (resolved.banned) {
    return isJson
      ? reply.code(403).send({ ok: false, error: 'taken' })
      : reply.code(403).type('text/html; charset=utf-8').send('Forbidden');
  }
  const { session } = resolved;
  const wasNamed = Boolean(session.handle);

  const fail = () => {
    if (isJson) return reply.send({ ok: false, error: 'taken' });
    return reply
      .code(303)
      .header(
        'location',
        wasNamed
          ? `/r/${room.slug}?nameError=taken`
          : `/r/${room.slug}?nameError=taken`,
      )
      .send();
  };

  const nick = formField(req.body?.nick) || formField(req.body?.handle);
  if (!nick) return fail();
  // Change-name cooldown: 5 minutes per session (initial claim exempt).
  if (
    wasNamed &&
    nick !== session.handle &&
    now() - (session.lastNickChangeAt || 0) < NICK_CHANGE_COOLDOWN_MS
  ) {
    return fail();
  }
  const result = claimName(room, session, nick);
  if (!result.ok) return fail();

  session.lastActiveAt = now();
  appendSetCookie(reply, lastNameCookieHeader(session.handle));
  bumpState(room);
  if (isJson) {
    return reply.send({ ok: true, handle: session.handle, color: session.color });
  }
  return reply.code(303).header('location', `/r/${room.slug}`).send();
});

// ---------------------------------------------------------------------------
// Moderator password login: POST /mod/login (also /r/:slug/mod/login alias).
// The password travels only in the request body. On success the caller's
// session token gets an instance-wide moderator grant (12h); the client
// never decides its own role.
// ---------------------------------------------------------------------------
function loginRoom(req) {
  const slug =
    req.params.slug ||
    formField(req.body?.room) ||
    formField(req.body?.slug) ||
    (typeof req.query?.room === 'string' ? req.query.room : '') ||
    (typeof req.query?.slug === 'string' ? req.query.slug : '');
  return validSlug(slug) ? rooms.get(slug) : null;
}

function wantsHtmlRequest(req) {
  const ct = String(req.headers['content-type'] || '');
  return !ct.includes('application/json');
}

async function handleModLogin(req, reply) {
  const started = Date.now();
  const wantsHtml = wantsHtmlRequest(req);
  const room = loginRoom(req);
  let session = null;

  const fail = async (status, error) => {
    await waitModDelay(started);
    if (wantsHtml && room) {
      reply.code(status).type('text/html; charset=utf-8');
      return modPage({
        onion,
        rooms: roomSummaries(),
        room,
        configured: modRecord !== null || adminRecord !== null,
        role: session ? effectiveRole(session) : null,
        isMod: session ? effectiveMod(session) : false,
        error,
        members: session && effectiveMod(session) ? modMembers(room) : publicMembers(room),
      });
    }
    return reply.code(status).send({ ok: false, error });
  };

  if (!room) return fail(404, 'wrong password');
  if (!originAllowed(req)) return fail(403, 'wrong password');

  const resolved = ensureSession(req, reply, room, {
    touch: false,
    bodyToken: formField(req.body?.sid),
  });
  if (resolved.banned) return fail(401, 'wrong password');
  session = resolved.session;
  const records = refreshPasswordConfig();

  if (modLockedOut()) return fail(429, 'too many attempts, try later');
  if (!records.modRecord && !records.adminRecord) return fail(403, 'mod not configured');

  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  // Both hashes are checked on every attempt (admin first, then mod) so the
  // response time never reveals which one matched — or whether an admin
  // password exists at all. The constant delay pads the total either way.
  let adminOk = false;
  let modOk = false;
  if (records.adminRecord) adminOk = await verifyRecord(records.adminRecord, password);
  if (records.modRecord) modOk = await verifyRecord(records.modRecord, password);
  const role = adminOk ? 'admin' : modOk ? 'mod' : null;

  if (!role) {
    recordModFailure();
    return fail(401, 'wrong password');
  }

  modFailures = [];
  modLockLevel = 0;
  modLockUntil = 0;
  grantRole(session, role);
  session.lastSeen = now();
  reply.header('set-cookie', cookieHeader(room, session.sid));
  bumpState(room);

  await waitModDelay(started);
  if (wantsHtml) {
    return reply.code(303).header('location', `/r/${room.slug}`).send();
  }
  return reply.send({ ok: true, role });
}

async function handleModLogout(req, reply) {
  const room = loginRoom(req);
  if (!room) return reply.code(404).send({ ok: false, error: 'no room' });

  const resolved = ensureSession(req, reply, room, {
    touch: false,
    bodyToken: formField(req.body?.sid),
  });
  const sid = resolved.session?.sid || resolved.token || requestToken(req, formField(req.body?.sid));
  if (sid) clearModForSid(sid);
  if (resolved.session) {
    resolved.session.role = null;
    resolved.session.isMod = false;
    resolved.session.modExpiresAt = null;
  }

  if (wantsHtmlRequest(req)) {
    return reply.code(303).header('location', `/r/${room.slug}`).send();
  }
  return reply.send({ ok: true, role: null });
}

app.post('/mod/login', handleModLogin);
app.post('/r/:slug/mod/login', handleModLogin);
app.post('/mod/logout', handleModLogout);
app.post('/r/:slug/mod/logout', handleModLogout);

app.get('/mod', async (req, reply) => {
  const slug = typeof req.query?.room === 'string' ? req.query.room : LOBBY_SLUG;
  const room = validSlug(slug) ? rooms.get(slug) : null;
  if (!room) {
    reply.code(404).type('text/html; charset=utf-8');
    return notFoundPage({ onion, rooms: roomSummaries() });
  }
  const resolved = ensureSession(req, reply, room);
  if (resolved.banned) {
    reply.code(403).type('text/html; charset=utf-8');
    return errorPage({
      onion,
      rooms: roomSummaries(),
      status: 403,
      message: 'You are banned from this room.',
    });
  }
  const { session } = resolved;
  const role = effectiveRole(session);
  const isMod = role !== null;
  reply.type('text/html; charset=utf-8');
  return modPage({
    onion,
    rooms: roomSummaries(),
    room,
    configured: modRecord !== null || adminRecord !== null,
    role,
    isMod,
    error: '',
    members: isMod ? modMembers(room) : publicMembers(room),
  });
});

app.get('/r/:slug/mod', async (req, reply) => {
  return reply.code(303).header('location', `/mod?room=${encodeURIComponent(req.params.slug)}`).send();
});

// ---------------------------------------------------------------------------
// Moderator actions: POST, authorized by the session's verified moderator
// flag (set only by password login above), applied to session tokens.
// Clients learn the result from their next poll.
// ---------------------------------------------------------------------------
function resolveTarget(room, body) {
  const sid = formField(body?.sid);
  const handle = formField(body?.handle);
  let session = sid ? room.sessions.get(sid) : null;
  if (!session && handle) {
    for (const candidate of room.sessions.values()) {
      if (candidate.handle === handle) {
        session = candidate;
        break;
      }
    }
  }
  return { session: session || null, sid: sid || session?.sid || '', handle: handle || session?.handle || '' };
}

app.post('/r/:slug/mod', async (req, reply) => {
  if (!originAllowed(req)) return reply.code(403).send({ ok: false, error: 'origin' });
  const room = validSlug(req.params.slug) ? rooms.get(req.params.slug) : null;
  if (!room) return reply.code(404).send({ ok: false, error: 'no room' });

  const wantsHtml = wantsHtmlRequest(req);

  // Authorization is the session's verified role alone: set only by a
  // successful POST /mod/login, expired after 12h, revoked on Leave mod or
  // on the relevant password change. Client-supplied role/token fields are
  // ignored. Moderators may act on plain members; only an admin may act on
  // a moderator or another admin, and only an admin may revoke a grant.
  const resolved = ensureSession(req, reply, room);
  if (resolved.banned) return reply.code(403).send({ ok: false, error: 'banned' });
  const session = resolved.session;
  const actorRole = effectiveRole(session);
  if (!actorRole) {
    if (wantsHtml) {
      return reply.code(303).header('location', `/mod?room=${room.slug}`).send();
    }
    return reply.code(403).send({ ok: false, error: 'forbidden' });
  }

  const action = formField(req.body?.action);
  const target = resolveTarget(room, req.body);
  const targetRole = target.session ? effectiveRole(target.session) : null;
  const denyAction = (error = 'forbidden') => {
    if (wantsHtml) {
      return reply.code(303).header('location', `/mod?room=${room.slug}`).send();
    }
    return reply.code(403).send({ ok: false, error });
  };

  if (['kick', 'mute', 'unmute', 'ban'].includes(action)) {
    if (target.session && target.session === session) {
      return denyAction('cannot moderate yourself');
    }
    if (actorRole === 'mod' && targetRole) return denyAction();
  }
  if ((action === 'revoke' || action === 'remove-mod') && actorRole !== 'admin') {
    return denyAction();
  }

  switch (action) {
    case 'delete': {
      // JSON clients send a number; form clients send a string.
      const id = Number.parseInt(String(req.body?.id ?? ''), 10);
      const index = room.messages.findIndex((m) => m.id === id && m.kind !== 'removed');
      if (index >= 0) {
        const old = room.messages[index];
        room.messages[index] = {
          id: old.id,
          handle: old.handle,
          color: old.color,
          kind: 'removed',
          mod: false,
          ts: old.ts,
        };
      }
      break;
    }
    case 'clear':
      room.messages = [];
      room.clearCount += 1;
      break;
    case 'lock':
      room.locked = req.body?.locked === true || formField(req.body?.locked) === 'true';
      break;
    case 'notice':
      room.notice = String(formField(req.body?.text) || '').slice(0, MAX_NOTICE_CHARS);
      break;
    case 'revoke':
    case 'remove-mod':
      if (target.session) clearModForSid(target.session.sid);
      else if (target.sid) clearModForSid(target.sid);
      break;
    case 'mute':
    case 'unmute':
      if (target.session) {
        target.session.muted = action === 'mute';
      } else if (target.handle) {
        if (action === 'mute') room.mutedHandles.add(target.handle);
        else room.mutedHandles.delete(target.handle);
      }
      break;
    case 'kick':
      if (target.session) {
        const kickedSid = target.session.sid;
        room.sessions.delete(kickedSid);
        room.handles.delete(target.session.handle);
        // A kicked role holder does not regain the role by returning.
        clearModForSid(kickedSid);
      } else if (target.handle) {
        room.kickedHandles.add(target.handle);
        room.posters.delete(target.handle);
      }
      break;
    case 'ban':
      if (target.session) {
        const bannedSid = target.session.sid;
        room.bannedSids.add(bannedSid);
        room.bannedHandles.add(target.session.handle);
        room.sessions.delete(bannedSid);
        room.handles.delete(target.session.handle);
        clearModForSid(bannedSid);
      } else if (target.handle) {
        room.bannedHandles.add(target.handle);
        room.posters.delete(target.handle);
      }
      break;
    case 'close':
      if (room.kind === 'lobby') {
        if (wantsHtml) {
          return reply.code(303).header('location', `/mod?room=${room.slug}`).send();
        }
        return reply.send({ ok: false, error: 'the lobby cannot be closed' });
      }
      destroyRoom(room);
      if (wantsHtml) {
        return reply.code(303).header('location', '/').send();
      }
      return reply.send({ ok: true });
    default:
      if (wantsHtml) {
        return reply.code(303).header('location', `/mod?room=${room.slug}`).send();
      }
      return reply.code(400).send({ ok: false, error: 'unknown action' });
  }

  bumpState(room);
  if (wantsHtml) {
    return reply.code(303).header('location', `/mod?room=${room.slug}`).send();
  }
  return reply.send({ ok: true });
});

function destroyRoom(room) {
  rooms.delete(room.slug);
  for (const waiter of [...room.waiters]) {
    room.waiters.delete(waiter);
    waiter.finish();
  }
  room.sessions.clear();
  room.handles.clear();
}

// ---------------------------------------------------------------------------
// Dead drop: one-read notes. GET never consumes; POST /reveal atomically
// returns the payload and destroys it. No cookies, sessions or presence.
// ---------------------------------------------------------------------------
function dropTtlSec(body) {
  const raw = body?.ttlSec ?? body?.ttl;
  if (raw === undefined || raw === '') return DROP_DEFAULT_TTL_S;
  const value = Number.parseInt(String(raw), 10);
  if (!Number.isInteger(value) || value <= 0 || value > DROP_MAX_TTL_S) return null;
  return value;
}

function dropIsBusyJson(reply, status = 429) {
  return reply.code(status).send({ ok: false, error: 'busy, try later' });
}

async function padRevealDelay(startedReal) {
  const wait = DROP_REVEAL_DELAY_MS - (Date.now() - startedReal);
  if (wait > 0) await sleepReal(wait);
}

app.get('/drop', async (_req, reply) => {
  reply.type('text/html; charset=utf-8');
  return dropCreatePage({
    onion,
    nojsEnabled: DROP_NOJS,
    maxTtlSec: DROP_MAX_TTL_S,
    defaultTtlSec: DROP_DEFAULT_TTL_S,
    error: '',
  });
});

async function handleCreateDrop(req, reply) {
  const wantsHtml = wantsHtmlRequest(req);
  const ttlSec = dropTtlSec(req.body);
  const fail = (status, error) => {
    if (wantsHtml) {
      reply.code(status).type('text/html; charset=utf-8');
      return dropCreatePage({
        onion,
        nojsEnabled: DROP_NOJS,
        maxTtlSec: DROP_MAX_TTL_S,
        defaultTtlSec: DROP_DEFAULT_TTL_S,
        error,
      });
    }
    return reply.code(status).send({ ok: false, error });
  };

  if (ttlSec === null) return fail(400, 'invalid expiry');

  pruneRealWindow(dropCreateTimes, 60 * 1000);
  if (dropCreateTimes.length >= DROP_CREATES_PER_MIN) {
    return wantsHtml ? fail(429, 'busy, try later') : dropIsBusyJson(reply, 429);
  }
  sweepDrops();
  if (activeDropCount() >= DROP_MAX_STORED) {
    return wantsHtml ? fail(503, 'busy, try later') : dropIsBusyJson(reply, 503);
  }

  const id = randomBytes(16).toString('base64url');
  const receipt = randomBytes(16).toString('base64url');
  const t = now();
  const record = {
    id,
    kind: 'enc',
    ct: null,
    iv: null,
    text: null,
    receiptHash: dropReceiptHash(receipt),
    createdAt: t,
    expiresAt: t + ttlSec * 1000,
    readAt: null,
    state: 'active',
  };

  if (wantsHtml) {
    if (!DROP_NOJS) {
      return fail(403, 'Enable JavaScript to create an encrypted drop.');
    }
    const text = typeof req.body?.text === 'string' ? req.body.text.replace(/\u0000/g, '') : '';
    if (!text || text.length > 5000) {
      return fail(400, 'note must be 1-5000 characters');
    }
    record.kind = 'plain';
    record.text = text;
  } else {
    const ct = typeof req.body?.ct === 'string' ? req.body.ct : '';
    const iv = typeof req.body?.iv === 'string' ? req.body.iv : '';
    let ctBytes;
    let ivBytes;
    try {
      ctBytes = Buffer.from(ct, 'base64url');
      ivBytes = Buffer.from(iv, 'base64url');
    } catch {
      return fail(400, 'invalid ciphertext');
    }
    if (!/^[A-Za-z0-9_-]+$/.test(ct) || ctBytes.length < 1 || ctBytes.length > DROP_CT_MAX_BYTES || ivBytes.length !== 12) {
      return fail(400, 'invalid ciphertext');
    }
    record.ct = ct;
    record.iv = iv;
  }

  drops.set(id, record);
  const realNow = Date.now();
  dropCreateTimes.push(realNow);
  dropCreatedEvents.push(realNow);

  if (wantsHtml) {
    reply.code(201).type('text/html; charset=utf-8');
    return dropCreatedPage({ onion, id, receipt, nojsEnabled: DROP_NOJS });
  }
  return reply.code(201).send({ ok: true, id, receipt });
}

app.post('/drop', handleCreateDrop);

app.get('/d/:id', async (req, reply) => {
  const record = drops.get(req.params.id);
  if (record) expireDropRecord(record);
  reply.type('text/html; charset=utf-8');
  return dropRevealPage({
    onion,
    id: req.params.id,
    exists: !!record && record.state === 'active',
    nojsEnabled: DROP_NOJS,
    revealedText: null,
    error: '',
  });
});

async function handleRevealDrop(req, reply) {
  const startedReal = Date.now();
  const wantsHtml = wantsHtmlRequest(req);
  const record = drops.get(req.params.id);
  if (record) expireDropRecord(record);

  const genericFail = async (status, error) => {
    await padRevealDelay(startedReal);
    if (wantsHtml) {
      reply.code(status).type('text/html; charset=utf-8');
      return dropRevealPage({
        onion,
        id: req.params.id,
        exists: false,
        nojsEnabled: DROP_NOJS,
        revealedText: null,
        error,
      });
    }
    return reply.code(status).send({ ok: false, error });
  };

  pruneRealWindow(dropFailTimes, 60 * 1000);
  if (dropFailTimes.length >= DROP_REVEAL_FAILS_PER_MIN) {
    return genericFail(429, 'busy, try later');
  }

  if (!record || record.state !== 'active') {
    dropFailTimes.push(Date.now());
    return genericFail(404, 'This note was already read or has expired');
  }

  if (wantsHtml && record.kind === 'enc') {
    // A no-JS form cannot decrypt; do not burn the note on it.
    await padRevealDelay(startedReal);
    reply.type('text/html; charset=utf-8');
    return dropRevealPage({
      onion,
      id: req.params.id,
      exists: true,
      nojsEnabled: DROP_NOJS,
      revealedText: null,
      error: 'Enable JavaScript to read this encrypted note.',
    });
  }

  if (wantsHtml && record.kind === 'plain' && !DROP_NOJS) {
    await padRevealDelay(startedReal);
    reply.type('text/html; charset=utf-8');
    return dropRevealPage({
      onion,
      id: req.params.id,
      exists: true,
      nojsEnabled: DROP_NOJS,
      revealedText: null,
      error: 'Enable JavaScript to read this note.',
    });
  }

  // Atomic take: capture and destroy synchronously before any await/delay,
  // so two simultaneous reveals yield exactly one success.
  const payload =
    record.kind === 'plain'
      ? { kind: 'plain', text: record.text }
      : { kind: 'enc', ct: record.ct, iv: record.iv };
  record.readAt = now();
  record.state = 'read';
  record.ct = null;
  record.iv = null;
  record.text = null;
  dropBurnedEvents.push(Date.now());

  await padRevealDelay(startedReal);

  if (wantsHtml) {
    reply.type('text/html; charset=utf-8');
    return dropRevealPage({
      onion,
      id: req.params.id,
      exists: false,
      nojsEnabled: DROP_NOJS,
      revealedText: payload.text || '',
      error: '',
    });
  }
  return reply.send({ ok: true, ...payload });
}

app.post('/d/:id/reveal', handleRevealDrop);

app.get('/d/:id/status/:receipt', async (req, reply) => {
  const record = drops.get(req.params.id);
  if (record) expireDropRecord(record);
  const ok = record && receiptMatches(record, req.params.receipt);

  reply.code(ok ? 200 : 404).type('text/html; charset=utf-8');
  return dropStatusPage({
    onion,
    state: !ok ? 'missing' : record.readAt ? 'read' : record.state === 'expired' ? 'expired' : 'unread',
    readAt: ok ? record.readAt : null,
    nojsEnabled: DROP_NOJS,
  });
});

// ---------------------------------------------------------------------------
// Circuit
// ---------------------------------------------------------------------------
app.get('/api/circuit', async (_req, reply) => {
  if (!onion) await readOnion();
  return reply.send({ address: onion });
});

// NOTE: there is deliberately no /health route on this (Tor-forwarded)
// listener. Health is served by a separate loopback-only server below, so
// it cannot be reached through the onion service at all.

app.setNotFoundHandler((_req, reply) => {
  reply.code(404).type('text/html; charset=utf-8');
  return notFoundPage({ onion, rooms: roomSummaries() });
});

app.setErrorHandler((err, _req, reply) => {
  const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
  reply.code(status).type('text/html; charset=utf-8');
  return errorPage({ onion, rooms: roomSummaries(), status });
});

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------
setInterval(() => {
  const t = now();
  const cutoff = t - TTL_MS;
  const idleCutoff = t - ROOM_IDLE_MS;
  sweepDrops(t);
  for (const room of rooms.values()) {
    if (room.messages.length && room.messages[0].ts < cutoff) {
      room.messages = room.messages.filter((m) => m.ts >= cutoff);
    }
    // Sessions: delete the gone (leave grace expired, or silent past GONE_MS)
    // with a single rate-limited "left" notice; detect state transitions
    // (joined -> active -> idle -> away) and wake pollers within a cycle.
    let presenceChanged = false;
    for (const [sid, session] of [...room.sessions]) {
      const leaveExpired = session.leftAt != null && t - session.leftAt >= LEAVE_GRACE_MS;
      const silentGone = session.leftAt == null && presenceState(session.lastSeen, t) === 'gone';
      if (leaveExpired || silentGone || isAbandoned(session, t)) {
        const handle = session.handle;
        room.sessions.delete(sid);
        room.handles.delete(handle);
        presenceChanged = true;
        if (handle) emitSystemNotice(room, 'leave', handle);
        continue;
      }
      const state = sessionPresenceState(session, t);
      if (session.reportedState == null) {
        session.reportedState = state;
      } else if (state !== session.reportedState) {
        session.reportedState = state;
        presenceChanged = true;
      }
    }
    for (const [handle, poster] of [...room.posters]) {
      if (posterPresenceState(poster, t) === 'gone') {
        room.posters.delete(handle);
        presenceChanged = true;
        emitSystemNotice(room, 'leave', handle);
      }
    }
    // Expired moderator grants lose the badge on the next expiry sweep.
    let modChanged = false;
    for (const [sid, grant] of modGrants) {
      if (grant.expires <= t) {
        modGrants.delete(sid);
        const granted = room.sessions.get(sid);
        if (granted && granted.role) {
          granted.role = null;
          granted.isMod = false;
          granted.modExpiresAt = null;
          modChanged = true;
        }
      }
    }
    if (modChanged) presenceChanged = true;
    if (presenceChanged) bumpState(room);

    // Evict rooms with no sessions and no activity for ROOM_IDLE_MS (24h by
    // default). The lobby is permanent.
    if (room.kind !== 'lobby' && room.sessions.size === 0 && room.lastActivity < idleCutoff) {
      rooms.delete(room.slug);
    }
  }
}, SWEEP_MS).unref();

// ---------------------------------------------------------------------------
// Health server (loopback only; never forwarded by Tor)
// ---------------------------------------------------------------------------
function healthPayload() {
  return {
    ok: true,
    rooms: privateRoomCount(),
    lobby: rooms.has(LOBBY_SLUG),
    messages: [...rooms.values()].reduce((n, r) => n + r.messages.length, 0),
    sessions: [...rooms.values()].reduce((n, r) => n + r.sessions.size, 0),
    waiters: [...rooms.values()].reduce((n, r) => n + r.waiters.size, 0),
    modConfigured: passwordsConfigured(),
    presence: rooms.get(LOBBY_SLUG) ? presenceCounts(rooms.get(LOBBY_SLUG)) : { here: 0, away: 0 },
    drops: dropCounts(),
    uptime: Math.floor((now() - startedAt) / 1000),
    onion: Boolean(onion),
  };
}

const healthServer = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (TEST_CLOCK && req.method === 'POST' && url.pathname === '/clock') {
    // Test-only fake clock: advance the server's notion of time.
    const advance = Number(url.searchParams.get('advance') || 0);
    if (Number.isFinite(advance)) clockOffset += advance;
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true, offset: clockOffset }));
    return;
  }
  if ((req.method !== 'GET' && req.method !== 'HEAD') || url.pathname !== '/health') {
    res.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: false }));
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(healthPayload()));
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
try {
  await app.listen({ port: PORT, host: HOST });
  console.log(`[umbra] app listening on ${HOST}:${PORT} (clearnet disabled)`);
  await new Promise((resolve, reject) => {
    healthServer.once('error', reject);
    healthServer.listen(HEALTH_PORT, HEALTH_HOST, resolve);
  });
  console.log(`[umbra] health listening on ${HEALTH_HOST}:${HEALTH_PORT} (loopback only, not forwarded by tor)`);
} catch {
  console.error('[umbra] failed to start');
  process.exit(1);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    clearInterval(onionTimer);
    healthServer.close();
    await app.close().catch(() => {});
    process.exit(0);
  });
}
