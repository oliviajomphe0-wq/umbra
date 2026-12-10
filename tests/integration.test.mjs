import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as netServer, connect as netConnect } from 'node:net';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { scryptSync, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { landingPage } from '../server/render.js';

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
    getLogs: () => logs,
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
let nickCounter = 0;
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
      let res = await req(pathname);
      let html = await res.text();
      if (html.includes('id="name-form"')) {
        // Rooms now open on a name screen: claim an explicit unique name
        // (as a real visitor would) and reload into the room.
        const roomSlug = (pathname.match(/\/r\/([^/?]+)/) || [])[1] || slug;
        nickCounter += 1;
        const claim = await req(`/r/${roomSlug}/nick`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ nick: `tester${nickCounter}` }),
        });
        await claim.text();
        res = await req(pathname);
        html = await res.text();
      }
      return { status: res.status, html };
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
    async loginMod(password) {
      const res = await req('/mod/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password, room: slug, sid: jar.get('umbra_sid') || undefined }),
      });
      return { status: res.status, data: await json(res) };
    },
    async logoutMod() {
      const res = await req('/mod/logout', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ room: slug, sid: jar.get('umbra_sid') || undefined }),
      });
      return { status: res.status, data: await json(res) };
    },
    async postFormTo(pathname, fields) {
      return req(pathname, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields),
      });
    },
    async leave() {
      const res = await req(`/r/${slug}/leave`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sid: jar.get('umbra_sid') || undefined }),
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

const MOD_PASSWORD = 'correct-horse-battery-staple-99';

function writeModPasswordFile(password, file) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  const line = `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}\n`;
  if (file) {
    writeFileSync(file, line, { mode: 0o600 });
    return file;
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), 'umbra-mod-'));
  const target = path.join(dir, 'mod-password-hash');
  writeFileSync(target, line, { mode: 0o600 });
  return target;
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
// Landing page at "/": front door only — no cookie, no session, no side effects
// ---------------------------------------------------------------------------
test('landing page serves at / with no cookie or session; CTAs work', async () => {
  const srv = await startServer({ UMBRA_ONION_ADDRESS: FAKE_ONION, ONION_ADDRESS: '' });
  try {
    const before = await srv.health();
    assert.equal(before.rooms, 0);
    assert.equal(before.sessions, 0);

    const res = await fetch(`${srv.base}/`, { redirect: 'manual' });
    assert.equal(res.status, 200);
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    assert.deepEqual(setCookies, [], 'landing sets no cookies');
    const html = await res.text();

    assert.match(html, /<title>umbra/);
    assert.match(html, /<h1[^>]*>Your private space on Tor\./);
    assert.match(html, /onion service online/);
    assert.match(html, /Enter the lobby/);
    assert.match(html, /Create private room/);
    assert.ok(html.includes('Lobby') && html.includes('Private rooms'), 'spaces render');
    assert.ok(html.includes('No accounts') && html.includes('No logs') && html.includes('Messages vanish'));
    assert.ok(html.includes(FAKE_ONION), 'footer shows the real onion address');
    assert.ok(html.includes('Best experienced in Tor Browser'));
    assert.ok(!html.includes('/welcome'), 'old /welcome landing is gone');
    assert.ok(!/<script/i.test(html), 'landing needs no JavaScript at all');
    assert.ok(/<header[\s>]/.test(html) && /<main[\s>]/.test(html) && /<footer[\s>]/.test(html), 'landmarks present');
    assert.ok((html.match(/<h1[\s>]/g) || []).length === 1, 'exactly one H1');

    // Zero external requests: no absolute http(s) in link/script/img/form targets,
    // and the stylesheet only loads self-hosted fonts.
    assert.ok(!/<(?:a|link|script|img|form)\b[^>]+(?:href|src|action)\s*=\s*"https?:\/\//i.test(html));
    const css = await readFile(path.join(root, 'public', 'styles.css'), 'utf8');
    assert.ok(!/https?:\/\//.test(css), 'stylesheet has no external URLs');
    assert.ok(!/@import/.test(css), 'stylesheet has no imports');
    const urlRefs = [...css.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1].replace(/['"]/g, ''));
    assert.ok(urlRefs.length > 0 && urlRefs.every((u) => u.startsWith('/fonts/')), 'only self-hosted fonts are loaded');

    // Visiting "/" changed nothing on the server.
    const after = await srv.health();
    assert.equal(after.rooms, before.rooms);
    assert.equal(after.sessions, before.sessions);
    assert.equal(after.messages, before.messages);

    // The old route folds into the one landing page.
    const welcome = await fetch(`${srv.base}/welcome`, { redirect: 'manual' });
    assert.equal(welcome.status, 303);
    assert.equal(welcome.headers.get('location'), '/');

    // Both CTAs lead to working routes.
    assert.equal((await fetch(`${srv.base}/r/lobby`)).status, 200);
    const slug = randomSlug();
    const create = await fetch(`${srv.base}/rooms`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ slug }),
      redirect: 'manual',
    });
    assert.equal(create.status, 303);
    assert.equal(create.headers.get('location'), `/r/${slug}`);
  } finally {
    await srv.stop();
  }
});

test('landing spaces: "soon" renders dashed and non-clickable; live ones link', async () => {
  const html = landingPage({
    onion: FAKE_ONION,
    spaces: [
      { id: 'later-thing', title: 'Later thing', description: 'Not yet.', href: '/later', status: 'soon', order: 30 },
      { id: 'lobby', title: 'Lobby', description: 'Open now.', href: '/r/lobby', status: 'live', order: 10 },
    ],
  });
  assert.ok(html.includes('Later thing'));
  assert.ok(html.includes('is-soon'), 'soon card is dashed/non-clickable styling');
  assert.ok(html.includes('>Soon<'));
  assert.ok(!html.includes('href="/later"'), 'soon card has no link target');
  assert.ok(!/<a[^>]*>(?:(?!href="\/r\/lobby")[^<])*Later thing/.test(html));
  assert.ok(html.includes('href="/r/lobby"'), 'live card links to its route');
  assert.ok(html.indexOf('Lobby') < html.indexOf('Later thing'), 'cards follow config order');

  const noOnion = landingPage({ onion: null, spaces: [] });
  assert.ok(!noOnion.includes('class="site-onion"'), 'onion address is hidden when unavailable');
  assert.ok(noOnion.includes('Best experienced in Tor Browser'));
});

// ---------------------------------------------------------------------------
// Lobby is the default; messages are monotonic, cursor-fetched and expire
// ---------------------------------------------------------------------------
test('lobby is the default room; ids are monotonic and messages expire', async () => {
  const srv = await startServer({ UMBRA_TTL_MS: '700', UMBRA_SWEEP_MS: '100' });
  try {
    const home = await fetch(`${srv.base}/`, { redirect: 'manual' });
    assert.equal(home.status, 200, '"/" is the landing page now, not a redirect');

    const c = httpClient(srv.base, 'lobby');
    const page = await c.page('/r/lobby');
    assert.equal(page.status, 200);
    assert.match(page.html, /id="public-pill"[^>]*>PUBLIC/);
    assert.ok(page.html.includes('pill-long'), 'long PUBLIC label present (shortened on narrow screens)');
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
test('mod password login: wrong rejected, right grants everywhere, forged roles ignored', async () => {
  const passwordFile = writeModPasswordFile(MOD_PASSWORD);
  const srv = await startServer({
    UMBRA_MOD_PASSWORD_FILE: passwordFile,
    UMBRA_MOD_DELAY_MS: '25',
  });
  try {
    // --- lobby: forged fields, reserved handle, badged no-JS post after login ---
    const member = httpClient(srv.base, 'lobby');
    const page = await member.page('/r/lobby');
    assert.ok(page.html.includes('id="mod-btn"'), 'MOD button present');
    assert.ok(page.html.includes('aria-label="Moderator login"'), 'MOD button offered when configured');

    await member.sendJson({ m: { p: 'forged role' }, role: 'moderator', mod: true, handle: 'moderator', password: MOD_PASSWORD });
    let poll = await member.poll({ since: 0, v: -1 });
    const forged = poll.data.messages.find((m) => m.text === 'forged role');
    assert.equal(forged.mod, false, 'a password in a send body grants nothing');
    assert.equal(forged.handle, poll.data.you.handle);

    // A forged handle field in a send body is inert: the message posts
    // under the session's own chosen name, never an assigned/spoofed one.
    const reserved = await member.postForm({ handle: 'moderator', text: 'reserved nick' });
    assert.equal(reserved.status, 303);
    poll = await member.poll({ since: 0, v: -1 });
    const forgedHandleMsg = poll.data.messages.find((m) => m.text === 'reserved nick');
    assert.equal(forgedHandleMsg.handle, poll.data.you.handle, 'forged handle field ignored; own name used');

    const wrong = await member.loginMod('definitely-wrong-password');
    assert.equal(wrong.status, 401);
    assert.equal(wrong.data.error, 'wrong password');
    poll = await member.poll({ since: 0, v: -1 });
    assert.equal(poll.data.you.mod, false, 'a failed login grants nothing');

    const forgedAction = await member.mod({ action: 'notice', text: 'hacked', role: 'moderator', mod: true, token: 'x' });
    assert.equal(forgedAction.status, 403, 'forged role on /mod is ignored');

    const right = await member.loginMod(MOD_PASSWORD);
    assert.equal(right.status, 200);
    assert.equal(right.data.role, 'mod');
    assert.equal(right.data.mod, undefined, 'login returns only the role');
    assert.ok(!JSON.stringify(right.data).includes(MOD_PASSWORD));

    // Genuine moderator no-JS post: badged because the SESSION is moderator.
    const badged = await member.postForm({ handle: poll.data.you.handle, text: 'mod says hi' });
    assert.equal(badged.status, 303);
    const html = (await member.page('/r/lobby')).html;
    assert.ok(html.includes('MODERATOR'));
    assert.ok(html.includes('MOD ON'), 'composer MOD button shows the active state');
    assert.ok(!html.includes(MOD_PASSWORD), 'password never appears in the page');
    poll = await member.poll({ since: 0, v: -1 });
    assert.equal(poll.data.you.mod, true);
    assert.ok(poll.data.messages.some((m) => m.text === 'mod says hi' && m.mod === true));
    assert.ok(!JSON.stringify(poll.data).includes(MOD_PASSWORD), 'password never broadcast');
    assert.ok(!srv.getLogs().includes(MOD_PASSWORD), 'password never logged');

    // Rights follow the session token into a private room (same cookie).
    const slug = randomSlug();
    const created = await createRoom(srv.base, slug);
    assert.equal(created.status, 201);
    assert.equal(created.data.modToken, undefined, 'no moderator token is minted anymore');

    const priv = httpClient(srv.base, slug);
    priv.jar.set('umbra_sid', member.jar.get('umbra_sid'));
    await priv.page();
    const privPoll = await priv.poll({ since: 0, v: -1 });
    assert.equal(privPoll.data.you.mod, true, 'mod grant applies in every room');

    // Plaintext in a private room is still refused (moderator included).
    const plain = await priv.sendJson({ m: { p: 'must not land' } });
    assert.equal(plain.status, 403);
    const enc = await priv.sendJson({
      m: { k: 'aes-gcm', iv: randomBytes(12).toString('base64url'), ct: randomBytes(24).toString('base64url') },
    });
    assert.equal(enc.status, 200);
    const encPoll = await priv.poll({ since: enc.data.id - 1, v: -1 });
    assert.equal(encPoll.data.messages[0].mod, true, 'ciphertext from a moderator is badged');

    // Leave mod drops rights everywhere for this session.
    const left = await member.logoutMod();
    assert.equal(left.data.ok, true);
    const afterLeave = await priv.poll({ since: 0, v: -1 });
    assert.equal(afterLeave.data.you.mod, false, 'Leave mod revokes in every room');
    assert.equal((await priv.mod({ action: 'notice', text: 'nope' })).status, 403);
  } finally {
    await srv.stop();
  }
});

test('mod login delay is constant and lockout backs off exponentially', async () => {
  const passwordFile = writeModPasswordFile(MOD_PASSWORD);
  const srv = await startServer({
    UMBRA_MOD_PASSWORD_FILE: passwordFile,
    // Deliberately no UMBRA_MOD_DELAY_MS override here: assert the real ~1s.
  });
  try {
    const c = httpClient(srv.base, 'lobby');
    await c.page('/r/lobby');
    const t0 = Date.now();
    const wrong = await c.loginMod('wrong-password-1');
    const elapsedWrong = Date.now() - t0;
    assert.equal(wrong.status, 401);
    assert.equal(wrong.data.error, 'wrong password');
    assert.ok(elapsedWrong >= 900, `wrong attempt took ${elapsedWrong}ms`);
    assert.ok(elapsedWrong < 4000, `wrong attempt took ${elapsedWrong}ms (should be ~1s)`);
  } finally {
    await srv.stop();
  }
});

test('mod lockout: 5 failures lock, correct password is refused, backoff doubles', async () => {
  const passwordFile = writeModPasswordFile(MOD_PASSWORD);
  const srv = await startServer({
    UMBRA_MOD_PASSWORD_FILE: passwordFile,
    UMBRA_MOD_DELAY_MS: '20',
    UMBRA_MOD_LOCK_BASE_MS: '700',
  });
  try {
    const c = httpClient(srv.base, 'lobby');
    await c.page('/r/lobby');

    for (let i = 0; i < 5; i += 1) {
      assert.equal((await c.loginMod(`wrong-${i}`)).status, 401);
    }
    const locked = await c.loginMod(MOD_PASSWORD);
    assert.equal(locked.status, 429);
    assert.equal(locked.data.error, 'too many attempts, try later');

    await sleep(850); // first lock (700ms) expires
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await c.loginMod(`wrong-again-${i}`)).status, 401);
    }
    // Second lock is doubled (~1.4s): still locked after the first duration.
    await sleep(850);
    assert.equal((await c.loginMod(MOD_PASSWORD)).status, 429);
    await sleep(800);
    assert.equal((await c.loginMod(MOD_PASSWORD)).status, 200);
  } finally {
    await srv.stop();
  }
});

test('changing the mod password revokes live moderator sessions', async () => {
  const passwordFile = writeModPasswordFile(MOD_PASSWORD);
  const srv = await startServer({
    UMBRA_MOD_PASSWORD_FILE: passwordFile,
    UMBRA_MOD_DELAY_MS: '20',
  });
  try {
    const c = httpClient(srv.base, 'lobby');
    await c.page('/r/lobby');
    assert.equal((await c.loginMod(MOD_PASSWORD)).status, 200);
    assert.equal((await c.mod({ action: 'notice', text: 'before rotation' })).status, 200);

    writeModPasswordFile('a-brand-new-password-42', passwordFile);

    const poll = await c.poll({ since: 0, v: -1 });
    assert.equal(poll.data.you.mod, false, 'old grant revoked on password change');
    assert.equal((await c.mod({ action: 'notice', text: 'after rotation' })).status, 403);

    assert.equal((await c.loginMod(MOD_PASSWORD)).status, 401, 'old password no longer works');
    assert.equal((await c.loginMod('a-brand-new-password-42')).status, 200, 'new password works');
  } finally {
    await srv.stop();
  }
});

test('no-JS /mod page: form login, controls via forms, logout', async () => {
  const passwordFile = writeModPasswordFile(MOD_PASSWORD);
  const srv = await startServer({
    UMBRA_MOD_PASSWORD_FILE: passwordFile,
    UMBRA_MOD_DELAY_MS: '20',
  });
  try {
    const c = httpClient(srv.base, 'lobby');
    await c.page('/r/lobby');

    const page = await c.page('/mod?room=lobby');
    assert.equal(page.status, 200);
    assert.match(page.html, /name="password" type="password" autocomplete="off"/);
    assert.ok(page.html.includes('>Unlock</button>'));

    const wrong = await c.req('/r/lobby/mod/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: 'nope-nope-nope' }),
    });
    assert.equal(wrong.status, 401);
    const wrongHtml = await wrong.text();
    assert.ok(wrongHtml.includes('wrong password'));
    assert.ok(!wrongHtml.includes('nope-nope-nope'));

    const right = await c.req('/r/lobby/mod/login', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ password: MOD_PASSWORD }),
    });
    assert.equal(right.status, 303);
    assert.equal(right.headers.get('location'), '/r/lobby');

    const control = await c.page('/mod?room=lobby');
    assert.ok(control.html.includes('Leave mod'));
    assert.ok(control.html.includes('name="action" value="notice"'));

    const notice = await c.postFormTo('/r/lobby/mod', { action: 'notice', text: 'no-js notice' });
    assert.equal(notice.status, 303);
    assert.ok((await c.page('/mod?room=lobby')).html.includes('no-js notice'));

    const out = await c.postFormTo('/r/lobby/mod/logout', {});
    assert.equal(out.status, 303);
    const again = await c.page('/mod?room=lobby');
    assert.ok(again.html.includes('>Unlock</button>'), 'logged out: login form is back');
  } finally {
    await srv.stop();
  }
});

test('mod login disabled without a password file', async () => {
  const srv = await startServer({
    UMBRA_MOD_PASSWORD_FILE: '/nonexistent/umbra-test/mod-password-hash',
    UMBRA_MOD_DELAY_MS: '20',
  });
  try {
    const c = httpClient(srv.base, 'lobby');
    const page = await c.page('/r/lobby');
    assert.ok(page.html.includes('mod not configured'));
    const login = await c.loginMod('anything-at-all-12');
    assert.equal(login.status, 403);
    assert.equal(login.data.error, 'mod not configured');
    assert.equal((await c.mod({ action: 'notice', text: 'x' })).status, 403);
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Moderator privileges (password login in the lobby), all via POST + poll
// ---------------------------------------------------------------------------
test('moderator actions apply by session token and reach clients via poll', async () => {
  const passwordFile = writeModPasswordFile(MOD_PASSWORD);
  const srv = await startServer({
    UMBRA_MOD_PASSWORD_FILE: passwordFile,
    UMBRA_MOD_DELAY_MS: '20',
  });
  try {
    const admin = httpClient(srv.base, 'lobby');
    const alice = httpClient(srv.base, 'lobby');
    const bob = httpClient(srv.base, 'lobby');
    for (const c of [admin, alice, bob]) await c.page('/r/lobby');
    assert.equal((await admin.loginMod(MOD_PASSWORD)).status, 200);

    const alicePoll = await alice.poll({ since: 0, v: -1 });
    const bobPoll = await bob.poll({ since: 0, v: -1 });
    const aliceSid = alicePoll.data.sid;
    const bobSid = bobPoll.data.sid;

    // Notice + lock
    assert.equal((await admin.mod({ action: 'notice', text: 'be kind' })).status, 200);
    assert.equal((await admin.mod({ action: 'lock', locked: true })).status, 200);
    let p = await bob.poll({ since: 0, v: bobPoll.data.v });
    assert.equal(p.data.notice, 'be kind');
    assert.equal(p.data.locked, true);
    assert.equal((await bob.sendJson({ m: { p: 'while locked' } })).status, 403);
    assert.equal((await admin.sendJson({ m: { p: 'admin while locked' } })).status, 200);
    await admin.mod({ action: 'lock', locked: false });

    // Mute / unmute
    await admin.mod({ action: 'mute', sid: aliceSid });
    assert.equal((await alice.sendJson({ m: { p: 'muted text' } })).status, 403);
    await admin.mod({ action: 'unmute', sid: aliceSid });
    assert.equal((await alice.sendJson({ m: { p: 'unmuted text' } })).status, 200);

    // Delete by id (works on any message, ciphertext or not)
    const doomed = await bob.sendJson({ m: { p: 'delete me' } });
    await admin.mod({ action: 'delete', id: doomed.data.id });
    p = await bob.poll({ since: doomed.data.id - 1, v: -1 });
    assert.ok(p.data.removed.includes(doomed.data.id) || p.data.messages.some((m) => m.id === doomed.data.id && m.kind === 'removed'));

    // Kick removes the session; the same cookie comes back as a new identity.
    await admin.mod({ action: 'kick', sid: aliceSid });
    const aliceBack = await alice.poll({ since: 0, v: -1 });
    // Kick clears the member's session (presence + nickname). The browser
    // keeps its cookie, so it returns as a fresh identity, not a ban.
    assert.notEqual(aliceBack.data.you.handle, alicePoll.data.you.handle);

    // Ban is per session token: that token gets 403 on every request after.
    const freshBob = await bob.poll({ since: 0, v: -1 });
    await admin.mod({ action: 'ban', sid: bobSid });
    assert.equal((await bob.poll({ since: 0, v: -1 })).status, 403);
    assert.equal((await bob.sendJson({ m: { p: 'banned text' } })).status, 403);
    // A different token (alice's new one) is unaffected.
    assert.notEqual((await alice.poll({ since: 0, v: -1 })).status, 403);
    assert.ok(freshBob.data.sid);

    // Clear
    const before = await admin.poll({ since: 0, v: -1 });
    await admin.mod({ action: 'clear' });
    const after = await admin.poll({ since: 0, v: before.data.v });
    assert.ok(after.data.cleared > 0);

    // The lobby cannot be closed; a private room can.
    assert.equal((await admin.mod({ action: 'close' })).data.ok, false);
    assert.equal((await fetch(`${srv.base}/r/lobby`)).status, 200);

    const privateSlug = randomSlug();
    await createRoom(srv.base, privateSlug);
    const privAdmin = httpClient(srv.base, privateSlug);
    await privAdmin.page();
    assert.equal((await privAdmin.loginMod(MOD_PASSWORD)).status, 200);
    const closed = await privAdmin.mod({ action: 'close' });
    assert.equal(closed.data.ok, true);
    assert.equal((await fetch(`${srv.base}/r/${privateSlug}`)).status, 404);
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
    // A second rename inside the 5-minute cooldown is rejected with the
    // same generic error shape as every other name rejection.
    assert.equal((await a.nick('bob')).data.error, 'taken');
    // alice never became bob, so bob is still free for b to claim.
    assert.equal((await b.nick('bob')).data.ok, true);

    const c = httpClient(srv.base, 'lobby');
    await c.page('/r/lobby');
    assert.equal((await c.nick('moderator')).data.error, 'taken');
    assert.equal((await c.nick('x')).data.error, 'taken');
    assert.equal((await c.nick('has space')).data.error, 'taken');
    assert.equal((await c.nick('')).data.ok, false, 'empty nick never auto-assigns a name');
    assert.equal((await c.nick('')).data.error, 'taken');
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
          if (m.kind === 'removed' || m.kind === 'system') continue;
          if (!ids.has(m.id)) {
            ids.add(m.id);
            gotNew = true;
          }
          cursor = Math.max(cursor, Number(m.id));
        }
        if (!gotNew) idle += 1;
      }
      assert.equal(ids.size, expectedTotal, `client must see all ${expectedTotal} user messages`);
      // User-message ids are unique and gap-free among themselves (system
      // join lines share the same monotonic sequence and shift the ids).
      const sorted = [...ids].sort((x, y) => x - y);
      assert.ok(sorted.every((id, i) => i === 0 || id > sorted[i - 1]), 'no duplicate message ids');
    }
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Two-hour disappearance (fake clock): nickname intact, then gone
// ---------------------------------------------------------------------------
test('five presence states derive from timestamps (joined/active/idle/away/left)', async () => {
  const srv = await startServer({ UMBRA_TEST_CLOCK: '1', UMBRA_SWEEP_MS: '100' });
  try {
    const a = httpClient(srv.base, 'lobby');
    const obs = httpClient(srv.base, 'lobby');
    const aPage = await a.page('/r/lobby');
    await obs.page('/r/lobby');
    const joinedHandle = aPage.html.match(/name="handle" value="([^"]+)"/)[1];
    assert.equal((await a.nick('state-user')).data.ok, true);
    const memberOf = (poll, handle) => poll.data.presence.members.find((m) => m.handle === handle);

    // JUST JOINED (first 30s), with a system join line.
    let poll = await a.poll({ since: 0, v: -1, qs: '&vis=1&act=1' });
    assert.equal(memberOf(poll, 'state-user').state, 'joined');
    assert.ok(
      poll.data.messages.some((m) => m.kind === 'system' && m.text === `${joinedHandle} joined`),
      'join notice carries the assigned nickname',
    );

    // ACTIVE once the joined window passes and interaction is fresh.
    await srv.advanceClock(31 * 1000);
    poll = await a.poll({ since: 0, v: -1, qs: '&vis=1&act=1' });
    assert.equal(memberOf(poll, 'state-user').state, 'active');

    // IDLE: still polling (visible) but no interaction for 2+ minutes.
    await srv.advanceClock(121 * 1000);
    await a.poll({ since: 0, v: -1, qs: '&vis=1' });
    poll = await obs.poll({ since: 0, v: -1 });
    assert.equal(memberOf(poll, 'state-user').state, 'idle');
    assert.equal(poll.data.presence.n, 2, 'idle counts as here');
    const html = (await obs.page('/r/lobby')).html;
    assert.ok(html.includes('>idle<'), 'idle members carry a text label');
    assert.ok(html.includes('is-idle'));

    // AWAY via hidden tab report.
    await a.poll({ since: 0, v: -1, qs: '&vis=0' });
    poll = await obs.poll({ since: 0, v: -1 });
    assert.equal(memberOf(poll, 'state-user').state, 'away');
    assert.equal(poll.data.presence.away, 1);

    // AWAY via silence: a second client that simply stops polling.
    const b = httpClient(srv.base, 'lobby');
    await b.page('/r/lobby');
    assert.equal((await b.nick('quick-user')).data.ok, true);
    await srv.advanceClock(61 * 1000);
    poll = await obs.poll({ since: 0, v: -1 });
    assert.equal(memberOf(poll, 'quick-user').state, 'away');

    // Explicit leave hides immediately; resuming inside grace cancels it and
    // announces nothing (no leave, then no second join).
    assert.equal((await b.leave()).status, 200);
    poll = await obs.poll({ since: 0, v: -1 });
    assert.equal(memberOf(poll, 'quick-user'), undefined);
    const resumed = await b.poll({ since: 0, v: -1, qs: '&vis=1' });
    assert.equal(resumed.data.you.handle, 'quick-user');
    poll = await obs.poll({ since: 0, v: -1 });
    assert.ok(memberOf(poll, 'quick-user'), 'quick resume is present again');
    assert.ok(
      !poll.data.messages.some((m) => m.text === 'quick-user left'),
      'no leave notice for a quick resume',
    );

    // LEFT for good: leave, let grace expire (sweeper deletes + announces).
    await b.leave();
    await srv.advanceClock(21 * 1000);
    await waitFor(async () => {
      const p = await obs.poll({ since: 0, v: -1 });
      return p.data.messages.some((m) => m.kind === 'system' && m.text === 'quick-user left');
    }, 8000, 'leave notice after grace expiry');
  } finally {
    await srv.stop();
  }
});

test('interaction flag is throttled and forged state params are ignored', async () => {
  const srv = await startServer({ UMBRA_TEST_CLOCK: '1', UMBRA_SWEEP_MS: '100' });
  try {
    const a = httpClient(srv.base, 'lobby');
    const obs = httpClient(srv.base, 'lobby');
    await a.page('/r/lobby');
    await obs.page('/r/lobby');
    assert.equal((await a.nick('forge-user')).data.ok, true);
    const stateOf = async () => {
      const p = await obs.poll({ since: 0, v: -1 });
      return p.data.presence.members.find((m) => m.handle === 'forge-user')?.state;
    };

    await srv.advanceClock(31 * 1000);
    await a.poll({ since: 0, v: -1, qs: '&vis=1&act=1' }); // accepted interaction
    assert.equal(await stateOf(), 'active');

    // Spam 10s later (inside the 15s throttle) plus a forged state param:
    // neither may extend the interaction window or set the state directly.
    await srv.advanceClock(10 * 1000);
    await a.poll({ since: 0, v: -1, qs: '&vis=1&act=1&state=away' });
    assert.equal(await stateOf(), 'active');

    // 121s after the *accepted* interaction a is idle, proving the spam at
    // +10s was ignored (had it counted, a would still be active).
    await srv.advanceClock(111 * 1000);
    await a.poll({ since: 0, v: -1, qs: '&vis=1&state=active' });
    assert.equal(await stateOf(), 'idle');
  } finally {
    await srv.stop();
  }
});

test('no-JS clients fall back to polling-based active/away', async () => {
  const srv = await startServer({ UMBRA_TEST_CLOCK: '1', UMBRA_SWEEP_MS: '100' });
  try {
    const nojs = httpClient(srv.base, 'lobby');
    const obs = httpClient(srv.base, 'lobby');
    const page = await nojs.page('/r/lobby');
    await obs.page('/r/lobby');
    const handle = page.html.match(/name="handle" value="([^"]+)"/)[1];
    const stateOf = async () => {
      const p = await obs.poll({ since: 0, v: -1 });
      return p.data.presence.members.find((m) => m.handle === handle)?.state;
    };

    // Polling (page refresh) with no activity signal: active, never idle.
    await nojs.poll({ since: 0, v: -1 });
    assert.ok(['joined', 'active'].includes(await stateOf()));
    await srv.advanceClock(61 * 1000);
    assert.equal(await stateOf(), 'away', 'no poll for 60s => away');
    await nojs.poll({ since: 0, v: -1 });
    assert.equal(await stateOf(), 'active', 'polling again => active (no idle without a signal)');

    // Silence past the gone threshold removes the session entirely.
    await srv.advanceClock(10 * 60 * 1000 + 1000);
    await waitFor(async () => (await stateOf()) === undefined, 8000, 'silent session removed after 10 minutes');
  } finally {
    await srv.stop();
  }
});

test('system notices are rate-limited to one per person per 30s', async () => {
  const srv = await startServer({ UMBRA_TEST_CLOCK: '1', UMBRA_SWEEP_MS: '100' });
  try {
    const obs = httpClient(srv.base, 'lobby');
    await obs.page('/r/lobby');
    const a = httpClient(srv.base, 'lobby');
    await a.page('/r/lobby');
    assert.equal((await a.nick('flap-user')).data.ok, true);
    await obs.poll({ since: 0, v: -1 }); // let the join notice land

    // Leave for good (grace expiry announces it), then rejoin immediately:
    // the second join notice inside 30s must be suppressed.
    await a.leave();
    await srv.advanceClock(21 * 1000);
    await waitFor(async () => {
      const p = await obs.poll({ since: 0, v: -1 });
      return p.data.messages.some((m) => m.text === 'flap-user left');
    }, 8000, 'leave notice');

    // The released session reclaims its old name explicitly (no auto-join),
    // and the rejoin notice is still suppressed inside the 30s window.
    assert.equal((await a.nick('flap-user')).data.ok, true, 'released name can be reclaimed');
    const rejoined = await a.poll({ since: 0, v: -1, qs: '&vis=1' });
    assert.equal(rejoined.data.you.handle, 'flap-user');
    const poll = await obs.poll({ since: 0, v: -1 });
    const joins = poll.data.messages.filter((m) => m.text === 'flap-user joined');
    assert.equal(joins.length, 0, 'rejoin within 30s of the leave notice is not announced');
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

    // JS client (joined with an explicit name) sees the same message
    // through the poll API...
    await js.page('/r/lobby');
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

// ---------------------------------------------------------------------------
// Abandonment: hidden + no interaction for 15min counts as LEFT, promptly
// ---------------------------------------------------------------------------
test('hidden tab that keeps polling is marked left after ABANDON_MS', async () => {
  const srv = await startServer({ UMBRA_TEST_CLOCK: '1', UMBRA_SWEEP_MS: '100' });
  try {
    const a = httpClient(srv.base, 'lobby');
    const obs = httpClient(srv.base, 'lobby');
    await a.page('/r/lobby');
    await obs.page('/r/lobby');
    assert.equal((await a.nick('abandoned-user')).data.ok, true);
    const aPoll = (qs) => a.poll({ since: 0, v: -1, qs });
    const stateOf = async () => {
      const p = await obs.poll({ since: 0, v: -1 });
      return p.data.presence.members.find((m) => m.handle === 'abandoned-user')?.state;
    };

    await aPoll('&vis=0&act=1&nick=abandoned-user');
    assert.equal(await stateOf(), 'away');

    // 9 more minutes of hidden polling: still away, not yet left.
    await srv.advanceClock(9 * 60 * 1000);
    await aPoll('&vis=0&nick=abandoned-user');
    assert.equal(await stateOf(), 'away');

    // Past 15 minutes without interaction: left, despite polls arriving.
    await srv.advanceClock(6 * 60 * 1000 + 1000);
    await aPoll('&vis=0&nick=abandoned-user');
    assert.equal(await stateOf(), undefined, 'abandoned session is no longer listed');

    // Exactly one leave announcement, however long we wait afterwards.
    await waitFor(async () => {
      const p = await obs.poll({ since: 0, v: -1 });
      return p.data.messages.filter((m) => m.text === 'abandoned-user left').length === 1;
    }, 8000, 'single leave notice');
    await srv.advanceClock(5 * 60 * 1000);
    const later = await obs.poll({ since: 0, v: -1 });
    assert.equal(later.data.messages.filter((m) => m.text === 'abandoned-user left').length, 1, 'no notice storm');

    // Returning later goes through name claiming again (the released
    // session was swept), then rejoins cleanly as just-joined.
    assert.equal((await a.nick('abandoned-user')).data.ok, true, 'abandoned name is reclaimable');
    const back = await aPoll('&vis=1');
    assert.equal(back.data.you.handle, 'abandoned-user');
    assert.equal(
      back.data.presence.members.find((m) => m.handle === 'abandoned-user')?.state,
      'joined',
    );
  } finally {
    await srv.stop();
  }
});

test('visible but untouched tab goes idle but is never removed', async () => {
  const srv = await startServer({ UMBRA_TEST_CLOCK: '1', UMBRA_SWEEP_MS: '100' });
  try {
    const a = httpClient(srv.base, 'lobby');
    const obs = httpClient(srv.base, 'lobby');
    await a.page('/r/lobby');
    await obs.page('/r/lobby');
    assert.equal((await a.nick('quiet-user')).data.ok, true);
    const stateOf = async () => {
      const p = await obs.poll({ since: 0, v: -1 });
      return p.data.presence.members.find((m) => m.handle === 'quiet-user')?.state;
    };

    await srv.advanceClock(31 * 1000);
    await a.poll({ since: 0, v: -1, qs: '&vis=1&act=1' });
    assert.equal(await stateOf(), 'active');

    // 20 minutes of visible polling with zero interaction: idle throughout,
    // still listed, never abandoned (polling alone does not expire it, and
    // visibility protects it from the abandon rule).
    for (let i = 0; i < 20; i += 1) {
      await srv.advanceClock(60 * 1000);
      await a.poll({ since: 0, v: -1, qs: '&vis=1' });
    }
    assert.equal(await stateOf(), 'idle');
    const health = await srv.health();
    assert.ok(health.sessions >= 2, 'visible idle session is retained');
  } finally {
    await srv.stop();
  }
});

test('moderator diagnostics expose state, ages, visibility and reason', async () => {
  const passwordFile = writeModPasswordFile(MOD_PASSWORD);
  const srv = await startServer({
    UMBRA_MOD_PASSWORD_FILE: passwordFile,
    UMBRA_MOD_DELAY_MS: '20',
    UMBRA_TEST_CLOCK: '1',
    UMBRA_SWEEP_MS: '100',
  });
  try {
    const mod = httpClient(srv.base, 'lobby');
    const member = httpClient(srv.base, 'lobby');
    await mod.page('/r/lobby');
    await member.page('/r/lobby');
    assert.equal((await member.nick('diag-user')).data.ok, true);
    await member.poll({ since: 0, v: -1, qs: '&vis=0&act=1' });
    assert.equal((await mod.loginMod(MOD_PASSWORD)).status, 200);

    const poll = await mod.poll({ since: 0, v: -1 });
    const diag = poll.data.modMembers.find((m) => m.handle === 'diag-user');
    assert.ok(diag, 'moderator member list includes diagnostics');
    assert.equal(diag.state, 'away');
    assert.equal(diag.visible, false);
    assert.equal(typeof diag.sinceInteractionSec, 'number');
    assert.ok(diag.sinceInteractionSec >= 0);
    assert.ok(diag.sincePollSec < 60, 'poll age is fresh');
    assert.match(diag.reason, /hidden/i);

    // Non-moderators get no diagnostics at all.
    const plain = await member.poll({ since: 0, v: -1 });
    assert.equal(plain.data.modMembers, undefined);
    assert.equal(plain.data.presence.members.find((m) => m.handle === 'diag-user').reason, undefined);

    // The no-JS moderator page renders the same diagnostics.
    const page = await mod.page('/mod?room=lobby');
    assert.ok(page.html.includes('Diagnostics'));
    assert.ok(page.html.includes('tab hidden'));
    assert.ok(page.html.includes('diag-user'));
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// ADMIN role: dual-hash login, role semantics, badges, reserved names
// ---------------------------------------------------------------------------
test('admin vs mod passwords: equal timing, role powers, badges, reserved names', async () => {
  const ADMIN_PASSWORD = 'owner-admin-password-123';
  const dir = mkdtempSync(path.join(os.tmpdir(), 'umbra-roles-'));
  const modFile = path.join(dir, 'mod-password-hash');
  const adminFile = path.join(dir, 'admin-password-hash');
  writeModPasswordFile(MOD_PASSWORD, modFile);
  writeModPasswordFile(ADMIN_PASSWORD, adminFile);
  // No UMBRA_MOD_DELAY_MS override: the real ~1s constant delay applies.
  const srv = await startServer({
    UMBRA_MOD_PASSWORD_FILE: modFile,
    UMBRA_ADMIN_PASSWORD_FILE: adminFile,
  });
  try {
    const admin = httpClient(srv.base, 'lobby');
    const mod = httpClient(srv.base, 'lobby');
    const mod2 = httpClient(srv.base, 'lobby');
    const user = httpClient(srv.base, 'lobby');
    for (const c of [admin, mod, mod2, user]) await c.page('/r/lobby');

    // Timing: wrong / admin-match / mod-match all take ~the same ~1s.
    const timed = async (client, password) => {
      const t0 = Date.now();
      const res = await client.loginMod(password);
      return { res, ms: Date.now() - t0 };
    };
    const wrong = await timed(user, 'not-the-password-1');
    const adminLogin = await timed(admin, ADMIN_PASSWORD);
    const modLogin = await timed(mod, MOD_PASSWORD);
    assert.equal(wrong.res.status, 401);
    assert.equal(wrong.res.data.error, 'wrong password');
    assert.equal(adminLogin.res.data.role, 'admin');
    assert.equal(modLogin.res.data.role, 'mod');
    const times = [wrong.ms, adminLogin.ms, modLogin.ms];
    assert.ok(times.every((ms) => ms >= 850), `every attempt is delayed ~1s: ${times}`);
    assert.ok(Math.max(...times) - Math.min(...times) < 600, `timings do not reveal the match: ${times}`);

    const adminPoll = await admin.poll({ since: 0, v: -1 });
    const modPoll = await mod.poll({ since: 0, v: -1 });
    assert.equal(adminPoll.data.you.role, 'admin');
    assert.equal(adminPoll.data.you.mod, true, 'admin is a superset of mod');
    assert.equal(modPoll.data.you.role, 'mod');
    const adminSid = adminPoll.data.sid;
    const modSid = modPoll.data.sid;

    // Reserved names (incl. look-alikes) cannot be chosen.
    for (const nick of ['admin', 'Administrator', 'ADMIN', 'owner', 'root', 'system', 'adm1n', 'r00t', '0wner']) {
      const res = await user.nick(nick);
      assert.equal(res.data.error, 'taken', `nick ${nick} must be rejected with the generic error`);
    }

    // Forged role fields in a send are ignored.
    await user.sendJson({ m: { p: 'forged admin' }, role: 'admin', mod: true });
    await admin.sendJson({ m: { p: 'from admin' } });
    await mod.sendJson({ m: { p: 'from mod' } });
    const seen = await user.poll({ since: 0, v: -1 });
    const forgedMsg = seen.data.messages.find((m) => m.text === 'forged admin');
    assert.equal(forgedMsg.role, null);
    assert.equal(forgedMsg.mod, false);
    const adminMsg = seen.data.messages.find((m) => m.text === 'from admin');
    assert.equal(adminMsg.role, 'admin');
    const modMsg = seen.data.messages.find((m) => m.text === 'from mod');
    assert.equal(modMsg.role, 'mod');

    // Server-rendered badges: admin message carries ONLY the ADMIN badge.
    const html = (await user.page('/r/lobby')).html;
    const articleOf = (id) => {
      const start = html.indexOf(`data-id="${id}"`);
      return html.slice(Math.max(0, start - 60), html.indexOf('</article>', start));
    };
    assert.ok(articleOf(adminMsg.id).includes('badge badge-admin'), 'admin badge on admin message');
    assert.ok(!articleOf(adminMsg.id).includes('badge-mod'), 'no MODERATOR badge alongside ADMIN');
    assert.ok(articleOf(modMsg.id).includes('badge-mod'), 'moderator badge stays for mods');

    // A second moderator session.
    assert.equal((await mod2.loginMod(MOD_PASSWORD)).data.role, 'mod');
    const mod2Sid = (await mod2.poll({ since: 0, v: -1 })).data.sid;

    // A mod cannot kick/mute/ban/revoke an admin or another moderator.
    for (const action of ['kick', 'mute', 'ban', 'revoke']) {
      assert.equal((await mod.mod({ action, sid: adminSid })).status, 403, `mod ${action} admin`);
      assert.equal((await mod.mod({ action, sid: mod2Sid })).status, 403, `mod ${action} mod`);
    }
    assert.equal((await admin.poll({ since: 0, v: -1 })).data.you.role, 'admin');
    assert.equal((await mod2.poll({ since: 0, v: -1 })).data.you.role, 'mod');

    // Admin can mute/unmute a moderator.
    assert.equal((await admin.mod({ action: 'mute', sid: mod2Sid })).status, 200);
    assert.equal((await mod2.sendJson({ m: { p: 'muted by admin' } })).status, 403);
    assert.equal((await admin.mod({ action: 'unmute', sid: mod2Sid })).status, 200);
    assert.equal((await mod2.sendJson({ m: { p: 'unmuted by admin' } })).status, 200);

    // Admin can revoke a moderator ("remove mod"), then they can log in again.
    assert.equal((await admin.mod({ action: 'revoke', sid: mod2Sid })).status, 200);
    assert.equal((await mod2.poll({ since: 0, v: -1 })).data.you.role, null);
    assert.equal((await mod2.loginMod(MOD_PASSWORD)).data.role, 'mod');

    // Admin can kick a moderator: session and grant both go.
    const mod2Handle = (await mod2.poll({ since: 0, v: -1 })).data.you.handle;
    assert.equal((await admin.mod({ action: 'kick', sid: mod2Sid })).status, 200);
    const kicked = await mod2.poll({ since: 0, v: -1 });
    assert.equal(kicked.data.you.role, null);
    assert.notEqual(kicked.data.you.handle, mod2Handle);

    // Admin can ban a moderator outright.
    const mod3 = httpClient(srv.base, 'lobby');
    await mod3.page('/r/lobby');
    assert.equal((await mod3.loginMod(MOD_PASSWORD)).data.role, 'mod');
    const mod3Sid = (await mod3.poll({ since: 0, v: -1 })).data.sid;
    assert.equal((await admin.mod({ action: 'ban', sid: mod3Sid })).status, 200);
    assert.equal((await mod3.poll({ since: 0, v: -1 })).status, 403);

    // No-JS /mod page as admin: ADMIN badge, diagnostics, Remove mod forms.
    const modPageHtml = (await admin.page('/mod?room=lobby')).html;
    assert.ok(modPageHtml.includes('badge badge-admin'));
    assert.ok(modPageHtml.includes('Diagnostics'));
    assert.ok(modPageHtml.includes('Remove mod'), 'admin sees remove-mod controls');
    const revoked = await admin.postFormTo('/r/lobby/mod', { action: 'revoke', sid: modSid });
    assert.equal(revoked.status, 303);
    assert.equal((await mod.poll({ since: 0, v: -1 })).data.you.role, null, 'form revoke works');

    // Admin rights apply in private rooms too; content stays ciphertext.
    const slug = randomSlug();
    await createRoom(srv.base, slug);
    const priv = httpClient(srv.base, slug);
    priv.jar.set('umbra_sid', admin.jar.get('umbra_sid'));
    await priv.page();
    const privPoll = await priv.poll({ since: 0, v: -1 });
    assert.equal(privPoll.data.you.role, 'admin');
    const enc = await priv.sendJson({
      m: { k: 'aes-gcm', iv: randomBytes(12).toString('base64url'), ct: randomBytes(24).toString('base64url') },
    });
    assert.equal(enc.status, 200);
    const encPoll = await priv.poll({ since: enc.data.id - 1, v: -1 });
    assert.equal(encPoll.data.messages[0].role, 'admin');
    assert.equal(encPoll.data.messages[0].kind, 'enc', 'admin still sees only ciphertext in private rooms');

    // Passwords never leak into responses or server logs.
    assert.ok(!srv.getLogs().includes(ADMIN_PASSWORD));
    assert.ok(!srv.getLogs().includes(MOD_PASSWORD));
  } finally {
    await srv.stop();
  }
});

test('changing one password revokes only that role\'s sessions', async () => {
  const ADMIN_PASSWORD = 'owner-admin-password-123';
  const dir = mkdtempSync(path.join(os.tmpdir(), 'umbra-rotate-'));
  const modFile = path.join(dir, 'mod-password-hash');
  const adminFile = path.join(dir, 'admin-password-hash');
  writeModPasswordFile(MOD_PASSWORD, modFile);
  writeModPasswordFile(ADMIN_PASSWORD, adminFile);
  const srv = await startServer({
    UMBRA_MOD_PASSWORD_FILE: modFile,
    UMBRA_ADMIN_PASSWORD_FILE: adminFile,
    UMBRA_MOD_DELAY_MS: '20',
  });
  try {
    const admin = httpClient(srv.base, 'lobby');
    const mod = httpClient(srv.base, 'lobby');
    await admin.page('/r/lobby');
    await mod.page('/r/lobby');
    assert.equal((await admin.loginMod(ADMIN_PASSWORD)).data.role, 'admin');
    assert.equal((await mod.loginMod(MOD_PASSWORD)).data.role, 'mod');

    // Rotate MOD: mod sessions die, admin sessions survive.
    writeModPasswordFile('rotated-mod-password-1', modFile);
    assert.equal((await mod.poll({ since: 0, v: -1 })).data.you.role, null);
    assert.equal((await admin.poll({ since: 0, v: -1 })).data.you.role, 'admin');
    assert.equal((await mod.loginMod('rotated-mod-password-1')).data.role, 'mod');

    // Rotate ADMIN: admin sessions die, mod sessions survive.
    writeModPasswordFile('rotated-admin-password-1', adminFile);
    assert.equal((await admin.poll({ since: 0, v: -1 })).data.you.role, null);
    assert.equal((await mod.poll({ since: 0, v: -1 })).data.you.role, 'mod');
    assert.equal((await admin.loginMod('rotated-admin-password-1')).data.role, 'admin');
  } finally {
    await srv.stop();
  }
});

test('clear-lockout script resets a triggered lockout locally', async () => {
  const passwordFile = writeModPasswordFile(MOD_PASSWORD);
  const clearFile = path.join(path.dirname(passwordFile), 'mod-lockout-clear');
  const srv = await startServer({
    UMBRA_MOD_PASSWORD_FILE: passwordFile,
    UMBRA_MOD_CLEAR_FILE: clearFile,
    UMBRA_MOD_DELAY_MS: '20',
    UMBRA_MOD_LOCK_BASE_MS: '60000',
  });
  try {
    const c = httpClient(srv.base, 'lobby');
    await c.page('/r/lobby');
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await c.loginMod(`wrong-${i}`)).status, 401);
    }
    assert.equal((await c.loginMod(MOD_PASSWORD)).status, 429, 'locked out before clearing');

    const run = spawnSync('bash', ['scripts/clear-lockout.sh'], {
      cwd: root,
      env: { ...process.env, UMBRA_MOD_CLEAR_FILE: clearFile },
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Mod lockout cleared\./);

    assert.equal((await c.loginMod(MOD_PASSWORD)).status, 200, 'lockout cleared locally');
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Dead drop: one-read notes
// ---------------------------------------------------------------------------
async function createDrop(base, { ct = 'aGVsbG8td29ybGQ', iv = 'AAAAAAAAAAAAAAAA', ttlSec = 86400 } = {}) {
  const res = await fetch(`${base}/drop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ct, iv, ttlSec }),
  });
  return { status: res.status, headers: res.headers, data: await res.json().catch(() => ({})) };
}

async function revealDrop(base, id) {
  const res = await fetch(`${base}/d/${id}/reveal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  return { status: res.status, headers: res.headers, data: await res.json().catch(() => ({})) };
}

function assertNoCookie(headers, label) {
  const cookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  assert.deepEqual(cookies, [], `${label} must not set cookies`);
}

const GENERIC_DROP_ERROR = 'This note was already read or has expired';

test('dead drop: GET never consumes, reveal burns exactly once, receipt tracks state', async () => {
  const srv = await startServer({ UMBRA_DROP_DELAY_MS: '20' });
  try {
    const createPage = await fetch(`${srv.base}/drop`);
    assert.equal(createPage.status, 200);
    assertNoCookie(createPage.headers, 'create page');
    const createHtml = await createPage.text();
    assert.match(createHtml, /<meta name="robots" content="noindex">/);
    assert.ok(createHtml.includes('id="drop-text"') && createHtml.includes('maxlength="5000"'));
    assert.ok(createHtml.includes('value="3600"') && createHtml.includes('value="86400"') && createHtml.includes('value="604800"'));
    assert.ok(createHtml.includes('Restarting Umbra wipes'));
    assert.ok(!createHtml.includes('NOT end-to-end encrypted'), 'no-JS warning absent when the flag is off');

    const created = await createDrop(srv.base);
    assert.equal(created.status, 201);
    assertNoCookie(created.headers, 'create');
    const { id, receipt } = created.data;
    assert.match(id, /^[A-Za-z0-9_-]{22}$/);
    assert.match(receipt, /^[A-Za-z0-9_-]{22}$/);
    assert.notEqual(id, receipt);

    // GET (link previews/prefetch) never consumes or reveals.
    for (let i = 0; i < 2; i += 1) {
      const res = await fetch(`${srv.base}/d/${id}`);
      assert.equal(res.status, 200);
      assertNoCookie(res.headers, 'reveal page');
      const html = await res.text();
      assert.ok(html.includes('Someone left you a note. It will be destroyed after you read it.'));
      assert.ok(html.includes('Reveal and destroy'));
      assert.ok(!html.includes('aGVsbG8td29ybGQ'), 'GET page never contains the ciphertext');
    }

    // Receipt: unread, and never exposes ciphertext.
    const unread = await fetch(`${srv.base}/d/${id}/status/${receipt}`);
    assert.equal(unread.status, 200);
    assertNoCookie(unread.headers, 'status');
    const unreadHtml = await unread.text();
    assert.ok(unreadHtml.includes('>unread<'));
    assert.ok(!unreadHtml.includes('aGVsbG8td29ybGQ'));

    // First reveal wins; second and unknown ids fail identically.
    const first = await revealDrop(srv.base, id);
    assert.equal(first.status, 200);
    assert.equal(first.data.ct, 'aGVsbG8td29ybGQ');
    assertNoCookie(first.headers, 'reveal');
    const second = await revealDrop(srv.base, id);
    assert.equal(second.status, 404);
    assert.equal(second.data.error, GENERIC_DROP_ERROR);
    const unknown = await revealDrop(srv.base, 'unknownunknownunknown1');
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.data, second.data, 'burned and never-existed are indistinguishable');

    // Receipt now shows read + time; a wrong receipt learns nothing.
    const read = await fetch(`${srv.base}/d/${id}/status/${receipt}`);
    const readHtml = await read.text();
    assert.match(readHtml, /read at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    assert.ok(!readHtml.includes('aGVsbG8td29ybGQ'));
    const wrong = await fetch(`${srv.base}/d/${id}/status/${'x'.repeat(22)}`);
    assert.equal(wrong.status, 404);
    assert.ok((await wrong.text()).includes(GENERIC_DROP_ERROR));

    // Aggregate diagnostics only (no ids/content anywhere).
    const health = await srv.health();
    assert.equal(health.drops.stored, 0);
    assert.equal(health.drops.burnedLastHour, 1);
    assert.ok(health.drops.createdLastHour >= 1);
  } finally {
    await srv.stop();
  }
});

test('dead drop: 20 parallel reveals produce exactly one success', async () => {
  const srv = await startServer({ UMBRA_DROP_DELAY_MS: '30' });
  try {
    const created = await createDrop(srv.base);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => revealDrop(srv.base, created.data.id)),
    );
    const successes = results.filter((r) => r.status === 200);
    assert.equal(successes.length, 1, 'exactly one reveal wins the race');
    assert.ok(results.filter((r) => r.status === 404).every((r) => r.data.error === GENERIC_DROP_ERROR));
  } finally {
    await srv.stop();
  }
});

test('dead drop: expiry on the fake clock; receipt shows expired', async () => {
  const srv = await startServer({ UMBRA_TEST_CLOCK: '1', UMBRA_SWEEP_MS: '100', UMBRA_DROP_DELAY_MS: '10' });
  try {
    const created = await createDrop(srv.base, { ttlSec: 3600 });
    const { id, receipt } = created.data;
    assert.equal((await fetch(`${srv.base}/d/${id}/status/${receipt}`)).status, 200);

    await srv.advanceClock(3601 * 1000);
    const reveal = await revealDrop(srv.base, id);
    assert.equal(reveal.status, 404);
    assert.equal(reveal.data.error, GENERIC_DROP_ERROR);

    const status = await fetch(`${srv.base}/d/${id}/status/${receipt}`);
    assert.ok((await status.text()).includes('>expired<'));
    const page = await (await fetch(`${srv.base}/d/${id}`)).text();
    assert.ok(page.includes(GENERIC_DROP_ERROR));
    assert.ok(!page.includes('Reveal and destroy'));
  } finally {
    await srv.stop();
  }
});

test('dead drop: stored cap, create rate limit, reveal-fail limit, size cap', async () => {
  // Stored cap
  const capped = await startServer({ UMBRA_DROP_MAX: '2', UMBRA_DROP_DELAY_MS: '0' });
  try {
    assert.equal((await createDrop(capped.base)).status, 201);
    assert.equal((await createDrop(capped.base)).status, 201);
    const third = await createDrop(capped.base);
    assert.equal(third.status, 503);
    assert.equal(third.data.error, 'busy, try later');
  } finally {
    await capped.stop();
  }

  // Global creation rate limit
  const limited = await startServer({ UMBRA_DROP_CREATES_PER_MIN: '2', UMBRA_DROP_DELAY_MS: '0' });
  try {
    assert.equal((await createDrop(limited.base)).status, 201);
    assert.equal((await createDrop(limited.base)).status, 201);
    const third = await createDrop(limited.base);
    assert.equal(third.status, 429);
    assert.equal(third.data.error, 'busy, try later');
  } finally {
    await limited.stop();
  }

  // Global failed-reveal limit + ciphertext size cap
  const failing = await startServer({ UMBRA_DROP_REVEAL_FAILS_PER_MIN: '3', UMBRA_DROP_DELAY_MS: '0' });
  try {
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await revealDrop(failing.base, 'missingmissingmissin1')).status, 404);
    }
    const fourth = await revealDrop(failing.base, 'missingmissingmissin1');
    assert.equal(fourth.status, 429);
    assert.equal(fourth.data.error, 'busy, try later');

    const huge = Buffer.alloc(8193, 65).toString('base64url');
    const tooBig = await createDrop(failing.base, { ct: huge });
    assert.equal(tooBig.status, 400);
  } finally {
    await failing.stop();
  }
});

test('dead drop no-JS path follows UMBRA_DROP_NOJS with the persistent warning', async () => {
  // Off (default): form posts are refused with an explanation, nothing stored.
  const off = await startServer({ UMBRA_DROP_DELAY_MS: '0' });
  try {
    const res = await fetch(`${off.base}/drop`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'secret note', ttlSec: '3600' }),
    });
    assert.equal(res.status, 403);
    assert.ok((await res.text()).includes('Enable JavaScript'));
    assert.equal((await off.health()).drops.stored, 0);
  } finally {
    await off.stop();
  }

  // On: form stores a server-readable note, warning on every page, form reveal burns it.
  const on = await startServer({ UMBRA_DROP_NOJS: '1', UMBRA_DROP_DELAY_MS: '0' });
  try {
    const created = await fetch(`${on.base}/drop`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ text: 'paper note', ttlSec: '3600' }),
    });
    assert.equal(created.status, 201);
    assertNoCookie(created.headers, 'no-JS create');
    const createdHtml = await created.text();
    assert.ok(createdHtml.includes('NOT end-to-end encrypted: the server can read this note until it is read'));
    const id = createdHtml.match(/\/d\/([A-Za-z0-9_-]{22})/)[1];
    const receipt = createdHtml.match(new RegExp(`/d/${id}/status/([A-Za-z0-9_-]{22})`))[1];

    const page = await (await fetch(`${on.base}/d/${id}`)).text();
    assert.ok(page.includes('NOT end-to-end encrypted'));

    const revealed = await fetch(`${on.base}/d/${id}/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({}),
    });
    assert.equal(revealed.status, 200);
    const revealedHtml = await revealed.text();
    assert.ok(revealedHtml.includes('paper note'));
    assert.ok(revealedHtml.includes('This note is now destroyed'));
    assert.ok(revealedHtml.includes('NOT end-to-end encrypted'));

    const again = await fetch(`${on.base}/d/${id}/reveal`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({}),
    });
    assert.equal(again.status, 404);
    assert.ok((await again.text()).includes(GENERIC_DROP_ERROR));
    assert.ok((await (await fetch(`${on.base}/d/${id}/status/${receipt}`)).text()).includes('read at'));
  } finally {
    await on.stop();
  }
});

test('dead drop: the key fragment never reaches the server (recording proxy)', async () => {
  const srv = await startServer({ UMBRA_DROP_DELAY_MS: '0' });
  const sockets = new Set();
  let proxy;
  try {
    const created = await createDrop(srv.base);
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

    const secret = `DROPSECRET${randomBytes(16).toString('base64url')}`;
    const res = await fetch(`http://127.0.0.1:${proxyPort}/d/${created.data.id}#k=${secret}`);
    const body = await res.text();
    assert.equal(res.status, 200);
    const bytes = Buffer.concat(seen).toString('utf8');
    assert.ok(bytes.includes(`/d/${created.data.id}`), 'request line reached the proxy');
    assert.ok(!bytes.includes(secret), 'key fragment reached the server');
    assert.ok(!bytes.includes('#k='), 'fragment reached the server');
    assert.ok(!body.includes(secret), 'server echoed the key fragment');

    // Static guards: no disk writes for drops, client decrypts locally.
    const serverSrc = await readFile(path.join(root, 'server', 'index.js'), 'utf8');
    assert.ok(!/writeFile|createWriteStream|appendFile/.test(serverSrc), 'drops are never written to disk');
    const dropJs = await readFile(path.join(root, 'public', 'drop.js'), 'utf8');
    assert.ok(dropJs.includes('location.hash'), 'key is read from the fragment client-side');
    assert.ok(!dropJs.includes('localStorage'), 'key/plaintext are not persisted');

    // The note is still unread after the proxied GET with a fragment.
    assert.equal((await revealDrop(srv.base, created.data.id)).status, 200);
  } finally {
    for (const socket of sockets) socket.destroy();
    if (proxy) await new Promise((r) => proxy.close(r));
    await srv.stop();
  }
});
