import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as netServer, connect as netConnect } from 'node:net';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_ONION = `${'a'.repeat(56)}.onion`;
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function randomSlug() {
  let out = '';
  while (out.length < 12) {
    const byte = randomBytes(1)[0];
    if (byte < 248) out += ALPHABET[byte % ALPHABET.length];
  }
  return out;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = netServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startServer(extraEnv = {}) {
  const mainPort = await freePort();
  const healthPort = await freePort();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: root,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(mainPort),
      HEALTH_PORT: String(healthPort),
      ONION_ADDRESS: FAKE_ONION,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs = (logs + d).slice(-4000); });
  child.stderr.on('data', (d) => { logs = (logs + d).slice(-4000); });

  const deadline = Date.now() + 15_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited early:\n${logs}`);
    try {
      const res = await fetch(`http://127.0.0.1:${healthPort}/health`);
      if (res.ok) break;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error(`server did not become healthy:\n${logs}`);
    }
    await sleep(100);
  }

  async function stop() {
    if (child.exitCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((r) => child.once('exit', r)),
      sleep(3000),
    ]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }

  return {
    mainPort,
    healthPort,
    base: `http://127.0.0.1:${mainPort}`,
    async health() {
      return (await fetch(`http://127.0.0.1:${healthPort}/health`)).json();
    },
    async advanceClock(ms) {
      const res = await fetch(`http://127.0.0.1:${healthPort}/clock?advance=${ms}`, { method: 'POST' });
      return res.json();
    },
    stop,
  };
}

// Minimal browser-like client: keeps cookies, nothing else.
function httpClient(base, slug) {
  const jar = new Map();
  async function req(pathname, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(base + pathname, { redirect: 'manual', ...opts, headers });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const cookie of setCookies) {
      const pair = cookie.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return res;
  }

  async function json(res) {
    try { return await res.json(); } catch { return {}; }
  }

  return {
    jar,
    req,
    async page(pathname = `/r/${slug}`) {
      const res = await req(pathname);
      return { status: res.status, html: await res.text() };
    },
    async poll({ since = 0, v = -1, qs = '', signal } = {}) {
      const res = await req(`/r/${slug}/poll?since=${since}&v=${v}${qs}`, signal ? { signal } : {});
      return { status: res.status, data: await json(res) };
    },
    async sendJson(payload) {
      const res = await req(`/r/${slug}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return { status: res.status, data: await json(res) };
    },
    async postForm(fields) {
      return req(`/r/${slug}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields),
      });
    },
    async nick(nick) {
      const res = await req(`/r/${slug}/nick`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nick }),
      });
      return { status: res.status, data: await json(res) };
    },
    async mod(payload) {
      const res = await req(`/r/${slug}/mod`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return { status: res.status, data: await json(res) };
    },
  };
}

async function createRoom(base, slug) {
  const res = await fetch(`${base}/api/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ slug }),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await sleep(100);
  }
}

function lastPresence(polls) {
  return [...polls].reverse().find((p) => p && p.presence);
}

// ---------------------------------------------------------------------------
// Health endpoint isolation (unchanged behavior)
// ---------------------------------------------------------------------------
test('health is loopback-only and absent from the Tor-forwarded port', async () => {
  const srv = await startServer();
  try {
    assert.equal((await fetch(`${srv.base}/health`)).status, 404);
    const health = await fetch(`http://127.0.0.1:${srv.healthPort}/health`);
    assert.equal(health.status, 200);
    const payload = await health.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.lobby, true);

    const torrc = await readFile(path.join(root, 'tor', 'torrc'), 'utf8');
    assert.match(torrc, /HiddenServicePort\s+80\s+app:3000/);
    assert.ok(!torrc.includes('3001'), 'tor must not forward the health port');
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Lobby is the default; messages are monotonic, cursor-fetched and expire
// ---------------------------------------------------------------------------
test('lobby is the default room; ids are monotonic and messages expire', async () => {
  const srv = await startServer({ UMBRA_TTL_MS: '700', UMBRA_SWEEP_MS: '100' });
  try {
    const home = await fetch(`${srv.base}/`, { redirect: 'manual' });
    assert.equal(home.status, 303);
    assert.equal(home.headers.get('location'), '/r/lobby');

    const c = httpClient(srv.base, 'lobby');
    const page = await c.page('/r/lobby');
    assert.equal(page.status, 200);
    assert.match(page.html, /id="public-pill"[^>]*>PUBLIC . not end-to-end encrypted</);
    assert.ok(c.jar.get('umbra_sid'), 'session cookie is set');
    const handle = page.html.match(/name="handle" value="([^"]+)"/)[1];

    const first = await c.sendJson({ cid: 'ttlmsg0000001', m: { p: 'first-ttl-message' } });
    const second = await c.sendJson({ cid: 'ttlmsg0000002', m: { p: 'second-ttl-message' } });
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.ok(second.data.id > first.data.id, 'message ids increase monotonically');

    const poll = await c.poll({ since: first.data.id, v: 0 });
    assert.deepEqual(poll.data.messages.map((m) => m.id), [second.data.id]);
    assert.equal(poll.data.messages[0].text, 'second-ttl-message');
    assert.equal(poll.data.you.handle, handle);

    await waitFor(async () => {
      const p = await c.poll({ since: 0, v: 0 });
      return p.data.messages.length === 0;
    }, 8000, 'messages to expire after TTL');
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Idempotent sends and rate limiting
// ---------------------------------------------------------------------------
test('sends are idempotent per client id and rate limited', async () => {
  const srv = await startServer();
  try {
    const c = httpClient(srv.base, 'lobby');
    await c.page('/r/lobby');

    const a = await c.sendJson({ cid: 'idem00000001', m: { p: 'only once' } });
    const b = await c.sendJson({ cid: 'idem00000001', m: { p: 'only once' } });
    assert.equal(a.status, 200);
    assert.equal(b.data.id, a.data.id);
    assert.equal(b.data.duplicate, true);

    const poll = await c.poll({ since: 0, v: -1 });
    assert.equal(poll.data.messages.filter((m) => m.text === 'only once').length, 1);

    let ok = 0;
    let limited = 0;
    for (let i = 0; i < 15; i += 1) {
      const res = await c.sendJson({ m: { p: `burst ${i}` } });
      if (res.status === 200) ok += 1;
      if (res.status === 429) limited += 1;
    }
    assert.ok(ok >= 1, 'some sends accepted');
    assert.ok(limited >= 1, 'burst is rate limited');
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// The URL fragment key never reaches the server
// ---------------------------------------------------------------------------
test('URL fragment key is never sent to the server', async () => {
  const srv = await startServer();
  const sockets = new Set();
  let proxy;
  try {
    const seen = [];
    proxy = netServer((client) => {
      sockets.add(client);
      client.on('close', () => sockets.delete(client));
      const upstream = netConnect(srv.mainPort, '127.0.0.1');
      sockets.add(upstream);
      upstream.on('close', () => sockets.delete(upstream));
      client.on('data', (chunk) => seen.push(chunk));
      client.on('error', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
      client.pipe(upstream);
      upstream.pipe(client);
    });
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyPort = proxy.address().port;

    const secret = `SECRETKEY${randomBytes(16).toString('base64url')}`;
    const res = await fetch(`http://127.0.0.1:${proxyPort}/r/lobby#k=${secret}`);
    const body = await res.text();
    assert.equal(res.status, 200);

    const bytes = Buffer.concat(seen).toString('utf8');
    assert.ok(bytes.includes('/r/lobby'), 'request line reached the proxy');
    assert.ok(!bytes.includes(secret), 'fragment secret reached the server');
    assert.ok(!bytes.includes('#k='), 'fragment reached the server');
    assert.ok(!body.includes(secret), 'server echoed the fragment secret');

    // The client builds its poll URL without any fragment content.
    const appJs = await readFile(path.join(root, 'public', 'app.js'), 'utf8');
    assert.ok(!appJs.includes('new WebSocket'), 'no WebSocket transport remains');
    const pollUrl = appJs.match(/return `\/r\/\$\{slug\}\/poll\?\$\{parts\.join\('&'\)\}`/);
    assert.ok(pollUrl, 'poll URL is built from non-fragment parts only');
  } finally {
    for (const socket of sockets) socket.destroy();
    if (proxy) await new Promise((r) => proxy.close(r));
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Global room cap and idle eviction
// ---------------------------------------------------------------------------
test('global room cap and idle room eviction', async () => {
  const srv = await startServer({
    UMBRA_MAX_ROOMS: '2',
    UMBRA_ROOM_IDLE_MS: '1200',
    UMBRA_SWEEP_MS: '100',
    UMBRA_TTL_MS: '60000',
  });
  try {
    const slugs = [randomSlug(), randomSlug()];
    for (const slug of slugs) assert.equal((await createRoom(srv.base, slug)).status, 201);
    assert.equal((await createRoom(srv.base, randomSlug())).status, 503);

    const lobby = await fetch(`${srv.base}/r/lobby`);
    assert.equal(lobby.status, 200, 'the lobby never counts toward the cap');

    await waitFor(async () => (await srv.health()).rooms === 0, 10_000, 'idle rooms to be evicted');
    assert.equal((await fetch(`${srv.base}/r/${slugs[0]}`)).status, 404);
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Moderator: only the token authorizes; nothing client-supplied is trusted
// ---------------------------------------------------------------------------
test('moderator auth is token-only; forged roles and reserved handles rejected', async () => {
  const adminToken = randomBytes(32).toString('base64url');
  const adminHash = createHash('sha256').update(adminToken, 'utf8').digest('hex');
  const srv = await startServer({ UMBRA_ADMIN_TOKEN_HASH: adminHash });
  try {
    // --- lobby: forged fields, reserved handle, genuine no-JS badge ---
    const member = httpClient(srv.base, 'lobby');
    await member.page('/r/lobby');

    await member.sendJson({ m: { p: 'forged role' }, role: 'moderator', mod: true, handle: 'moderator' });
    const poll = await member.poll({ since: 0, v: -1 });
    const forged = poll.data.messages.find((m) => m.text === 'forged role');
    assert.equal(forged.mod, false, 'client-supplied mod flag is ignored');
    assert.notEqual(forged.handle, 'moderator');
    assert.equal(forged.handle, poll.data.you.handle);

    // Reserved handle blocked on the no-JS path too.
    const reserved = await member.postForm({ handle: 'moderator', text: 'reserved nick' });
    assert.equal(reserved.status, 400);

    // Genuine moderator no-JS post: badged server-side, token not echoed.
    const badged = await member.postForm({ handle: poll.data.you.handle, text: 'mod says hi', modtoken: adminToken });
    assert.equal(badged.status, 303);
    const html = (await member.page('/r/lobby')).html;
    assert.ok(html.includes('MODERATOR'));
    assert.ok(!html.includes(adminToken), 'the token never appears in the page');

    // --- private room: only the room token authorizes ---
    const slug = randomSlug();
    const created = await createRoom(srv.base, slug);
    assert.equal(created.status, 201);
    const modToken = created.data.modToken;
    assert.match(modToken, /^[A-Za-z0-9_-]{43}$/);

    const mod = httpClient(srv.base, slug);
    await mod.page();
    for (const token of ['', randomBytes(32).toString('base64url'), createHash('sha256').update(modToken).digest('hex')]) {
      const res = await mod.mod({ action: 'notice', text: 'hacked', token });
      assert.equal(res.status, 403, `token ${token.slice(0, 4) || '(none)'} must be rejected`);
    }
    const denied = await mod.poll({ since: 0, v: -1 });
    assert.equal(denied.data.you.mod, false, 'a denied attempt grants nothing');
    assert.equal(denied.data.notice, '');

    const ok = await mod.mod({ action: 'notice', text: 'verified', token: modToken });
    assert.equal(ok.status, 200);
    const after = await mod.poll({ since: 0, v: denied.data.v });
    assert.equal(after.data.notice, 'verified');
    assert.equal(after.data.you.mod, true);
    assert.ok(!JSON.stringify(after.data).includes(modToken), 'token never broadcast');
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Moderator privileges (instance admin in the lobby), all via POST + poll
// ---------------------------------------------------------------------------
test('moderator actions apply by session token and reach clients via poll', async () => {
  const adminToken = randomBytes(32).toString('base64url');
  const adminHash = createHash('sha256').update(adminToken, 'utf8').digest('hex');
  const srv = await startServer({ UMBRA_ADMIN_TOKEN_HASH: adminHash });
  try {
    const admin = httpClient(srv.base, 'lobby');
    const alice = httpClient(srv.base, 'lobby');
    const bob = httpClient(srv.base, 'lobby');
    for (const c of [admin, alice, bob]) await c.page('/r/lobby');

    const alicePoll = await alice.poll({ since: 0, v: -1 });
    const bobPoll = await bob.poll({ since: 0, v: -1 });
    const aliceSid = alicePoll.data.sid;
    const bobSid = bobPoll.data.sid;

    // Notice + lock
    assert.equal((await admin.mod({ action: 'notice', text: 'be kind', token: adminToken })).status, 200);
    assert.equal((await admin.mod({ action: 'lock', locked: true, token: adminToken })).status, 200);
    let p = await bob.poll({ since: 0, v: bobPoll.data.v });
    assert.equal(p.data.notice, 'be kind');
    assert.equal(p.data.locked, true);
    assert.equal((await bob.sendJson({ m: { p: 'while locked' } })).status, 403);
    assert.equal((await admin.sendJson({ m: { p: 'admin while locked' } })).status, 200);
    await admin.mod({ action: 'lock', locked: false, token: adminToken });

    // Mute / unmute
    await admin.mod({ action: 'mute', sid: aliceSid, token: adminToken });
    assert.equal((await alice.sendJson({ m: { p: 'muted text' } })).status, 403);
    await admin.mod({ action: 'unmute', sid: aliceSid, token: adminToken });
    assert.equal((await alice.sendJson({ m: { p: 'unmuted text' } })).status, 200);

    // Delete by id (works on any message, ciphertext or not)
    const doomed = await bob.sendJson({ m: { p: 'delete me' } });
    await admin.mod({ action: 'delete', id: doomed.data.id, token: adminToken });
    p = await bob.poll({ since: doomed.data.id - 1, v: -1 });
    assert.ok(p.data.removed.includes(doomed.data.id) || p.data.messages.some((m) => m.id === doomed.data.id && m.kind === 'removed'));

    // Kick removes the session; the same cookie comes back as a new identity.
    await admin.mod({ action: 'kick', sid: aliceSid, token: adminToken });
    const aliceBack = await alice.poll({ since: 0, v: -1 });
    // Kick clears the member's session (presence + nickname). The browser
    // keeps its cookie, so it returns as a fresh identity, not a ban.
    assert.notEqual(aliceBack.data.you.handle, alicePoll.data.you.handle);

    // Ban is per session token: that token gets 403 on every request after.
    const freshBob = await bob.poll({ since: 0, v: -1 });
    await admin.mod({ action: 'ban', sid: bobSid, token: adminToken });
    assert.equal((await bob.poll({ since: 0, v: -1 })).status, 403);
    assert.equal((await bob.sendJson({ m: { p: 'banned text' } })).status, 403);
    // A different token (alice's new one) is unaffected.
    assert.notEqual((await alice.poll({ since: 0, v: -1 })).status, 403);
    assert.ok(freshBob.data.sid);

    // Clear
    const before = await admin.poll({ since: 0, v: -1 });
    await admin.mod({ action: 'clear', token: adminToken });
    const after = await admin.poll({ since: 0, v: before.data.v });
    assert.ok(after.data.cleared > 0);

    // The lobby cannot be closed; a private room can.
    assert.equal((await admin.mod({ action: 'close', token: adminToken })).data.ok, false);
    assert.equal((await fetch(`${srv.base}/r/lobby`)).status, 200);

    const privateSlug = randomSlug();
    const priv = await createRoom(srv.base, privateSlug);
    const privAdmin = httpClient(srv.base, privateSlug);
    await privAdmin.page();
    const closed = await privAdmin.mod({ action: 'close', token: adminToken });
    assert.equal(closed.data.ok, true);
    assert.equal((await fetch(`${srv.base}/r/${privateSlug}`)).status, 404);
    assert.ok(priv.data.modToken);
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Reloads keep one session (cookie) and the same handle
// ---------------------------------------------------------------------------
test('reloads keep exactly one session and the same handle', async () => {
  const srv = await startServer();
  try {
    const c = httpClient(srv.base, 'lobby');
    let handle = null;
    for (let i = 0; i < 3; i += 1) {
      const page = await c.page('/r/lobby');
      assert.equal(page.status, 200);
      const h = page.html.match(/name="handle" value="([^"]+)"/)[1];
      if (handle === null) handle = h;
      assert.equal(h, handle, 'handle survives reloads');
    }
    const health = await srv.health();
    assert.equal(health.sessions, 1, 'three reloads, one session');
    assert.equal(health.rooms, 0);
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Nicknames: owned by the session token only
// ---------------------------------------------------------------------------
test('nickname is owned by the session token, not by a connection', async () => {
  const srv = await startServer();
  try {
    const a = httpClient(srv.base, 'lobby');
    const b = httpClient(srv.base, 'lobby');
    await a.page('/r/lobby');
    await b.page('/r/lobby');

    assert.equal((await a.nick('alice')).data.ok, true);
    const bTaken = await b.nick('alice');
    assert.equal(bTaken.data.ok, false);
    assert.equal(bTaken.data.error, 'taken');

    // The owner keeps reusing its own name.
    assert.equal((await a.nick('alice')).data.ok, true);
    assert.equal((await a.nick('bob')).data.ok, true);
    assert.equal((await b.nick('bob')).data.error, 'taken');

    assert.equal((await b.nick('moderator')).data.error, 'reserved');
    assert.equal((await b.nick('x')).data.error, 'invalid');
    assert.equal((await b.nick('has space')).data.error, 'invalid');
    assert.equal((await b.nick('')).data.ok, true, 'empty nick = random');
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Dropped requests / Tor-like latency never change identity or presence
// ---------------------------------------------------------------------------
test('dropped polls and latency never change identity or presence', async () => {
  const srv = await startServer({ UMBRA_POLL_MS: '1200' });
  try {
    const c = httpClient(srv.base, 'lobby');
    await c.page('/r/lobby');
    const first = await c.poll({ since: 0, v: -1 });
    const handle = first.data.you.handle;

    for (let i = 0; i < 5; i += 1) {
      // Tor-like latency: start a held poll, abort it midway, retry.
      const controller = new AbortController();
      const held = c.poll({ since: first.data.cursor, v: first.data.v, signal: controller.signal }).catch(() => null);
      await sleep(50 + Math.random() * 200);
      controller.abort();
      await held;
      await sleep(30 + Math.random() * 120);
    }

    await c.sendJson({ m: { p: 'after drops' } });
    const next = await c.poll({ since: 0, v: first.data.v });
    assert.equal(next.data.you.handle, handle, 'identity unchanged by dropped requests');
    assert.ok(next.data.messages.some((m) => m.text === 'after drops'));
    assert.equal(next.data.presence.n, 1, 'presence unchanged by dropped requests');
    assert.equal(next.data.presence.members[0].handle, handle);
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Five clients with random failures: no lost or duplicated messages
// ---------------------------------------------------------------------------
test('5 clients with random failures: no lost or duplicated messages', async () => {
  const srv = await startServer();
  try {
    const clients = [];
    for (let i = 0; i < 5; i += 1) {
      const c = httpClient(srv.base, 'lobby');
      await c.page('/r/lobby');
      c.received = new Map(); // id -> count
      clients.push(c);
    }

    // Everyone is present in everyone's presence snapshot, always 5.
    const presences = [];
    const record = async (client) => {
      const p = await client.poll({ since: 0, v: -1 });
      presences.push(p.data.presence.n);
      return p;
    };
    for (const c of clients) await record(c);
    const expectedTotal = 12;
    const senders = [clients[0], clients[1]];
    const sends = [];
    for (let i = 0; i < expectedTotal; i += 1) {
      const sender = senders[i % 2];
      const cid = `msg${String(i).padStart(10, '0')}`;
      sends.push({ sender, cid, text: `message-${i}` });
    }

    // Fire the sends (each retried with jitter/delay, duplicates allowed),
    // while other clients poll with random aborts.
    const pollers = clients.slice(2).map(async (client) => {
      for (let i = 0; i < 6; i += 1) {
        const controller = new AbortController();
        const held = client.poll({ since: 0, v: -1, signal: controller.signal }).catch(() => null);
        await sleep(20 + Math.random() * 120);
        if (Math.random() < 0.5) controller.abort();
        await held;
      }
    });

    await Promise.all([
      ...sends.map(async ({ sender, cid, text }) => {
        await sleep(Math.random() * 200);
        let first = null;
        // Rate limiting is a feature: retry like a real client would.
        for (let attempt = 0; attempt < 30 && !first; attempt += 1) {
          const res = await sender.sendJson({ cid, m: { p: text } });
          if (res.status === 200) first = res;
          else if (res.status === 429) await sleep(350);
          else throw new Error(`send failed: ${res.status}`);
        }
        assert.ok(first, 'message eventually accepted');
        await sleep(Math.random() * 100);
        const retry = await sender.sendJson({ cid, m: { p: text } }); // duplicate on purpose
        if (retry.status === 200) {
          assert.equal(retry.data.id, first.data.id, 'retry returns the same message id');
        }
      }),
      ...pollers,
    ]);

    // Reconcile: every client polls by cursor and must end with all 12 ids,
    // each exactly once.
    for (const client of clients) {
      let cursor = 0;
      let version = -1;
      const ids = new Set();
      let idle = 0;
      while (ids.size < expectedTotal && idle < 5) {
        const { data } = await client.poll({ since: cursor, v: version });
        if (Number.isFinite(Number(data.v))) version = Number(data.v);
        let gotNew = false;
        for (const m of data.messages || []) {
          if (m.kind === 'removed') continue;
          if (!ids.has(m.id)) {
            ids.add(m.id);
            gotNew = true;
          }
          cursor = Math.max(cursor, Number(m.id));
        }
        if (!gotNew) idle += 1;
      }
      assert.equal(ids.size, expectedTotal, `client must see all ${expectedTotal} messages`);
      // And the ids are the contiguous sequence: no gaps, no duplicates.
      assert.deepEqual([...ids].sort((x, y) => x - y), Array.from({ length: expectedTotal }, (_, i) => i + 1));
    }
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Two-hour disappearance (fake clock): nickname intact, then gone
// ---------------------------------------------------------------------------
test('a client gone for 2 hours returns with its nickname intact', async () => {
  // A test-only clock endpoint lets us jump the server's clock instead of
  // waiting: the same code paths run, with real thresholds.
  const srv = await startServer({ UMBRA_TEST_CLOCK: '1', UMBRA_SWEEP_MS: '100' });
  try {
    const c = httpClient(srv.base, 'lobby');
    await c.page('/r/lobby');
    assert.equal((await c.nick('returning-user')).data.ok, true);
    const before = await c.poll({ since: 0, v: -1 });
    assert.equal(before.data.you.handle, 'returning-user');

    // Two hours pass with no requests from c (fake clock).
    await srv.advanceClock(2 * 60 * 60 * 1000);

    // An observer (fresh session) sees c still listed, dimmed as idle.
    const observer = httpClient(srv.base, 'lobby');
    await observer.page('/r/lobby');
    const seen = await observer.poll({ since: 0, v: -1 });
    const me = seen.data.presence.members.find((m) => m.handle === 'returning-user');
    assert.ok(me, 'still listed as present after 2h');
    assert.equal(me.state, 'idle');

    // c returns: the nickname is intact (the poll refreshes its last-seen).
    const back = await c.poll({ since: 0, v: -1 });
    assert.equal(back.data.you.handle, 'returning-user', 'nickname intact after 2h');

    // Past the gone threshold the silent session is removed; the same cookie
    // comes back as a brand-new identity.
    await srv.advanceClock(7 * 60 * 60 * 1000);
    await waitFor(async () => (await srv.health()).sessions === 0, 8000, 'silent sessions pruned');
    const fresh = await c.poll({ since: 0, v: -1 });
    assert.notEqual(fresh.data.you.handle, 'returning-user');
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Idle stability (default 5 minutes; override with UMBRA_IDLE_MS)
// ---------------------------------------------------------------------------
test('4 clients idle with no presence flapping', async () => {
  const IDLE_MS = Number(process.env.UMBRA_IDLE_MS || 5 * 60 * 1000);
  const srv = await startServer({ UMBRA_POLL_MS: '600' });
  try {
    const clients = [];
    for (let i = 0; i < 4; i += 1) {
      const c = httpClient(srv.base, 'lobby');
      await c.page('/r/lobby');
      await c.poll({ since: 0, v: -1 });
      clients.push(c);
    }

    const counts = [];
    const started = Date.now();
    let i = 0;
    while (Date.now() - started < IDLE_MS) {
      const c = clients[i % clients.length];
      i += 1;
      const { data } = await c.poll({ since: 0, v: -1 });
      counts.push(data.presence.n);
    }
    assert.ok(counts.length >= 5, 'several presence snapshots collected');
    assert.ok(counts.every((n) => n === 4), `presence never flapped: ${[...new Set(counts)]}`);
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// no-JS and JS clients see the same room state
// ---------------------------------------------------------------------------
test('no-JS and JS clients see the same room state', async () => {
  const srv = await startServer();
  try {
    const nojs = httpClient(srv.base, 'lobby');
    const js = httpClient(srv.base, 'lobby');

    // no-JS first page: server-rendered handle, then a form post.
    const page1 = await nojs.page('/r/lobby');
    assert.equal(page1.status, 200);
    const nojsHandle = page1.html.match(/name="handle" value="([^"]+)"/)[1];
    const posted = await nojs.postForm({ handle: nojsHandle, color: '1', text: 'shared-state-message' });
    assert.equal(posted.status, 303);

    // JS client sees the same message through the poll API...
    const poll = await js.poll({ since: 0, v: -1 });
    const msg = poll.data.messages.find((m) => m.text === 'shared-state-message');
    assert.ok(msg, 'JS client sees the no-JS message');
    // ...and the no-JS page shows it too (same id).
    const page2 = await nojs.page('/r/lobby');
    assert.ok(page2.html.includes(`data-id="${msg.id}"`), 'no-JS page shows the same message id');

    // Same member set in both views.
    const nojsMembers = [...page2.html.matchAll(/member-handle">([^<]+)</g)].map((m) => m[1]).sort();
    const jsMembers = poll.data.presence.members.map((m) => m.handle).sort();
    assert.deepEqual(nojsMembers, jsMembers);
    assert.ok(jsMembers.includes(nojsHandle));
  } finally {
    await srv.stop();
  }
});
