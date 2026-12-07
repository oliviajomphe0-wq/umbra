import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import formbody from '@fastify/formbody';
import { WebSocketServer } from 'ws';
import { randomBytes, randomInt } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { landingPage, roomPage, notFoundPage, errorPage } from './render.js';
import { uniqueHandle, randomColor, COLORS } from './words.js';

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
const SLUG_RE = /^[a-z0-9]{12}$/;
const HANDLE_RE = /^[a-z]{2,16}(?:-[a-z]{2,16}){1,2}$/;
const SLUG_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

// ---------------------------------------------------------------------------
// State (memory only; a restart wipes everything)
// ---------------------------------------------------------------------------
/** @type {Map<string, Room>} */
const rooms = new Map();
const startedAt = Date.now();
let totalWsConnections = 0;

function createRoom(slug) {
  const room = {
    slug,
    createdAt: Date.now(),
    lastActivity: Date.now(),
    messages: [],
    clients: new Set(),
    handles: new Set(),
    posters: new Map(),
  };
  rooms.set(slug, room);
  return room;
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
  return typeof slug === 'string' && SLUG_RE.test(slug);
}

function freshPosters(room) {
  const cutoff = Date.now() - PRESENCE_WINDOW_MS;
  let n = 0;
  for (const [handle, ts] of room.posters) {
    if (ts < cutoff) room.posters.delete(handle);
    else n += 1;
  }
  return n;
}

function presenceOf(room) {
  return room.clients.size + freshPosters(room);
}

function roomSummaries() {
  return [...rooms.values()]
    .sort((a, b) => b.lastActivity - a.lastActivity)
    .slice(0, 24)
    .map((r) => ({ slug: r.slug, count: r.messages.length }));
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
    "default-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'",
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
  if (!origin) return true;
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
app.get('/', async (_req, reply) => {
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
  // identity survives reloads without any storage on the client.
  const queryHandle = typeof req.query?.h === 'string' ? req.query.h : '';
  const queryColor = Number(req.query?.c);
  const handle = HANDLE_RE.test(queryHandle) ? queryHandle : uniqueHandle(room.handles);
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

  if (!rooms.has(slug) && rooms.size >= MAX_ROOMS) {
    return reply.code(503).type('text/html; charset=utf-8').send(errorPage({ onion, rooms: roomSummaries(), status: 503 }));
  }
  if (!rooms.has(slug)) createRoom(slug);

  return reply.code(303).header('location', `/r/${slug}`).send();
});

app.post('/api/rooms', async (req, reply) => {
  if (!originAllowed(req)) return reply.code(403).send({ error: 'origin' });
  if (!allowCreate()) return reply.code(429).send({ error: 'slow down' });

  const requested = typeof req.body?.slug === 'string' ? req.body.slug.toLowerCase() : '';
  if (!validSlug(requested)) return reply.code(400).send({ error: 'slug' });
  if (rooms.has(requested)) return reply.code(409).send({ error: 'taken' });
  if (rooms.size >= MAX_ROOMS) return reply.code(503).send({ error: 'capacity' });

  createRoom(requested);
  return reply.code(201).send({ slug: requested });
});

// --- plain POST fallback (JS disabled / Safest mode) ------------------------
app.post('/r/:slug/post', async (req, reply) => {
  if (!originAllowed(req)) return reply.code(403).send();

  const { slug } = req.params;
  const room = validSlug(slug) ? rooms.get(slug) : null;
  if (!room) {
    reply.code(404).type('text/html; charset=utf-8');
    return notFoundPage({ onion, rooms: roomSummaries() });
  }

  const handle = typeof req.body?.handle === 'string' ? req.body.handle : '';
  const colorRaw = Number(req.body?.color);
  const color = Number.isInteger(colorRaw) && colorRaw >= 0 && colorRaw < COLORS ? colorRaw : 0;
  const text = sanitizePlain(req.body?.text);

  if (!HANDLE_RE.test(handle)) return reply.code(400).send();
  if (!text) return reply.code(400).send();

  const message = {
    id: randomBytes(8).toString('base64url'),
    handle,
    color,
    kind: 'plain',
    text,
    ts: Date.now(),
  };
  storeMessage(room, message);
  room.posters.set(handle, message.ts);
  broadcast(room, { type: 'message', message });
  broadcastPresence(room);

  return reply
    .code(303)
    .header('location', `/r/${slug}?h=${encodeURIComponent(handle)}&c=${color}`)
    .send();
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
  for (const client of room.clients) {
    if (client.ws.readyState === client.ws.OPEN) client.ws.send(data);
  }
}

function broadcastPresence(room) {
  broadcast(room, { type: 'presence', n: presenceOf(room) });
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

function attach(ws, room) {
  const handle = uniqueHandle(room.handles);
  const color = randomInt(COLORS);
  const client = {
    ws,
    room,
    handle,
    color,
    tokens: RATE_BURST,
    lastRefill: Date.now(),
    strikes: 0,
    alive: true,
  };

  room.clients.add(client);
  room.handles.add(handle);
  totalWsConnections += 1;

  send(ws, {
    type: 'welcome',
    handle,
    color,
    room: room.slug,
    presence: presenceOf(room),
    messages: room.messages.slice(-100),
  });
  broadcastPresence(room);

  ws.on('pong', () => {
    client.alive = true;
  });

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      ws.close(1003, 'text only');
      return;
    }
    if (!refill(client)) {
      client.strikes += 1;
      send(ws, { type: 'error', error: 'slow down' });
      if (client.strikes >= RATE_STRIKES) ws.close(1008, 'rate limit');
      return;
    }
    client.tokens -= 1;

    let payload;
    try {
      payload = JSON.parse(data.toString('utf8'));
    } catch {
      return;
    }
    if (payload?.type !== 'send') return;

    const envelope = acceptEnvelope(payload.m);
    if (!envelope) {
      send(ws, { type: 'error', error: 'invalid message' });
      return;
    }
    if (envelope.kind === 'enc' && envelope.ct.length > MAX_ENVELOPE) return;

    const message = {
      id: randomBytes(8).toString('base64url'),
      handle: client.handle,
      color: client.color,
      ...envelope,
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
    room.clients.delete(client);
    room.handles.delete(handle);
    broadcastPresence(room);
  });

  ws.on('error', () => {
    /* never log connection details */
  });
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
  if (room.clients.size >= ROOM_CAP) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  if (totalWsConnections >= MAX_WS_CONNECTIONS) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, req, room);
  });
});

wss.on('connection', (ws, _req, room) => attach(ws, room));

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
    if (room.clients.size === 0 && room.lastActivity < idleCutoff) {
      rooms.delete(room.slug);
    }
  }
}, SWEEP_MS).unref();

// Drop sockets that stopped answering pings.
setInterval(() => {
  for (const room of rooms.values()) {
    for (const client of room.clients) {
      if (!client.alive) {
        client.ws.terminate();
        continue;
      }
      client.alive = false;
      try {
        client.ws.ping();
      } catch {
        /* ignore */
      }
    }
  }
}, 30_000).unref();

// ---------------------------------------------------------------------------
// Health server (loopback only; never forwarded by Tor)
// ---------------------------------------------------------------------------
function healthPayload() {
  return {
    ok: true,
    rooms: rooms.size,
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
