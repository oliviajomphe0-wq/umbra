import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import formbody from '@fastify/formbody';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { landingPage, roomPage, notFoundPage, errorPage, modLinkPage } from './render.js';
import { uniqueHandle, COLORS, isReservedHandle, NICK_RE, isValidNick } from './words.js';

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

// Presence is last-seen based: active < 90s, idle < 6h, then gone.
const ACTIVE_MS = envInt('UMBRA_ACTIVE_MS', 90 * 1000);
const GONE_MS = envInt('UMBRA_GONE_MS', 6 * 60 * 60 * 1000);
const COOKIE_MAX_AGE = envInt('UMBRA_COOKIE_MAX_AGE', 24 * 60 * 60);

const SLUG_RE = /^[a-z0-9]{12}$/;
const HANDLE_RE = /^[a-z]{2,16}(?:-[a-z]{2,16}){1,2}$/;
const SLUG_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
// The permanent public lobby: plaintext, no invite, no key. Its slug is
// special-cased (never generated randomly, cannot be created or closed).
const LOBBY_SLUG = 'lobby';
const MOD_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url, unpadded
const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;     // session token
const CID_RE = /^[A-Za-z0-9_-]{8,64}$/;     // client-generated message id
const MAX_NOTICE_CHARS = 500;
const COOKIE_NAME = 'umbra_sid';
// Optional instance admin: sha256 hex (or base64url) of an operator-chosen
// token. Grants moderator rights in every room. Off when unset.
const ADMIN_TOKEN_HASH = (process.env.UMBRA_ADMIN_TOKEN_HASH || '').trim();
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

function createRoom(slug, modHash = null, kind = 'private') {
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
    handles: new Set(),
    posters: new Map(), // handle -> { ts, color, mod } (no-JS posters)
    // Moderation state. Only the sha256 hash of the room's moderator token
    // is ever stored.
    modHash,
    locked: false,
    notice: '',
    bannedSids: new Set(),
    bannedHandles: new Set(),
    mutedHandles: new Set(),
    kickedHandles: new Set(),
    // No-JS moderator sessions: random ids minted after a token POST, kept
    // only in memory; the browser carries one in a room-scoped HttpOnly
    // cookie so refreshes keep moderator rights without any token in a URL.
    modSessions: new Set(),
  };
  rooms.set(slug, room);
  return room;
}

// The lobby always exists (its messages still expire on the normal TTL;
// the room itself is never evicted, capped, or closable).
function ensureLobby() {
  if (!rooms.has(LOBBY_SLUG)) createRoom(LOBBY_SLUG, null, 'lobby');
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

// A free random nickname for the lobby, avoiding present sessions and posters.
function lobbyRandomNick(room) {
  const taken = new Set([...room.handles, ...room.posters.keys()]);
  return uniqueHandle(taken);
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

// --- moderator tokens --------------------------------------------------------
// The plaintext token is shown to the creator exactly once (moderator link
// fragment / creation response). At rest we keep only its sha256 hash.
function newModToken() {
  return randomBytes(32).toString('base64url');
}

function hashToken(token) {
  return createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function tokenMatchesHash(storedHash, token) {
  if (!storedHash || typeof token !== 'string' || !MOD_TOKEN_RE.test(token)) return false;
  const hex = hashToken(token);
  if (/^[0-9a-f]{64}$/i.test(storedHash)) {
    return safeEqual(hex, storedHash.toLowerCase());
  }
  const b64u = createHash('sha256').update(token, 'utf8').digest('base64url');
  return safeEqual(b64u, storedHash);
}

function verifyModToken(room, token) {
  if (typeof token !== 'string' || !MOD_TOKEN_RE.test(token)) return false;
  if (room.modHash && tokenMatchesHash(room.modHash, token)) return true;
  if (ADMIN_TOKEN_HASH && tokenMatchesHash(ADMIN_TOKEN_HASH, token)) return true;
  return false;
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
  if (age < GONE_MS) return 'idle';
  return 'gone';
}

// Every unique member with its presence state. Sessions are keyed by session
// token; no-JS posters by handle. Handles are deduped.
function presentMembers(room, { includeSid = false } = {}) {
  const t = now();
  const members = [];
  const seen = new Set();
  for (const session of room.sessions.values()) {
    const s = presenceState(session.lastSeen, t);
    if (s === 'gone' || !session.handle || seen.has(session.handle)) continue;
    seen.add(session.handle);
    members.push({
      handle: session.handle,
      color: session.color,
      mod: session.isMod === true,
      state: s,
      muted: session.muted === true,
      kind: 'session',
      ...(includeSid ? { sid: session.sid } : {}),
    });
  }
  for (const [handle, poster] of room.posters) {
    const s = presenceState(poster?.ts ?? 0, t);
    if (s === 'gone') {
      room.posters.delete(handle);
      continue;
    }
    if (seen.has(handle)) continue;
    seen.add(handle);
    members.push({
      handle,
      color: poster?.color ?? 0,
      mod: poster?.mod === true,
      state: s,
      muted: room.mutedHandles.has(handle),
      kind: 'plain',
      ...(includeSid ? { sid: null } : {}),
    });
  }
  return members;
}

function presenceOf(room) {
  // Present = active + idle (gone is excluded).
  return presentMembers(room).length;
}

function publicMembers(room) {
  return presentMembers(room).map((m) => ({
    handle: m.handle,
    color: m.color,
    mod: m.mod,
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
    .map((r) => ({ slug: r.slug, count: r.messages.length, kind: r.kind }));
}

// ---------------------------------------------------------------------------
// Onion address
// ---------------------------------------------------------------------------
let onion = (process.env.ONION_ADDRESS || '').trim() || null;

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
    "default-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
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
  return `${COOKIE_NAME}=${token}; HttpOnly; Path=/r/${room.slug}; Max-Age=${COOKIE_MAX_AGE}; SameSite=Strict`;
}

function requestToken(req) {
  const fromCookie = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (fromCookie && SID_RE.test(fromCookie)) return fromCookie;
  const fromQuery = typeof req.query?.sid === 'string' ? req.query.sid : '';
  if (fromQuery && SID_RE.test(fromQuery)) return fromQuery;
  return null;
}

// Resolve (or create) the caller's session. Returns { banned } for a banned
// token, otherwise { session, token, minted }.
function ensureSession(req, reply, room, { touch = true } = {}) {
  let token = requestToken(req);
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
      muted: false,
      lastSeen: now(),
      tokens: RATE_BURST,
      lastRefill: now(),
    };
    room.sessions.set(token, session);
  }
  if (touch) session.lastSeen = now();
  if (minted) reply.header('set-cookie', cookieHeader(room, token));
  return { session, token, minted };
}

function sessionColor(session, wantColor) {
  if (session.color != null) return session.color;
  const n = Number(wantColor);
  session.color = Number.isInteger(n) && n >= 0 && n < COLORS ? n : randomInt(COLORS);
  return session.color;
}

// Assign or keep the display handle for a session. "Name taken" only applies
// to a DIFFERENT session token (or a no-JS poster).
function assignHandle(room, session, requested, wantColor) {
  sessionColor(session, wantColor);
  if (session.handle) {
    return { status: 'resumed', handle: session.handle };
  }

  if (room.kind === 'lobby') {
    if (requested) {
      if (isReservedHandle(requested)) return { status: 'reserved', handle: lobbyRandomNick(room) };
      if (!NICK_RE.test(requested)) return { status: 'invalid', handle: lobbyRandomNick(room) };
      if (room.handles.has(requested) || room.posters.has(requested)) {
        return { status: 'taken', handle: lobbyRandomNick(room) };
      }
      session.handle = requested;
      room.handles.add(requested);
      return { status: 'ok', handle: requested };
    }
    session.handle = lobbyRandomNick(room);
    room.handles.add(session.handle);
    return { status: 'random', handle: session.handle };
  }

  if (HANDLE_RE.test(requested) && !isReservedHandle(requested) && !room.handles.has(requested)) {
    session.handle = requested;
  } else {
    session.handle = uniqueHandle(room.handles);
  }
  room.handles.add(session.handle);
  return { status: 'ok', handle: session.handle };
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
    mod: m.mod === true,
    ts: m.ts,
  };
  if (m.kind === 'enc') return { ...base, iv: m.iv, ct: m.ct };
  if (m.kind === 'plain') return { ...base, text: m.text };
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
    v: room.stateVersion,
    cursor: room.seq,
    messages: messages.slice(-200),
    removed,
    cleared: room.clearCount,
    presence: { n: presenceOf(room), members: publicMembers(room) },
    you: {
      handle: session.handle,
      color: session.color,
      mod: session.isMod === true,
      muted: session.muted === true,
    },
    locked: room.locked === true,
    notice: room.notice,
    hasNews:
      messages.length > 0 ||
      !Number.isFinite(version) ||
      version !== room.stateVersion,
  };
  if (session.isMod) payload.modMembers = modMembers(room);
  return payload;
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------
// Opening the onion address lands you in the public lobby by default. The
// landing page lives at /welcome (sidebar brand links there).
app.get('/', async (_req, reply) => {
  return reply.code(303).header('location', `/r/${LOBBY_SLUG}`).send();
});

app.get('/welcome', async (_req, reply) => {
  reply.type('text/html; charset=utf-8');
  return landingPage({ onion, rooms: roomSummaries() });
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

  // No-JS identity: the handle travels in the refresh URL (?h=&c=) so it
  // survives reloads without any storage. JS clients use the session cookie.
  const queryHandle = typeof req.query?.h === 'string' ? req.query.h : '';
  const queryColor = Number(req.query?.c);
  if (!session.handle) {
    const requested = queryHandle || '';
    const assigned = assignHandle(room, session, requested, queryColor);
    if (assigned.status !== 'resumed') bumpState(room);
  }
  const handle = session.handle;
  const color = sessionColor(session, queryColor);

  reply.type('text/html; charset=utf-8');
  return roomPage({
    onion,
    rooms: roomSummaries(),
    room,
    handle,
    color,
    present: presenceOf(room),
    members: publicMembers(room),
    notice: room.notice,
    locked: room.locked === true,
    kind: room.kind,
    refreshSeconds: NOJS_REFRESH_S,
    isMod: session.isMod === true,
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

  // New room: mint the moderator token and show it exactly once. Only its
  // hash is stored; the plaintext travels only in this response body.
  const modToken = newModToken();
  createRoom(slug, hashToken(modToken));
  reply.type('text/html; charset=utf-8');
  return reply.code(201).send(modLinkPage({ onion, rooms: roomSummaries(), slug, modToken }));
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

  const modToken = newModToken();
  createRoom(requested, hashToken(modToken));
  // modToken is returned exactly once, to the creator, so the client can put
  // it in the URL fragment (#mod=…). It is never stored or broadcast.
  return reply.code(201).send({ slug: requested, modToken });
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
    const requested =
      typeof req.query?.nick === 'string'
        ? req.query.nick
        : typeof req.query?.h === 'string'
          ? req.query.h
          : '';
    assignHandle(room, session, requested, req.query?.c);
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
    assignHandle(room, session, formField(req.body?.handle), req.body?.color);
  } else if (room.kind === 'lobby' && !/application\/json/.test(String(req.headers['content-type'] || ''))) {
    // The no-JS composer's nickname field renames this same session (never a
    // takeover): taken only applies to a DIFFERENT session token or poster.
    // JSON clients rename via /nick only, so forged fields in a send body
    // stay inert.
    const requested = formField(req.body?.handle);
    if (requested && requested !== session.handle) {
      const taken =
        [...room.sessions.values()].some((s) => s !== session && s.handle === requested) ||
        room.posters.has(requested);
      if (isReservedHandle(requested) || !NICK_RE.test(requested) || taken) {
        return reply.code(400).send({ ok: false, error: 'nickname not available' });
      }
      room.handles.delete(session.handle);
      session.handle = requested;
      room.handles.add(requested);
      bumpState(room);
    }
  }

  if (session.muted) return reply.code(403).send({ ok: false, error: 'muted' });
  if (room.locked && !session.isMod) {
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

  // Optional moderator token on the post: verifies, badges the message and
  // (for no-JS) mints the room-scoped moderator session cookie.
  let isMod = session.isMod;
  let mintModSession = false;
  const modToken = formField(req.body?.modtoken);
  if (modToken) {
    if (!verifyModToken(room, modToken)) {
      return reply.code(403).send({ ok: false, error: 'moderator token rejected' });
    }
    session.isMod = true;
    isMod = true;
    mintModSession = true;
  }

  room.seq += 1;
  const message = {
    id: room.seq,
    cid: cid || null,
    handle: session.handle,
    color: session.color,
    ...envelope,
    // Server-stamped from the verified session state only.
    mod: isMod === true,
    ts: now(),
  };
  room.messages.push(message);
  room.lastActivity = message.ts;
  if (cid) room.byCid.set(cid, message.id);
  if (room.messages.length > MAX_MESSAGES_PER_ROOM) {
    room.messages.splice(0, room.messages.length - MAX_MESSAGES_PER_ROOM);
  }
  room.handles.add(session.handle);
  if (room.kind === 'lobby' && session.handle) room.posters.delete(session.handle);
  wakeWaiters(room);

  if (mintModSession) {
    const sessionId = randomBytes(32).toString('base64url');
    room.modSessions.add(sessionId);
    reply.header('set-cookie', `umbra_mod=${sessionId}; HttpOnly; Path=/r/${room.slug}; Max-Age=86400; SameSite=Strict`);
  }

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
// Nickname change (lobby)
// ---------------------------------------------------------------------------
app.post('/r/:slug/nick', async (req, reply) => {
  if (!originAllowed(req)) return reply.code(403).send({ ok: false, error: 'origin' });
  const room = validSlug(req.params.slug) ? rooms.get(req.params.slug) : null;
  if (!room) return reply.code(404).send({ ok: false, error: 'no room' });
  if (room.kind !== 'lobby') {
    return reply.code(400).send({ ok: false, error: 'private rooms assign handles' });
  }

  const resolved = ensureSession(req, reply, room);
  if (resolved.banned) return reply.code(403).send({ ok: false, error: 'banned' });
  const { session } = resolved;

  const nick = formField(req.body?.nick);
  let next;
  if (!nick) {
    next = lobbyRandomNick(room);
  } else if (isReservedHandle(nick)) {
    return reply.send({ ok: false, error: 'reserved' });
  } else if (!NICK_RE.test(nick)) {
    return reply.send({ ok: false, error: 'invalid' });
  } else {
    // "Taken" applies only to a DIFFERENT session token (or a poster).
    const taken =
      [...room.sessions.values()].some((s) => s !== session && s.handle === nick) ||
      room.posters.has(nick);
    if (taken) return reply.send({ ok: false, error: 'taken' });
    next = nick;
  }

  if (next !== session.handle) {
    room.handles.delete(session.handle);
    session.handle = next;
    room.handles.add(next);
  }
  bumpState(room);
  return reply.send({ ok: true, handle: session.handle, color: session.color });
});

// ---------------------------------------------------------------------------
// Moderator actions: POST, authorized by the moderator token, applied to
// session tokens. Clients learn the result from their next poll.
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

  // Authorization is the moderator token alone (room token or instance admin
  // token) — never a client-supplied role field.
  const token = formField(req.body?.token) || formField(req.headers['x-umbra-mod']);
  if (!verifyModToken(room, token)) {
    return reply.code(403).send({ ok: false, error: 'forbidden' });
  }

  // Mark the caller's own session as moderator (badge/toolbar in next poll).
  const resolved = ensureSession(req, reply, room, { touch: false });
  if (resolved.session) resolved.session.isMod = true;

  const action = formField(req.body?.action);
  const target = resolveTarget(room, req.body);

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
        room.sessions.delete(target.session.sid);
        room.handles.delete(target.session.handle);
      } else if (target.handle) {
        room.kickedHandles.add(target.handle);
        room.posters.delete(target.handle);
      }
      break;
    case 'ban':
      if (target.session) {
        room.bannedSids.add(target.session.sid);
        room.bannedHandles.add(target.session.handle);
        room.sessions.delete(target.session.sid);
        room.handles.delete(target.session.handle);
      } else if (target.handle) {
        room.bannedHandles.add(target.handle);
        room.posters.delete(target.handle);
      }
      break;
    case 'close':
      if (room.kind === 'lobby') {
        return reply.send({ ok: false, error: 'the lobby cannot be closed' });
      }
      destroyRoom(room);
      return reply.send({ ok: true });
    default:
      return reply.code(400).send({ ok: false, error: 'unknown action' });
  }

  bumpState(room);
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
  for (const room of rooms.values()) {
    if (room.messages.length && room.messages[0].ts < cutoff) {
      room.messages = room.messages.filter((m) => m.ts >= cutoff);
    }
    // Sessions silent past the gone threshold are removed; banned tokens are
    // kept in bannedSids regardless.
    let presenceChanged = false;
    for (const [sid, session] of room.sessions) {
      if (presenceState(session.lastSeen, t) === 'gone') {
        room.sessions.delete(sid);
        room.handles.delete(session.handle);
        presenceChanged = true;
      }
    }
    const postersBefore = room.posters.size;
    presentMembers(room); // prunes gone posters
    if (room.posters.size !== postersBefore) presenceChanged = true;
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
