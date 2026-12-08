import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import formbody from '@fastify/formbody';
import { WebSocketServer } from 'ws';
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { landingPage, roomPage, notFoundPage, errorPage, modLinkPage } from './render.js';
import { uniqueHandle, randomColor, COLORS, isReservedHandle, NICK_RE, isValidNick } from './words.js';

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
const ROOM_CAP = 64;                         // concurrent websocket participants
const MAX_WS_CONNECTIONS = envInt('UMBRA_MAX_WS', 500); // global socket cap
const MAX_PLAINTEXT = 2000;                  // characters, plaintext fallback
const MAX_ENVELOPE = 4000;                   // base64url ciphertext length
const RATE_PER_SEC = 3;
const RATE_BURST = 6;
const RATE_STRIKES = 30;
const MAX_WS_PAYLOAD = 16 * 1024;
const MAX_CREATES_PER_MIN = 60;
const PRESENCE_WINDOW_MS = 120 * 1000;       // no-JS posters count as present
// Session stability: identity is keyed by session id (not socket), a closed
// socket keeps its member present for a grace period, and dead sockets are
// detected by heartbeat.
const PING_MS = envInt('UMBRA_PING_MS', 20 * 1000);       // server ping cadence
const GRACE_MS = envInt('UMBRA_GRACE_MS', 15 * 1000);     // reconnect grace
const CLIENT_SILENCE_MS = 45 * 1000;                      // client gives up after silence
const SLUG_RE = /^[a-z0-9]{12}$/;
const HANDLE_RE = /^[a-z]{2,16}(?:-[a-z]{2,16}){1,2}$/;
const SLUG_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
// The permanent public lobby: plaintext, no invite, no key. Its slug is
// special-cased (never generated randomly, cannot be created or closed).
const LOBBY_SLUG = 'lobby';
const MOD_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url, unpadded
const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;     // per-connection session id
const MAX_NOTICE_CHARS = 500;
// Optional instance admin: sha256 hex (or base64url) of an operator-chosen
// token. Grants moderator rights in every room. Off when unset.
const ADMIN_TOKEN_HASH = (process.env.UMBRA_ADMIN_TOKEN_HASH || '').trim();

// ---------------------------------------------------------------------------
// State (memory only; a restart wipes everything)
// ---------------------------------------------------------------------------
/** @type {Map<string, Room>} */
const rooms = new Map();
const startedAt = Date.now();
let totalWsConnections = 0;

function createRoom(slug, modHash = null, kind = 'private') {
  const room = {
    slug,
    kind, // 'private' (encrypted, invite-based) | 'lobby' (public plaintext)
    createdAt: Date.now(),
    lastActivity: Date.now(),
    messages: [],
    // Durable per-room identity keyed by client session id (never by
    // socket): survives Tor dropping/reopening connections.
    sessions: new Map(), // sid -> { sid, handle, color, isMod, muted, ws, lastSeen, graceTimer }
    presenceVersion: 0,
    handles: new Set(),
    posters: new Map(), // handle -> { ts, color, mod } (no-JS posters)
    // Moderation state. Only the sha256 hash of the room's moderator token
    // is ever stored — never the token itself.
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

// A free random nickname for the lobby, avoiding live clients and posters.
function lobbyRandomNick(room) {
  freshPosters(room);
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

function freshPosters(room) {
  const cutoff = Date.now() - PRESENCE_WINDOW_MS;
  let n = 0;
  for (const [handle, poster] of room.posters) {
    const ts = typeof poster === 'number' ? poster : poster?.ts;
    if (!Number.isFinite(ts) || ts < cutoff) room.posters.delete(handle);
    else n += 1;
  }
  return n;
}

function presenceOf(room) {
  return presentMembers(room).length;
}

// One entry per unique member: sessions (deduped by session id, including
// those in their reconnect grace period) plus no-JS posters whose handle is
// not already a live session. Never double-counts a handle.
function presentMembers(room) {
  freshPosters(room);
  const members = [];
  const seen = new Set();
  for (const session of room.sessions.values()) {
    if (seen.has(session.handle)) continue;
    seen.add(session.handle);
    members.push({
      handle: session.handle,
      color: session.color,
      mod: session.isMod === true,
      sid: session.sid,
      connected: Boolean(session.ws),
      muted: session.muted === true,
      kind: 'ws',
    });
  }
  for (const [handle, poster] of room.posters) {
    if (seen.has(handle)) continue;
    seen.add(handle);
    members.push({
      handle,
      color: poster?.color ?? 0,
      mod: poster?.mod === true,
      sid: null,
      connected: true,
      muted: room.mutedHandles.has(handle),
      kind: 'plain',
    });
  }
  return members;
}

// Public member list (safe for everyone): handles, colors, moderator flags.
// Session ids are deliberately excluded — those go only to moderators.
function publicMembers(room) {
  return presentMembers(room).map((m) => ({
    handle: m.handle,
    color: m.color,
    mod: m.mod,
    connected: m.connected,
    kind: m.kind,
  }));
}

// Moderator-only member list: adds the session id needed to kick/ban/mute a
// specific member, plus mute state.
function modMembers(room) {
  return presentMembers(room);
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
  // JavaScript (and for some Tor Browser configurations). There is no
  // ambient authority to ride here: anonymous posts carry no credentials,
  // and the only cookie (the no-JS moderator session) is SameSite=Strict,
  // so a cross-site request never receives it.
  if (!origin || origin === 'null') return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function sanitizePlain(input) {
  if (typeof input !== 'string') return null;
  const text = input.replace(/\r\n/g, '\n').replace(/\u0000/g, '').trim();
  if (!text || text.length > MAX_PLAINTEXT) return null;
  return text;
}

// --- pages ------------------------------------------------------------------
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

  // No cookies: the JS-off fallback carries its handle in the refresh URL so
  // identity survives reloads without any storage on the client. In the
  // lobby the handle is a chosen nickname (same validation as WS set-nick);
  // in private rooms it is the server-assigned adjective-noun handle.
  const queryHandle = typeof req.query?.h === 'string' ? req.query.h : '';
  const queryColor = Number(req.query?.c);
  let handle;
  if (room.kind === 'lobby') {
    freshPosters(room);
    handle =
      isValidNick(queryHandle) &&
      !room.handles.has(queryHandle) &&
      !room.posters.has(queryHandle)
        ? queryHandle
        : lobbyRandomNick(room);
  } else {
    handle =
      HANDLE_RE.test(queryHandle) && !isReservedHandle(queryHandle)
        ? queryHandle
        : uniqueHandle(room.handles);
  }
  const color =
    Number.isInteger(queryColor) && queryColor >= 0 && queryColor < COLORS
      ? queryColor
      : randomColor();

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
  });
});

// --- room creation ----------------------------------------------------------
let createWindow = Date.now();
let createCount = 0;

function allowCreate() {
  const now = Date.now();
  if (now - createWindow > 60_000) {
    createWindow = now;
    createCount = 0;
  }
  if (createCount >= MAX_CREATES_PER_MIN) return false;
  createCount += 1;
  return true;
}

app.post('/rooms', async (req, reply) => {
  if (!originAllowed(req)) return reply.code(403).send();
  if (!allowCreate()) return reply.code(429).type('text/html; charset=utf-8').send(errorPage({ onion, rooms: roomSummaries(), status: 429 }));

  const requested = typeof req.body?.slug === 'string' ? req.body.slug.toLowerCase() : '';
  const slug = validSlug(requested) ? requested : randomSlug();

  if (!rooms.has(slug) && privateRoomCount() >= MAX_ROOMS) {
    return reply.code(503).type('text/html; charset=utf-8').send(errorPage({ onion, rooms: roomSummaries(), status: 503 }));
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
  if (!validSlug(requested)) return reply.code(400).send({ error: 'slug' });
  if (rooms.has(requested)) return reply.code(409).send({ error: 'taken' });
  if (privateRoomCount() >= MAX_ROOMS) return reply.code(503).send({ error: 'capacity' });

  const modToken = newModToken();
  createRoom(requested, hashToken(modToken));
  // modToken is returned exactly once, to the creator, so the client can put
  // it in the URL fragment (#mod=…). It is never stored or broadcast.
  return reply.code(201).send({ slug: requested, modToken });
});

// --- plain POST fallback (JS disabled / Safest mode) ------------------------
// Every rejection renders a visible HTML error page: an empty-bodied 4xx in a
// browser navigation is a blank white screen (and that is exactly how a no-JS
// user "disappears" without ever reaching presence).
function postError(reply, status, message) {
  reply.code(status).type('text/html; charset=utf-8');
  return errorPage({ onion, rooms: roomSummaries(), status, message });
}

app.post('/r/:slug/post', async (req, reply) => {
  if (!originAllowed(req)) return postError(reply, 403, 'Request rejected.');

  const { slug } = req.params;
  const room = validSlug(slug) ? rooms.get(slug) : null;
  if (!room) {
    reply.code(404).type('text/html; charset=utf-8');
    return notFoundPage({ onion, rooms: roomSummaries() });
  }

  const handle = formField(req.body?.handle);
  const colorRaw = Number(formField(req.body?.color));
  const color = Number.isInteger(colorRaw) && colorRaw >= 0 && colorRaw < COLORS ? colorRaw : 0;
  const text = sanitizePlain(req.body?.text);
  // Separate POST field carrying the moderator token (noscript-visible
  // password input; the JS client also fills a hidden copy for its own
  // form submissions). Verified server-side exactly like the WS auth —
  // a supplied-but-invalid token rejects the post rather than silently
  // posting unbadged.
  const modToken = formField(req.body?.modtoken);

  // Private rooms are encrypted-only: plaintext posts are rejected here,
  // always. The lobby is the public plaintext space; the no-JS fallback
  // can therefore never leak an unencrypted message into an invite room.
  if (room.kind !== 'lobby') {
    return postError(
      reply,
      403,
      'Private rooms only accept encrypted messages, which need JavaScript. The public lobby (/r/lobby) is plaintext and works without it.',
    );
  }

  freshPosters(room);
  if (!isValidNick(handle)) {
    return postError(
      reply,
      400,
      'Nickname must be 2\u201320 characters: letters, numbers, dash or underscore (and not a reserved name).',
    );
  }
  if (room.handles.has(handle)) {
    return postError(reply, 400, 'That nickname is already in use here \u2014 pick another.');
  }
  if (!text) return postError(reply, 400, 'Message is empty or longer than 2,000 characters.');

  let isMod = false;
  let mintModSession = false;
  if (modToken) {
    if (!verifyModToken(room, modToken)) {
      return postError(reply, 403, 'Moderator token was not accepted for this room.');
    }
    isMod = true;
    mintModSession = true;
  } else {
    // No-JS moderator session cookie (see below): a random id minted at
    // token-proof time, recognized server-side from memory only. The raw
    // moderator token is never placed in this cookie or in any URL.
    const presented = parseCookies(req.headers.cookie).umbra_mod || '';
    if (/^[A-Za-z0-9_-]{43}$/.test(presented) && room.modSessions.has(presented)) {
      isMod = true;
    }
  }

  if (room.bannedHandles.has(handle) || room.kickedHandles.has(handle)) {
    return postError(reply, 403, 'You were removed from this room by the moderator.');
  }
  if (!isMod && room.mutedHandles.has(handle)) {
    return postError(reply, 403, 'You are muted in this room.');
  }
  if (!isMod && room.locked) {
    return postError(reply, 403, 'This room is locked \u2014 only the moderator can post.');
  }

  const message = {
    id: randomBytes(8).toString('base64url'),
    handle,
    color,
    kind: 'plain',
    text,
    // Server-stamped only, after verification above. Never client-supplied.
    mod: isMod,
    ts: Date.now(),
  };
  storeMessage(room, message);
  room.posters.set(handle, { ts: message.ts, color, mod: isMod });
  broadcast(room, { type: 'message', message });
  broadcastPresence(room);

  const redirect = reply
    .code(303)
    .header('location', `/r/${slug}?h=${encodeURIComponent(handle)}&c=${color}`);
  if (mintModSession) {
    const sessionId = randomBytes(32).toString('base64url');
    room.modSessions.add(sessionId);
    // Room-scoped, HttpOnly, 24h. Deliberately no Secure attribute: this
    // service is onion-only (http://*.onion is a secure context in Tor
    // Browser) and Secure cookies can be dropped on http localhost dev.
    redirect.header(
      'set-cookie',
      `umbra_mod=${sessionId}; HttpOnly; Path=/r/${slug}; Max-Age=86400; SameSite=Strict`,
    );
  }
  return redirect.send();
});

// --- circuit ----------------------------------------------------------------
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
// WebSocket relay
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD, clientTracking: false });

function send(ws, payload) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(payload));
}

function broadcast(room, payload) {
  const data = JSON.stringify(payload);
  for (const session of room.sessions.values()) {
    const ws = session.ws;
    if (ws && ws.readyState === ws.OPEN) ws.send(data);
  }
}

function sendModMembers(room) {
  const members = modMembers(room);
  for (const session of room.sessions.values()) {
    if (session.isMod && session.ws) send(session.ws, { type: 'mod-members', members });
  }
}

// Presence is versioned and idempotent: every broadcast carries the full
// member list plus a monotonically increasing version, and clients drop
// anything older than what they already have (out-of-order delivery over
// Tor can reorder frames).
function broadcastPresence(room) {
  room.presenceVersion += 1;
  broadcast(room, {
    type: 'presence',
    v: room.presenceVersion,
    n: presenceOf(room),
    members: publicMembers(room),
  });
  sendModMembers(room);
}

function storeMessage(room, message) {
  room.messages.push(message);
  room.lastActivity = message.ts;
  if (room.messages.length > MAX_MESSAGES_PER_ROOM) {
    room.messages.splice(0, room.messages.length - MAX_MESSAGES_PER_ROOM);
  }
}

function refill(client) {
  const now = Date.now();
  const elapsed = (now - client.lastRefill) / 1000;
  client.tokens = Math.min(RATE_BURST, client.tokens + elapsed * RATE_PER_SEC);
  client.lastRefill = now;
  return client.tokens >= 1;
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

// ---------------------------------------------------------------------------
// Moderation (server-enforced; every action re-checks the connection's
// server-side isMod flag — client-supplied role fields are never trusted)
// ---------------------------------------------------------------------------
function destroyRoom(room) {
  rooms.delete(room.slug);
  for (const session of room.sessions.values()) {
    if (session.graceTimer) clearTimeout(session.graceTimer);
    const ws = session.ws;
    if (!ws) continue;
    send(ws, { type: 'room-closed' });
    try {
      ws.close(1008, 'room closed by moderator');
    } catch {
      /* ignore */
    }
  }
  room.sessions.clear();
  room.handles.clear();
}

function handleModAuth(conn, token) {
  const { room, ws, session } = conn;
  if (session.isMod) {
    send(ws, { type: 'mod-ok', mod: true, members: modMembers(room) });
    return;
  }
  if (verifyModToken(room, token)) {
    session.isMod = true;
    send(ws, { type: 'mod-ok', mod: true, members: modMembers(room) });
    broadcastPresence(room); // everyone's member list gains the badge
    return;
  }
  conn.modStrikes += 1;
  send(ws, { type: 'mod-denied' });
  if (conn.modStrikes >= 30) {
    try {
      ws.close(1008, 'moderator auth failed');
    } catch {
      /* ignore */
    }
  }
}

function sanitizeNotice(input) {
  if (typeof input !== 'string') return '';
  return input.replace(/\u0000/g, '').trim().slice(0, MAX_NOTICE_CHARS);
}

function resolveTarget(room, payload) {
  const sid = typeof payload?.sid === 'string' ? payload.sid : '';
  const handle = typeof payload?.handle === 'string' ? payload.handle : '';
  let session = sid ? room.sessions.get(sid) : null;
  if (!session && handle) {
    for (const candidate of room.sessions.values()) {
      if (candidate.handle === handle) {
        session = candidate;
        break;
      }
    }
  }
  return {
    session: session || null,
    sid: sid || session?.sid || '',
    handle: handle || session?.handle || '',
  };
}

// Immediate removal (kick/ban): no grace period, and the socket's close
// handler must not start one either (session.ws is cleared first).
function sessionLeaveNow(room, session) {
  if (session.graceTimer) clearTimeout(session.graceTimer);
  session.graceTimer = null;
  session.ws = null;
  room.sessions.delete(session.sid);
  room.handles.delete(session.handle);
}

function handleModAction(conn, payload) {
  const { room, ws, session } = conn;
  if (!session.isMod) {
    conn.modStrikes += 1;
    send(ws, { type: 'error', error: 'forbidden' });
    if (conn.modStrikes >= RATE_STRIKES) {
      try {
        ws.close(1008, 'moderator auth required');
      } catch {
        /* ignore */
      }
    }
    return;
  }

  switch (payload.type) {
    case 'mod-delete': {
      const id = typeof payload.id === 'string' ? payload.id : '';
      const index = room.messages.findIndex((m) => m.id === id);
      if (index < 0) return;
      const old = room.messages[index];
      if (old.kind === 'removed') return;
      // Tombstone: works on ciphertext too (deletion needs no decryption).
      // Handle/time stay so clients show a "removed by moderator" line.
      const tombstone = {
        id: old.id,
        handle: old.handle,
        color: old.color,
        kind: 'removed',
        ts: old.ts,
      };
      room.messages[index] = tombstone;
      broadcast(room, { type: 'deleted', id: old.id, message: tombstone });
      return;
    }

    case 'mod-clear': {
      room.messages = [];
      broadcast(room, { type: 'cleared' });
      return;
    }

    case 'mod-close': {
      if (room.kind === 'lobby') {
        send(ws, { type: 'error', error: 'the lobby cannot be closed' });
        return;
      }
      destroyRoom(room);
      return;
    }

    case 'mod-lock': {
      room.locked = payload.locked === true;
      broadcast(room, { type: 'locked', locked: room.locked });
      return;
    }

    case 'mod-notice': {
      room.notice = sanitizeNotice(payload.text);
      broadcast(room, { type: 'notice', notice: room.notice });
      return;
    }

    case 'mod-kick':
    case 'mod-ban':
    case 'mod-mute':
    case 'mod-unmute': {
      const target = resolveTarget(room, payload);
      if (target.session && target.session === session) {
        send(ws, { type: 'error', error: 'cannot moderate yourself' });
        return;
      }

      const targetWs = target.session?.ws || null;
      if (payload.type === 'mod-kick') {
        if (target.session) {
          if (targetWs) {
            send(targetWs, { type: 'kicked' });
            try {
              targetWs.close(1008, 'kicked by moderator');
            } catch {
              /* ignore */
            }
          }
          sessionLeaveNow(room, target.session);
        } else if (target.handle) {
          room.kickedHandles.add(target.handle);
          room.posters.delete(target.handle);
        }
      } else if (payload.type === 'mod-ban') {
        if (target.session) {
          // Bans are per session id (never IP): this sid may not come back.
          room.bannedSids.add(target.session.sid);
          room.bannedHandles.add(target.session.handle);
          if (targetWs) {
            send(targetWs, { type: 'banned' });
            try {
              targetWs.close(1008, 'banned by moderator');
            } catch {
              /* ignore */
            }
          }
          sessionLeaveNow(room, target.session);
        } else if (target.handle) {
          room.bannedHandles.add(target.handle);
          room.posters.delete(target.handle);
        }
      } else if (target.session) {
        target.session.muted = payload.type === 'mod-mute';
        if (targetWs) send(targetWs, { type: 'muted', muted: target.session.muted });
      } else if (target.handle) {
        if (payload.type === 'mod-mute') room.mutedHandles.add(target.handle);
        else room.mutedHandles.delete(target.handle);
      }
      broadcastPresence(room);
      return;
    }

    default:
      return;
  }
}

// Lobby nickname changes, validated server-side. Empty nick = random.
function handleSetNick(conn, nickInput) {
  const { room, ws, session } = conn;
  if (room.kind !== 'lobby') {
    send(ws, { type: 'nick-error', error: 'private rooms assign handles' });
    return;
  }
  const nick = typeof nickInput === 'string' ? nickInput.trim() : '';
  freshPosters(room);

  let next;
  if (!nick) {
    next = lobbyRandomNick(room);
  } else if (isReservedHandle(nick)) {
    send(ws, { type: 'nick-error', error: 'reserved' });
    return;
  } else if (!NICK_RE.test(nick)) {
    send(ws, { type: 'nick-error', error: 'invalid' });
    return;
  } else {
    // "Taken" applies only to a DIFFERENT session id (or a no-JS poster).
    const taken =
      [...room.sessions.values()].some((s) => s !== session && s.handle === nick) ||
      room.posters.has(nick);
    if (taken) {
      send(ws, { type: 'nick-error', error: 'taken' });
      return;
    }
    next = nick;
  }

  if (next !== session.handle) {
    room.handles.delete(session.handle);
    session.handle = next;
    room.handles.add(next);
  }
  send(ws, { type: 'nick-ok', handle: session.handle, color: session.color });
  broadcastPresence(room);
}

function attach(ws, room, presentedSid = '', wantHandle = '', wantColor = NaN) {
  // Session identity comes from the client (sessionStorage, memory fallback)
  // and is the ONLY key for nickname ownership, presence, bans and mute.
  const sid =
    presentedSid && SID_RE.test(presentedSid)
      ? presentedSid
      : randomBytes(12).toString('base64url');

  // A banned session presenting its old session id never gets in.
  if (room.bannedSids.has(sid)) {
    send(ws, { type: 'banned' });
    try {
      ws.close(1008, 'banned by moderator');
    } catch {
      /* ignore */
    }
    return;
  }

  const existing = room.sessions.get(sid);
  const resumed = Boolean(existing);
  if (existing && existing.ws && existing.ws !== ws) {
    // Same session id on a newer socket: the new connection REPLACES the old
    // one quietly and inherits nickname, color and moderator state. The old
    // socket is told so its tab can show "opened elsewhere".
    const old = existing.ws;
    old.umbraSuperseded = true;
    existing.ws = null;
    send(old, { type: 'replaced' });
    try {
      old.close(4001, 'opened elsewhere');
    } catch {
      /* ignore */
    }
  }

  const session = existing || {
    sid,
    handle: null,
    color: null,
    isMod: false,
    muted: false,
    ws: null,
    lastSeen: Date.now(),
    graceTimer: null,
  };
  if (session.graceTimer) {
    clearTimeout(session.graceTimer); // resumed within grace: no leave/rejoin
    session.graceTimer = null;
  }
  session.ws = ws;
  session.lastSeen = Date.now();
  room.sessions.set(sid, session);

  // Identity selection.
  // Lobby: the client presents a nickname (?nick=). An existing session for
  // this sid KEEPS its nickname (reconnects are never told "taken" for their
  // own name); a new session gets the requested one if valid and free, else a
  // random one with a nickStatus the client can act on.
  // Private rooms: keep the session's handle, or honor ?h= for a new one.
  let nickStatus = null;
  if (room.kind === 'lobby') {
    freshPosters(room);
    if (session.handle) {
      nickStatus = 'resumed';
    } else if (wantHandle) {
      // wantHandle carries ?nick= for lobby connections (see upgrade).
      if (isReservedHandle(wantHandle)) {
        nickStatus = 'reserved';
      } else if (!NICK_RE.test(wantHandle)) {
        nickStatus = 'invalid';
      } else if (room.handles.has(wantHandle) || room.posters.has(wantHandle)) {
        nickStatus = 'taken';
      } else {
        nickStatus = 'ok';
        session.handle = wantHandle;
      }
      if (!session.handle) session.handle = lobbyRandomNick(room);
    } else {
      nickStatus = 'random';
      session.handle = lobbyRandomNick(room);
    }
    if (session.color == null) {
      session.color =
        Number.isInteger(wantColor) && wantColor >= 0 && wantColor < COLORS
          ? wantColor
          : randomInt(COLORS);
    }
  } else {
    if (!session.handle) {
      if (
        HANDLE_RE.test(wantHandle) &&
        !isReservedHandle(wantHandle) &&
        !room.handles.has(wantHandle)
      ) {
        session.handle = wantHandle;
      } else {
        session.handle = uniqueHandle(room.handles);
      }
    }
    if (session.color == null) {
      session.color =
        Number.isInteger(wantColor) && wantColor >= 0 && wantColor < COLORS
          ? wantColor
          : randomInt(COLORS);
    }
  }
  room.handles.add(session.handle);

  const conn = {
    ws,
    room,
    session,
    sid: session.sid,
    modStrikes: 0,
    tokens: RATE_BURST,
    lastRefill: Date.now(),
    strikes: 0,
  };

  totalWsConnections += 1;

  send(ws, {
    type: 'welcome',
    handle: session.handle,
    color: session.color,
    sid,
    mod: session.isMod === true,
    resumed,
    room: room.slug,
    kind: room.kind,
    nickStatus,
    presence: presenceOf(room),
    presenceVersion: room.presenceVersion,
    members: publicMembers(room),
    locked: room.locked === true,
    notice: room.notice,
    messages: room.messages.slice(-100),
  });
  if (session.muted) send(ws, { type: 'muted', muted: true });
  // A resumed moderator keeps the toolbar without re-entering the token
  // (the client re-authenticates anyway on every open).
  if (session.isMod) send(ws, { type: 'mod-ok', mod: true, members: modMembers(room) });
  broadcastPresence(room);

  ws.on('pong', () => {
    ws.umbraMissedPongs = 0;
  });

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      ws.close(1003, 'text only');
      return;
    }

    let payload;
    try {
      payload = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    if (!payload || typeof payload !== 'object') return;

    // App-level keepalive: answered even on an otherwise idle connection so
    // the client can detect a half-open socket in both directions.
    if (payload.type === 'keepalive') {
      send(ws, { type: 'pong' });
      return;
    }

    // Control plane first: moderator auth + actions are not billed to the
    // chat rate-limit bucket (and are re-authorized server-side every time).
    if (payload.type === 'auth-mod') {
      handleModAuth(conn, payload.token);
      return;
    }
    if (typeof payload.type === 'string' && payload.type.startsWith('mod-')) {
      handleModAction(conn, payload);
      return;
    }
    if (payload.type === 'set-nick') {
      handleSetNick(conn, payload.nick);
      return;
    }
    if (payload.type !== 'send') return;

    if (session.muted) {
      send(ws, { type: 'error', error: 'muted' });
      return;
    }
    if (room.locked && !session.isMod) {
      send(ws, { type: 'error', error: 'room locked' });
      return;
    }

    // Kind enforcement at the relay: private rooms are ciphertext-only,
    // the lobby is plaintext-only. Rejected before the rate-limit bucket
    // so downgrade attempts cost the sender nothing but also gain nothing.
    const probe = acceptEnvelope(payload.m);
    if (probe) {
      if (room.kind === 'lobby' && probe.kind === 'enc') {
        send(ws, { type: 'error', error: 'lobby is plaintext only' });
        return;
      }
      if (room.kind !== 'lobby' && probe.kind === 'plain') {
        send(ws, { type: 'error', error: 'encrypted room' });
        return;
      }
    }

    if (!refill(conn)) {
      conn.strikes += 1;
      send(ws, { type: 'error', error: 'slow down' });
      if (conn.strikes >= RATE_STRIKES) ws.close(1008, 'rate limit');
      return;
    }
    conn.tokens -= 1;

    const envelope = acceptEnvelope(payload.m);
    if (!envelope) {
      send(ws, { type: 'error', error: 'invalid message' });
      return;
    }
    if (envelope.kind === 'enc' && envelope.ct.length > MAX_ENVELOPE) return;

    const message = {
      id: randomBytes(8).toString('base64url'),
      handle: session.handle,
      color: session.color,
      ...envelope,
      // Server-stamped from the verified session state only. Any
      // client-supplied role/mod fields above are ignored by construction.
      mod: session.isMod === true,
      ts: Date.now(),
    };
    storeMessage(room, message);
    broadcast(room, { type: 'message', message });
  });

  let counted = true;
  ws.on('close', () => {
    if (counted) {
      counted = false;
      totalWsConnections = Math.max(0, totalWsConnections - 1);
    }
    if (ws.umbraSuperseded) return; // identity already moved to a newer socket
    if (session.ws !== ws) return;  // replaced/kicked/removed elsewhere
    session.ws = null;
    session.lastSeen = Date.now();
    if (room.sessions.get(session.sid) !== session) return;

    // Grace period: the member stays listed as present for GRACE_MS. Only if
    // they don't resume is a single "left" broadcast made.
    const timer = setTimeout(() => {
      session.graceTimer = null;
      if (session.ws) return;
      if (room.sessions.get(session.sid) !== session) return;
      room.sessions.delete(session.sid);
      room.handles.delete(session.handle);
      broadcastPresence(room);
    }, GRACE_MS);
    timer.unref?.();
    session.graceTimer = timer;

    // Moderators see the socket drop immediately; the public count does not
    // flap for a quick resume.
    sendModMembers(room);
  });

  ws.on('error', () => {
    /* never log connection details */
  });
}

// Live sockets for a room (sessions in their grace period hold no socket).
function activeConnections(room) {
  let n = 0;
  for (const session of room.sessions.values()) {
    if (session.ws) n += 1;
  }
  return n;
}

app.server.on('upgrade', (req, socket, head) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    socket.destroy();
    return;
  }
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  if (!originAllowed(req)) {
    socket.destroy();
    return;
  }

  const slug = url.searchParams.get('room') || '';
  const room = validSlug(slug) ? rooms.get(slug) : null;
  if (!room) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  if (activeConnections(room) >= ROOM_CAP) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  if (totalWsConnections >= MAX_WS_CONNECTIONS) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const sid = url.searchParams.get('sid') || '';
  // Lobby connections present ?nick=; private-room reconnects present the
  // previously assigned handle as ?h=. attach() interprets per room kind.
  const wantHandle = url.searchParams.get('nick') || url.searchParams.get('h') || '';
  const wantColor = Number(url.searchParams.get('c'));

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, room, sid, wantHandle, wantColor);
  });
});

wss.on('connection', (ws, _req, room, sid, wantHandle, wantColor) =>
  attach(ws, room, sid, wantHandle, wantColor),
);

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------
setInterval(() => {
  const now = Date.now();
  const cutoff = now - TTL_MS;
  const idleCutoff = now - ROOM_IDLE_MS;
  for (const room of rooms.values()) {
    if (room.messages.length && room.messages[0].ts < cutoff) {
      room.messages = room.messages.filter((m) => m.ts >= cutoff);
    }
    const hadPosters = room.posters.size > 0;
    freshPosters(room);
    if (hadPosters) broadcastPresence(room);
    // Evict rooms with no clients and no activity for ROOM_IDLE_MS (24h by
    // default). A room people are sitting in is not idle, even if quiet.
    // The lobby is permanent: its messages expire above, the room never does.
    if (room.kind !== 'lobby' && room.sessions.size === 0 && room.lastActivity < idleCutoff) {
      rooms.delete(room.slug);
    }
  }
}, SWEEP_MS).unref();

// Drop sockets that stop answering pings: ping every PING_MS, terminate after
// two missed pongs (~2 intervals). A terminated socket goes through the normal
// close path, so the session keeps its grace period.
setInterval(() => {
  for (const room of rooms.values()) {
    for (const session of room.sessions.values()) {
      const ws = session.ws;
      if (!ws) continue;
      if ((ws.umbraMissedPongs || 0) >= 2) {
        ws.terminate();
        continue;
      }
      ws.umbraMissedPongs = (ws.umbraMissedPongs || 0) + 1;
      try {
        ws.ping();
      } catch {
        /* ignore */
      }
    }
  }
}, PING_MS).unref();

// ---------------------------------------------------------------------------
// Health server (loopback only; never forwarded by Tor)
// ---------------------------------------------------------------------------
function healthPayload() {
  return {
    ok: true,
    rooms: privateRoomCount(),
    lobby: rooms.has(LOBBY_SLUG),
    messages: [...rooms.values()].reduce((n, r) => n + r.messages.length, 0),
    connections: totalWsConnections,
    uptime: Math.floor((Date.now() - startedAt) / 1000),
    onion: Boolean(onion),
  };
}

const healthServer = createServer((req, res) => {
  const pathOnly = (req.url || '').split('?')[0];
  if ((req.method !== 'GET' && req.method !== 'HEAD') || pathOnly !== '/health') {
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
} catch (err) {
  console.error('[umbra] failed to start');
  process.exit(1);
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    clearInterval(onionTimer);
    wss.close();
    healthServer.close();
    await app.close().catch(() => {});
    process.exit(0);
  });
}
