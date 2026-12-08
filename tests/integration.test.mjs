import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as netServer, connect as netConnect } from 'node:net';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_ONION = `${'a'.repeat(56)}.onion`;
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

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
    if (child.exitCode !== null) {
      throw new Error(`server exited early:\n${logs}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${healthPort}/health`);
      if (res.ok) break;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) {
      child.kill('SIGKILL');
      throw new Error(`server did not become healthy:\n${logs}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  async function stop() {
    if (child.exitCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((r) => child.once('exit', r)),
      new Promise((r) => setTimeout(r, 3000)),
    ]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }

  return { mainPort, healthPort, child, stop, base: `http://127.0.0.1:${mainPort}` };
}

async function createRoom(base, slug) {
  const res = await fetch(`${base}/api/rooms`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ slug }),
  });
  return res;
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

function wsWelcome(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error('timed out waiting for welcome'));
    }, 8000);
    ws.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'welcome') {
        clearTimeout(timer);
        resolve({ ws, welcome: msg });
      }
    });
  });
}

async function createRoomMod(base, slug) {
  const res = await createRoom(base, slug);
  const data = await res.json().catch(() => ({}));
  return { res, data, slug, modToken: data.modToken };
}

// A connected WS session that records every frame and can wait for specific
// ones. Used by the moderation tests.
function wsSession(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const frames = [];
    const waiters = new Set();
    let done = false;
    const session = {
      ws,
      frames,
      welcome: null,
      send(obj) {
        ws.send(JSON.stringify(obj));
      },
      close() {
        try { ws.close(); } catch { /* ignore */ }
      },
      waitFor(pred, label = 'event', timeout = 6000) {
        const found = frames.find(pred);
        if (found) return Promise.resolve(found);
        return new Promise((res, rej) => {
          const w = { pred, resolve: (m) => { clearTimeout(w.timer); res(m); } };
          w.timer = setTimeout(() => {
            waiters.delete(w);
            rej(new Error(`timeout waiting for ${label}`));
          }, timeout);
          waiters.add(w);
        });
      },
      async expectClosed(timeout = 6000) {
        if (ws.readyState === WebSocket.CLOSED) return;
        await new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error('timeout waiting for socket close')), timeout);
          ws.once('close', () => {
            clearTimeout(timer);
            res();
          });
        });
      },
    };
    ws.on('close', (code) => {
      session.closeCode = code;
    });
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        ws.terminate();
        reject(new Error('ws welcome timeout'));
      }
    }, 8000);
    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      frames.push(msg);
      for (const w of [...waiters]) {
        if (w.pred(msg)) {
          waiters.delete(w);
          w.resolve(msg);
        }
      }
      if (msg.type === 'welcome' && !done) {
        done = true;
        clearTimeout(timer);
        session.welcome = msg;
        resolve(session);
      }
    });
    ws.on('error', (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(err);
      }
    });
  });
}

// Connect with a (presumably banned) session id and collect whatever comes
// back before the socket closes — expect a 'banned' frame and no welcome.
async function collectUntilClose(url, timeout = 4000) {
  const frames = [];
  await new Promise((resolve) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.terminate();
      resolve();
    }, timeout);
    ws.on('message', (data) => {
      try { frames.push(JSON.parse(data.toString())); } catch { /* ignore */ }
    });
    ws.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
    ws.on('error', () => { /* close follows */ });
  });
  return frames;
}

function postPlain(base, slug, fields, headers = {}) {
  return fetch(`${base}/r/${slug}/post`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(fields),
    redirect: 'manual',
  });
}

// ---------------------------------------------------------------------------
// 1. /health must not be reachable through the Tor-forwarded listener
// ---------------------------------------------------------------------------
test('health is loopback-only and absent from the Tor-forwarded port', async () => {
  const srv = await startServer();
  try {
    const viaApp = await fetch(`${srv.base}/health`);
    assert.equal(viaApp.status, 404, 'public port must not serve /health');

    const viaHealth = await fetch(`http://127.0.0.1:${srv.healthPort}/health`);
    assert.equal(viaHealth.status, 200);
    const payload = await viaHealth.json();
    assert.equal(payload.ok, true);
    assert.equal(typeof payload.connections, 'number');

    const home = await fetch(`${srv.base}/`, { redirect: 'manual' });
    assert.equal(home.status, 303);
    assert.equal(home.headers.get('location'), '/r/lobby');
    const followed = await fetch(`${srv.base}/`);
    assert.equal(followed.status, 200);
    assert.ok(followed.url.endsWith('/r/lobby'), 'opening the onion address lands in the lobby');

    const torrc = await readFile(path.join(root, 'tor', 'torrc'), 'utf8');
    assert.match(torrc, /HiddenServicePort\s+80\s+app:3000/);
    assert.ok(!torrc.includes('3001'), 'tor must not forward the health port');
    assert.ok(!/health/.test(torrc), 'torrc must not mention health');
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// (a) TTL expiry in the lobby (+ PUBLIC header label, no per-message tag)
// ---------------------------------------------------------------------------
test('messages expire after TTL in the public lobby', async () => {
  const srv = await startServer({
    UMBRA_TTL_MS: '500',
    UMBRA_SWEEP_MS: '100',
    UMBRA_ROOM_IDLE_MS: '500',
  });
  try {
    const slug = 'lobby';

    const emptyPage = await (await fetch(`${srv.base}/r/${slug}`)).text();
    assert.match(emptyPage, /id="public-pill"[^>]*>PUBLIC . not end-to-end encrypted</);

    const post = await fetch(`${srv.base}/r/${slug}/post`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        handle: 'quiet-moth',
        color: '1',
        text: 'plain-hello-ttl',
      }),
      redirect: 'manual',
    });
    assert.equal(post.status, 303);

    const page = await (await fetch(`${srv.base}/r/${slug}`)).text();
    assert.ok(page.includes('plain-hello-ttl'));
    assert.equal(
      page.split('plain-tag').length - 1,
      0,
      'lobby labels the room once in the header, not per message',
    );

    await waitFor(async () => {
      const res = await fetch(`${srv.base}/r/${slug}`);
      assert.equal(res.status, 200, 'lobby room itself is permanent');
      const body = await res.text();
      return !body.includes('plain-hello-ttl');
    }, 8000, 'message to expire after TTL');
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// (b) Rate limiting
// ---------------------------------------------------------------------------
test('websocket sends are rate limited', async () => {
  const srv = await startServer();
  try {
    const slug = 'lobby';

    const { ws } = await wsWelcome(`ws://127.0.0.1:${srv.mainPort}/ws?room=${slug}`);
    let accepted = 0;
    let rejected = 0;
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === 'message') accepted += 1;
      if (msg.type === 'error') rejected += 1;
    });

    for (let i = 0; i < 15; i += 1) {
      ws.send(JSON.stringify({ type: 'send', m: { p: `burst-${i}` } }));
    }
    await new Promise((r) => setTimeout(r, 1000));
    ws.close();

    assert.ok(accepted >= 1, 'some messages should be accepted');
    assert.ok(accepted < 15, `burst should be limited, accepted=${accepted}`);
    assert.ok(rejected >= 1, 'server should tell the sender to slow down');
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// (c) The URL fragment key never reaches the server
// ---------------------------------------------------------------------------
test('URL fragment key is never sent to the server', async () => {
  const srv = await startServer();
  const sockets = new Set();
  let proxy;
  try {
    const slug = randomSlug();
    assert.equal((await createRoom(srv.base, slug)).status, 201);

    // Recording TCP proxy: captures the exact bytes the HTTP client sends.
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
    const res = await fetch(`http://127.0.0.1:${proxyPort}/r/${slug}#k=${secret}`);
    const body = await res.text();
    assert.equal(res.status, 200);

    const bytes = Buffer.concat(seen).toString('utf8');
    assert.ok(bytes.includes(`/r/${slug}`), 'request line should reach the proxy');
    assert.ok(!bytes.includes(secret), 'fragment secret reached the server');
    assert.ok(!bytes.includes('#k='), 'fragment reached the server');
    assert.ok(!body.includes(secret), 'server echoed the fragment secret');

    // Static guard: the client builds the websocket URL from host + slug
    // only; the key lives solely in location.hash handling.
    const appJs = await readFile(path.join(root, 'public', 'app.js'), 'utf8');
    assert.match(appJs, /new WebSocket\(\s*`[^`]*\/ws\?room=/);
    assert.ok(!/new WebSocket\(\s*`[^`]*#k=/.test(appJs), 'key must not be in the WS URL');
  } finally {
    for (const socket of sockets) socket.destroy();
    if (proxy) await new Promise((r) => proxy.close(r));
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Caps: global room cap, global WS cap, idle room eviction
// ---------------------------------------------------------------------------
test('room cap, global websocket cap, and idle eviction', async () => {
  const srv = await startServer({
    UMBRA_MAX_ROOMS: '3',
    UMBRA_MAX_WS: '2',
    UMBRA_TTL_MS: '60000',
    UMBRA_ROOM_IDLE_MS: '2500',
    UMBRA_SWEEP_MS: '100',
  });
  const clients = [];
  try {
    const slugs = [randomSlug(), randomSlug(), randomSlug()];
    for (const slug of slugs) {
      assert.equal((await createRoom(srv.base, slug)).status, 201);
    }
    const fourth = await createRoom(srv.base, randomSlug());
    assert.equal(fourth.status, 503, 'fourth room must exceed the global cap');

    // Global WS cap = 2.
    const first = await wsWelcome(`ws://127.0.0.1:${srv.mainPort}/ws?room=${slugs[0]}`);
    const second = await wsWelcome(`ws://127.0.0.1:${srv.mainPort}/ws?room=${slugs[1]}`);
    clients.push(first.ws, second.ws);

    await assert.rejects(
      wsWelcome(`ws://127.0.0.1:${srv.mainPort}/ws?room=${slugs[0]}`),
      /503/,
      'third socket must be rejected by the global cap',
    );

    first.ws.close();
    await new Promise((r) => setTimeout(r, 250));
    const third = await wsWelcome(`ws://127.0.0.1:${srv.mainPort}/ws?room=${slugs[0]}`);
    clients.push(third.ws);
    third.ws.close();
    second.ws.close();

    // Idle eviction frees a slot (the third room saw no activity at all).
    await waitFor(async () => {
      const res = await fetch(`${srv.base}/r/${slugs[2]}`);
      return res.status === 404;
    }, 10000, 'idle room eviction');

    assert.equal((await createRoom(srv.base, randomSlug())).status, 201);
  } finally {
    for (const ws of clients) {
      try { ws.close(); } catch { /* ignore */ }
    }
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Moderation: token auth, forged-role rejection, badge, token secrecy
// ---------------------------------------------------------------------------
test('moderator auth verifies server-side; forged roles/badges are rejected', async () => {
  const adminToken = randomBytes(32).toString('base64url');
  const adminHash = createHash('sha256').update(adminToken, 'utf8').digest('hex');
  const srv = await startServer({ UMBRA_ADMIN_TOKEN_HASH: adminHash });
  const sessions = [];
  try {
    // Forged-role checks run in the lobby (plaintext room, admin-moderated);
    // token secrecy below uses the admin token.
    const slug = 'lobby';
    const modToken = adminToken;

    const bystander = await wsSession(`ws://127.0.0.1:${srv.mainPort}/ws?room=${slug}`);
    const attacker = await wsSession(`ws://127.0.0.1:${srv.mainPort}/ws?room=${slug}`);
    sessions.push(bystander, attacker);

    // Forged role/mod/handle fields on a chat send are ignored: the server
    // stamps its own handle and no moderator flag.
    attacker.send({
      type: 'send',
      m: { p: 'forged-role-message' },
      role: 'moderator',
      mod: true,
      handle: 'moderator',
    });
    const forged = await bystander.waitFor(
      (f) => f.type === 'message' && f.message.text === 'forged-role-message',
      'forged message broadcast',
    );
    assert.notEqual(forged.message.mod, true);
    assert.equal(forged.message.handle, attacker.welcome.handle);

    // Wrong token -> denied. The token's sha256 hash as presented token is
    // also denied (hashes are stored, never usable as bearers).
    attacker.send({ type: 'auth-mod', token: randomBytes(32).toString('base64url') });
    await attacker.waitFor((f) => f.type === 'mod-denied', 'first denial');
    const hashOfToken = createHash('sha256').update(modToken, 'utf8').digest('hex');
    attacker.send({ type: 'auth-mod', token: hashOfToken });
    await waitFor(
      () => attacker.frames.filter((f) => f.type === 'mod-denied').length >= 2,
      6000,
      'second denial',
    );

    // A non-moderator cannot delete anything.
    attacker.send({ type: 'mod-delete', id: forged.message.id });
    await attacker.waitFor((f) => f.type === 'error' && f.error === 'forbidden', 'forbidden');
    let page = await (await fetch(`${srv.base}/r/${slug}`)).text();
    assert.ok(page.includes('forged-role-message'), 'forged delete must not remove the message');

    // Real moderator authenticates; token appears in no response/broadcast.
    const mod = await wsSession(`ws://127.0.0.1:${srv.mainPort}/ws?room=${slug}`);
    sessions.push(mod);
    mod.send({ type: 'auth-mod', token: modToken });
    const ok = await mod.waitFor((f) => f.type === 'mod-ok', 'mod-ok');
    assert.equal(ok.mod, true);
    assert.ok(!JSON.stringify(ok).includes(modToken));

    mod.send({ type: 'send', m: { p: 'mod says hi' } });
    const modMsg = await bystander.waitFor(
      (f) => f.type === 'message' && f.message.text === 'mod says hi',
      'moderator message',
    );
    assert.equal(modMsg.message.mod, true, 'server must stamp verified moderators');

    page = await (await fetch(`${srv.base}/r/${slug}`)).text();
    assert.ok(page.includes('MODERATOR'), 'server-rendered page must show the badge');
    assert.ok(!page.includes(modToken), 'room page must never contain the token');

    for (const session of [bystander, attacker]) {
      const wire = JSON.stringify(session.frames);
      assert.ok(!wire.includes(modToken), 'token leaked into a non-moderator session');
    }
    assert.ok(!JSON.stringify(attacker.welcome).includes(modToken));

    // Private-room segment: plaintext is rejected server-side even from the
    // moderator; ciphertext relays, is badged, and deletes by id.
    const pSlug = randomSlug();
    const { modToken: pToken } = await createRoomMod(srv.base, pSlug);
    const pMod = await wsSession(`ws://127.0.0.1:${srv.mainPort}/ws?room=${pSlug}`);
    const pWatch = await wsSession(`ws://127.0.0.1:${srv.mainPort}/ws?room=${pSlug}`);
    sessions.push(pMod, pWatch);
    pMod.send({ type: 'auth-mod', token: pToken });
    await pMod.waitFor((f) => f.type === 'mod-ok', 'private mod-ok');

    pMod.send({ type: 'send', m: { p: 'plain leaks' } });
    await pMod.waitFor(
      (f) => f.type === 'error' && f.error === 'encrypted room',
      'plaintext rejected in private room',
    );
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(
      !pWatch.frames.some((f) => f.type === 'message' && f.message.text === 'plain leaks'),
      'plaintext must never be relayed in an encrypted room',
    );

    pMod.send({
      type: 'send',
      m: { k: 'aes-gcm', iv: randomBytes(12).toString('base64url'), ct: randomBytes(24).toString('base64url') },
    });
    const encMsg = await pWatch.waitFor(
      (f) => f.type === 'message' && f.message.kind === 'enc',
      'ciphertext broadcast',
    );
    assert.equal(encMsg.message.mod, true);
    pMod.send({ type: 'mod-delete', id: encMsg.message.id });
    await pWatch.waitFor((f) => f.type === 'deleted' && f.id === encMsg.message.id, 'enc deleted');
    const pPage = await (await fetch(`${srv.base}/r/${pSlug}`)).text();
    assert.ok(pPage.includes('message removed by moderator'));
  } finally {
    for (const s of sessions) s.close();
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Moderation: delete/lock/mute/kick/ban/notice/clear/close
// ---------------------------------------------------------------------------
test('moderator privileges work in the lobby; bans stick to the session, not the IP', async () => {
  const adminToken = randomBytes(32).toString('base64url');
  const adminHash = createHash('sha256').update(adminToken, 'utf8').digest('hex');
  const srv = await startServer({ UMBRA_ADMIN_TOKEN_HASH: adminHash });
  const sessions = [];
  const urlFor = (slug, sid) =>
    `ws://127.0.0.1:${srv.mainPort}/ws?room=${slug}${sid ? `&sid=${encodeURIComponent(sid)}` : ''}`;
  try {
    const slug = 'lobby';
    const modToken = adminToken;

    const mod = await wsSession(urlFor(slug));
    const victim = await wsSession(urlFor(slug));
    const bystander = await wsSession(urlFor(slug));
    sessions.push(mod, victim, bystander);
    mod.send({ type: 'auth-mod', token: modToken });
    await mod.waitFor((f) => f.type === 'mod-ok', 'mod-ok');

    // Delete by id -> tombstone placeholder everywhere.
    victim.send({ type: 'send', m: { p: 'delete-me-please' } });
    const doomed = await bystander.waitFor(
      (f) => f.type === 'message' && f.message.text === 'delete-me-please',
      'doomed message',
    );
    mod.send({ type: 'mod-delete', id: doomed.message.id });
    await bystander.waitFor((f) => f.type === 'deleted' && f.id === doomed.message.id, 'deleted');
    let page = await (await fetch(`${srv.base}/r/${slug}`)).text();
    assert.ok(page.includes('message removed by moderator'));
    assert.ok(!page.includes('delete-me-please'));

    // Lock: members cannot post, the moderator still can.
    mod.send({ type: 'mod-lock', locked: true });
    await bystander.waitFor((f) => f.type === 'locked' && f.locked === true, 'locked');
    victim.send({ type: 'send', m: { p: 'should-not-appear' } });
    await victim.waitFor((f) => f.type === 'error' && f.error === 'room locked', 'lock error');
    mod.send({ type: 'send', m: { p: 'mod while locked' } });
    await bystander.waitFor(
      (f) => f.type === 'message' && f.message.text === 'mod while locked',
      'mod post while locked',
    );
    mod.send({ type: 'mod-lock', locked: false });
    await bystander.waitFor((f) => f.type === 'locked' && f.locked === false, 'unlocked');

    // Pinned notice reaches everyone and is server-rendered.
    mod.send({ type: 'mod-notice', text: 'pinned: be kind' });
    await bystander.waitFor((f) => f.type === 'notice' && f.notice === 'pinned: be kind', 'notice');
    page = await (await fetch(`${srv.base}/r/${slug}`)).text();
    assert.ok(page.includes('pinned: be kind'));

    // Mute by session id (as listed to the moderator), then unmute.
    const victimSid = victim.welcome.sid;
    assert.ok(victimSid, 'welcome must carry the session id to its owner');
    const modView = await mod.waitFor(
      (f) => f.type === 'mod-members' && f.members.some((m) => m.sid === victimSid),
      'mod member list',
    );
    assert.ok(modView);
    mod.send({ type: 'mod-mute', sid: victimSid });
    await victim.waitFor((f) => f.type === 'muted' && f.muted === true, 'muted notice');
    victim.send({ type: 'send', m: { p: 'muted text' } });
    await victim.waitFor((f) => f.type === 'error' && f.error === 'muted', 'mute error');
    page = await (await fetch(`${srv.base}/r/${slug}`)).text();
    assert.ok(!page.includes('muted text'));
    mod.send({ type: 'mod-unmute', sid: victimSid });
    await victim.waitFor((f) => f.type === 'muted' && f.muted === false, 'unmuted notice');

    // Kick: socket closed, but the same person may rejoin with a fresh start.
    mod.send({ type: 'mod-kick', sid: victimSid });
    await victim.expectClosed();
    assert.ok(victim.frames.some((f) => f.type === 'kicked'));
    const victim2 = await wsSession(urlFor(slug));
    sessions.push(victim2);

    // Ban: reconnecting with the banned session id is turned away.
    mod.send({ type: 'mod-ban', sid: victim2.welcome.sid });
    await victim2.expectClosed();
    const bannedFrames = await collectUntilClose(urlFor(slug, victim2.welcome.sid));
    assert.ok(!bannedFrames.some((f) => f.type === 'welcome'), 'banned sid must not rejoin');
    assert.ok(bannedFrames.some((f) => f.type === 'banned'));

    // Clear: history wiped for everyone, including new joiners.
    mod.send({ type: 'send', m: { p: 'clear-me' } });
    await bystander.waitFor(
      (f) => f.type === 'message' && f.message.text === 'clear-me',
      'clear-me message',
    );
    mod.send({ type: 'mod-clear' });
    await bystander.waitFor((f) => f.type === 'cleared', 'cleared');
    page = await (await fetch(`${srv.base}/r/${slug}`)).text();
    assert.ok(!page.includes('clear-me'));
    assert.ok(!page.includes('mod while locked'));
    const lateJoiner = await wsSession(urlFor(slug));
    sessions.push(lateJoiner);
    assert.equal(lateJoiner.welcome.messages.length, 0);

    // The lobby itself cannot be closed, even by the instance admin.
    mod.send({ type: 'mod-close' });
    await mod.waitFor(
      (f) => f.type === 'error' && f.error === 'the lobby cannot be closed',
      'lobby close refused',
    );
    assert.equal((await fetch(`${srv.base}/r/${slug}`)).status, 200);

    // Private rooms still close normally.
    const pSlug = randomSlug();
    const { modToken: pToken } = await createRoomMod(srv.base, pSlug);
    const pMod = await wsSession(urlFor(pSlug));
    const pWatch = await wsSession(urlFor(pSlug));
    sessions.push(pMod, pWatch);
    pMod.send({ type: 'auth-mod', token: pToken });
    await pMod.waitFor((f) => f.type === 'mod-ok', 'private mod-ok');
    pMod.send({ type: 'mod-close' });
    await pWatch.waitFor((f) => f.type === 'room-closed', 'room-closed');
    await pWatch.expectClosed();
    assert.equal((await fetch(`${srv.base}/r/${pSlug}`)).status, 404);
  } finally {
    for (const s of sessions) s.close();
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Moderation: reserved handle + no-JS badged posts
// ---------------------------------------------------------------------------
test('reserved moderator handle is blocked; no-JS mod posts are badged', async () => {
  const adminToken = randomBytes(32).toString('base64url');
  const adminHash = createHash('sha256').update(adminToken, 'utf8').digest('hex');
  const srv = await startServer({ UMBRA_ADMIN_TOKEN_HASH: adminHash });
  try {
    const slug = 'lobby';
    const modToken = adminToken;
    const badgeCount = (html) => html.split('badge-mod').length - 1;

    for (const handle of ['moderator', 'the-moderator']) {
      const res = await postPlain(srv.base, slug, {
        handle,
        color: '1',
        text: `reserved-${handle}`,
      });
      assert.equal(res.status, 400, `handle ${handle} must be rejected`);
    }

    // Forged no-JS badge attempt: invalid token -> rejected outright.
    const forged = await postPlain(srv.base, slug, {
      handle: 'quiet-moth',
      color: '1',
      text: 'forged badge text',
      modtoken: randomBytes(32).toString('base64url'),
    });
    assert.equal(forged.status, 403);
    let page = await (await fetch(`${srv.base}/r/${slug}`)).text();
    assert.ok(!page.includes('forged badge text'));
    assert.equal(badgeCount(page), 1, 'only the hidden header slot may carry the badge class');

    // Genuine no-JS moderator post: badged by the server.
    const legit = await postPlain(srv.base, slug, {
      handle: 'amber-fern',
      color: '2',
      text: 'mod plain hello',
      modtoken: modToken,
    });
    assert.equal(legit.status, 303);
    page = await (await fetch(`${srv.base}/r/${slug}`)).text();
    assert.ok(page.includes('mod plain hello'));
    assert.ok(page.includes('MODERATOR'));
    assert.ok(badgeCount(page) >= 2, 'message + member chip must be badged');
    assert.ok(!page.includes(modToken), 'page must never contain the token');

    // Ordinary posts stay unbadged.
    const plain = await postPlain(srv.base, slug, {
      handle: 'quiet-moth',
      color: '1',
      text: 'plain member hello',
    });
    assert.equal(plain.status, 303);
    page = await (await fetch(`${srv.base}/r/${slug}`)).text();
    assert.ok(page.includes('plain member hello'));
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Moderation: optional instance admin token
// ---------------------------------------------------------------------------
test('UMBRA_ADMIN_TOKEN_HASH grants moderator rights in every room', async () => {
  const adminToken = randomBytes(32).toString('base64url');
  const adminHash = createHash('sha256').update(adminToken, 'utf8').digest('hex');
  const srv = await startServer({ UMBRA_ADMIN_TOKEN_HASH: adminHash });
  const sessions = [];
  try {
    const slug = 'lobby';
    assert.ok(adminToken);

    const poster = await wsSession(`ws://127.0.0.1:${srv.mainPort}/ws?room=${slug}`);
    sessions.push(poster);
    poster.send({ type: 'send', m: { p: 'admin-delete-me' } });
    const posted = await poster.waitFor(
      (f) => f.type === 'message' && f.message.text === 'admin-delete-me',
      'posted message',
    );

    const admin = await wsSession(`ws://127.0.0.1:${srv.mainPort}/ws?room=${slug}`);
    sessions.push(admin);
    admin.send({ type: 'auth-mod', token: adminToken });
    await admin.waitFor((f) => f.type === 'mod-ok', 'admin mod-ok');

    admin.send({ type: 'mod-delete', id: posted.message.id });
    await poster.waitFor((f) => f.type === 'deleted', 'admin delete');
    const page = await (await fetch(`${srv.base}/r/${slug}`)).text();
    assert.ok(page.includes('message removed by moderator'));
    assert.ok(!page.includes(adminToken));

    // The same admin token also moderates a private room.
    const pSlug = randomSlug();
    const { modToken: roomToken } = await createRoomMod(srv.base, pSlug);
    assert.ok(roomToken && roomToken !== adminToken);
    const pAdmin = await wsSession(`ws://127.0.0.1:${srv.mainPort}/ws?room=${pSlug}`);
    sessions.push(pAdmin);
    pAdmin.send({ type: 'auth-mod', token: adminToken });
    await pAdmin.waitFor((f) => f.type === 'mod-ok', 'admin mod-ok in private room');
  } finally {
    for (const s of sessions) s.close();
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Reload persistence: one room, same handle, moderator rights survive
// ---------------------------------------------------------------------------
test('reloads keep exactly one room, the same handle, and moderator rights', async () => {
  const adminToken = randomBytes(32).toString('base64url');
  const adminHash = createHash('sha256').update(adminToken, 'utf8').digest('hex');
  const srv = await startServer({ UMBRA_ADMIN_TOKEN_HASH: adminHash });
  const sessions = [];
  try {
    const slug = randomSlug();
    const { modToken } = await createRoomMod(srv.base, slug);

    // No-JS reload chain: the meta refresh must live in <noscript> (so JS
    // mode never schedules a page reload), target this same room, and
    // carry the handle — reloading must never create a room.
    let html = await (await fetch(`${srv.base}/r/${slug}`)).text();
    assert.match(html, /<noscript><meta http-equiv="refresh"/);
    const handle0 = html.match(/name="handle" value="([^"]+)"/)[1];
    const color0 = html.match(/name="color" value="([^"]+)"/)[1];
    for (let i = 0; i < 3; i += 1) {
      const m = html.match(/http-equiv="refresh" content="[^"]*url=([^"]+)"/);
      assert.ok(m, 'meta refresh present for no-JS mode');
      const target = m[1].replace(/&amp;/g, '&');
      assert.ok(target.startsWith(`/r/${slug}?`), `refresh must target same room, got ${target}`);
      const res = await fetch(new URL(target, srv.base).toString());
      assert.equal(res.status, 200);
      html = await res.text();
      assert.equal(html.match(/name="handle" value="([^"]+)"/)[1], handle0);
    }
    const health = await (await fetch(`http://127.0.0.1:${srv.healthPort}/health`)).json();
    assert.equal(health.rooms, 1, 'three reloads must not create extra rooms');

    // JS reload: reconnecting with the previously assigned handle keeps the
    // same identity, and moderator rights re-authenticate on the new socket.
    const s1 = await wsSession(
      `ws://127.0.0.1:${srv.mainPort}/ws?room=${slug}&h=${handle0}&c=${color0}`,
    );
    sessions.push(s1);
    assert.equal(s1.welcome.handle, handle0);
    s1.send({ type: 'auth-mod', token: modToken });
    await s1.waitFor((f) => f.type === 'mod-ok', 'first mod-ok');
    const sid1 = s1.welcome.sid;
    s1.close();
    await s1.expectClosed();
    await waitFor(async () => {
      const h = await (await fetch(`http://127.0.0.1:${srv.healthPort}/health`)).json();
      return h.connections === 0;
    }, 6000, 'old socket fully gone');
    const s2 = await wsSession(
      `ws://127.0.0.1:${srv.mainPort}/ws?room=${slug}&sid=${sid1}&h=${handle0}&c=${color0}`,
    );
    sessions.push(s2);
    assert.equal(s2.welcome.handle, handle0, 'handle must survive reconnect');
    s2.send({ type: 'auth-mod', token: modToken });
    await s2.waitFor((f) => f.type === 'mod-ok', 'mod-ok after reconnect');

    // No-JS moderator persistence (in the lobby, via the instance admin
    // token): posting once with the token mints a room-scoped session
    // cookie; later posts (after refreshes) stay badged with only the
    // cookie — the token is in no URL and no cookie.
    const lobbySlug = 'lobby';
    const first = await postPlain(srv.base, lobbySlug, {
      handle: 'amber-fern',
      color: '2',
      text: 'cookie mod one',
      modtoken: adminToken,
    });
    assert.equal(first.status, 303);
    const setCookie = first.headers.get('set-cookie') || '';
    assert.match(setCookie, /^umbra_mod=[A-Za-z0-9_-]{43}/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, new RegExp(`Path=/r/${lobbySlug}`));
    assert.ok(!setCookie.includes(adminToken), 'cookie must not contain the moderator token');
    const cookiePair = setCookie.split(';')[0];
    let page = await (await fetch(`${srv.base}/r/${lobbySlug}`)).text();
    const badges1 = page.split('badge-mod').length - 1;

    const cookiePost = (text, cookie, handle = 'amber-fern') =>
      fetch(`${srv.base}/r/${lobbySlug}/post`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
        body: new URLSearchParams({ handle, color: '2', text }),
        redirect: 'manual',
      });
    assert.equal((await cookiePost('cookie mod two', cookiePair)).status, 303);
    page = await (await fetch(`${srv.base}/r/${lobbySlug}`)).text();
    assert.ok(page.includes('cookie mod two'));
    const badges2 = page.split('badge-mod').length - 1;
    assert.ok(badges2 > badges1, 'cookie-authenticated post must be badged');

    const bogusCookie = `${cookiePair.split('=')[0]}=${'A'.repeat(43)}`;
    assert.equal((await cookiePost('bogus cookie text', bogusCookie, 'quiet-moth')).status, 303);
    page = await (await fetch(`${srv.base}/r/${lobbySlug}`)).text();
    assert.ok(page.includes('bogus cookie text'));
    assert.equal(
      page.split('badge-mod').length - 1,
      badges2,
      'bogus cookie must not confer the badge',
    );

    // Static guards: no auto-creation path in the client, and the tab
    // session persistence is wired up.
    const appJs = await readFile(path.join(root, 'public', 'app.js'), 'utf8');
    assert.ok(!appJs.includes('form.submit()'), 'client must never auto-submit creation');
    assert.ok(appJs.includes('sessionStorage'), 'session persistence expected');
    assert.ok(appJs.includes('umbra:session:'));
  } finally {
    for (const s of sessions) s.close();
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Lobby: default landing, PUBLIC label, nicknames, kind enforcement
// ---------------------------------------------------------------------------
test('lobby is the default public plaintext room with nickname identity', async () => {
  const srv = await startServer();
  const sessions = [];
  const lobbyWs = (qs = '') => `ws://127.0.0.1:${srv.mainPort}/ws?room=lobby${qs}`;
  try {
    // Opening the onion address lands in the lobby.
    const home = await fetch(`${srv.base}/`, { redirect: 'manual' });
    assert.equal(home.status, 303);
    assert.equal(home.headers.get('location'), '/r/lobby');

    // Header carries the PUBLIC label; no per-message UNENCRYPTED tags.
    let page = await (await fetch(`${srv.base}/r/lobby`)).text();
    assert.match(page, /id="public-pill"[^>]*>PUBLIC . not end-to-end encrypted</);
    assert.ok(!page.includes('id="unencrypted-pill"'));
    assert.ok(!page.includes('id="copy-invite"'), 'lobby has no invite link');
    assert.ok(page.includes('id="nick-gate"'), 'nickname gate markup present');
    assert.ok(page.includes('id="nick-input"'), 'composer nickname field present');

    // Nickname presented at connect is honored when free + valid.
    const alice = await wsSession(lobbyWs('&nick=alice_1'));
    sessions.push(alice);
    assert.equal(alice.welcome.kind, 'lobby');
    assert.equal(alice.welcome.nickStatus, 'ok');
    assert.equal(alice.welcome.handle, 'alice_1');

    // Same nickname from a second client: rejected as taken, random assigned.
    const rival = await wsSession(lobbyWs('&nick=alice_1'));
    sessions.push(rival);
    assert.equal(rival.welcome.nickStatus, 'taken');
    assert.notEqual(rival.welcome.handle, 'alice_1');

    // set-nick: valid change works; reserved and malformed are rejected.
    rival.send({ type: 'set-nick', nick: 'bob-2' });
    const nickOk = await rival.waitFor((f) => f.type === 'nick-ok', 'nick-ok');
    assert.equal(nickOk.handle, 'bob-2');
    rival.send({ type: 'set-nick', nick: 'moderator' });
    await rival.waitFor((f) => f.type === 'nick-error' && f.error === 'reserved', 'reserved nick');
    rival.send({ type: 'set-nick', nick: 'x' });
    await rival.waitFor(
      (f) => f.type === 'nick-error' && f.error === 'invalid',
      'invalid nick',
    );
    rival.send({ type: 'set-nick', nick: 'has space' });
    await waitFor(
      () => rival.frames.filter((f) => f.type === 'nick-error').length >= 2,
      6000,
      'second nick-error',
    );
    // Empty nick = server-assigned random nickname.
    rival.send({ type: 'set-nick', nick: '' });
    const randomOk = await rival.waitFor(
      (f) => f.type === 'nick-ok' && f.handle !== 'bob-2',
      'random nick assigned',
    );
    assert.match(randomOk.handle, /^[A-Za-z0-9_-]{2,20}$/);

    // Messages carry the chosen nickname; ciphertext is refused in the lobby.
    alice.send({ type: 'send', m: { p: 'hello lobby' } });
    const seen = await rival.waitFor(
      (f) => f.type === 'message' && f.message.text === 'hello lobby',
      'lobby message',
    );
    assert.equal(seen.message.handle, 'alice_1');
    alice.send({
      type: 'send',
      m: { k: 'aes-gcm', iv: randomBytes(12).toString('base64url'), ct: randomBytes(24).toString('base64url') },
    });
    await alice.waitFor(
      (f) => f.type === 'error' && f.error === 'lobby is plaintext only',
      'ciphertext refused in lobby',
    );

    // No-JS nickname posts: taken nick (owned by a live WS client) rejected,
    // free nick accepted and labeled only via the header PUBLIC pill.
    const takenPost = await postPlain(srv.base, 'lobby', {
      handle: 'alice_1',
      color: '1',
      text: 'impostor post',
    });
    assert.equal(takenPost.status, 400);
    const okPost = await postPlain(srv.base, 'lobby', {
      handle: 'carol-3',
      color: '1',
      text: 'carol says hi',
    });
    assert.equal(okPost.status, 303);
    page = await (await fetch(`${srv.base}/r/lobby`)).text();
    assert.ok(page.includes('carol says hi'));
    assert.ok(page.includes('carol-3'));
    assert.equal(page.split('plain-tag').length - 1, 0, 'no per-message tags in the lobby');
    assert.ok(!page.includes('impostor post'));

    // Nickname survives reconnect when presented again.
    alice.close();
    await alice.expectClosed();
    await waitFor(async () => {
      const h = await (await fetch(`http://127.0.0.1:${srv.healthPort}/health`)).json();
      return h.connections === 1;
    }, 6000, 'alice socket gone');
    // Reconnecting with the SAME session id keeps the nickname; a different
    // session id would be told it is taken during the grace period.
    const alice2 = await wsSession(lobbyWs(`&nick=alice_1&sid=${encodeURIComponent(alice.welcome.sid)}`));
    sessions.push(alice2);
    assert.ok(
      ['resumed', 'ok'].includes(alice2.welcome.nickStatus),
      `same-session reconnect must keep the nick, got ${alice2.welcome.nickStatus}`,
    );
    assert.equal(alice2.welcome.handle, 'alice_1');

    // Private rooms still refuse plaintext outright (POST fallback).
    const pSlug = randomSlug();
    await createRoomMod(srv.base, pSlug);
    const plainPost = await postPlain(srv.base, pSlug, {
      handle: 'quiet-moth',
      color: '1',
      text: 'must not land',
    });
    assert.equal(plainPost.status, 403);
    const pPage = await (await fetch(`${srv.base}/r/${pSlug}`)).text();
    assert.ok(!pPage.includes('must not land'));
    assert.match(pPage, /id="unencrypted-pill"/, 'private rooms keep the UNENCRYPTED pill');
  } finally {
    for (const s of sessions) s.close();
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// No-JS form posts arrive with Origin: null; they must work, and every
// rejection must be a visible HTML page (never an empty body / white screen).
// ---------------------------------------------------------------------------
test('no-JS form posts accept Origin: null and never answer with an empty body', async () => {
  const srv = await startServer();
  try {
    const ok = await postPlain(
      srv.base,
      'lobby',
      { handle: 'origincheck', color: '1', text: 'origin null works' },
      { origin: 'null' },
    );
    assert.equal(ok.status, 303, 'Origin: null (JS-off form post) must be accepted');

    // Rejections render HTML with a readable message, not an empty body.
    const live = await wsSession(`ws://127.0.0.1:${srv.mainPort}/ws?room=lobby&nick=live-user`);
    try {
      const cases = [
        [await postPlain(srv.base, 'lobby', { handle: 'moderator', text: 'x' }), 400],
        [await postPlain(srv.base, 'lobby', { handle: 'live-user', text: 'x' }), 400],
        [await postPlain(srv.base, 'lobby', { handle: 'quiet-moth', text: '' }), 400],
      ];
      for (const [res, status] of cases) {
        assert.equal(res.status, status);
        const body = await res.text();
        assert.ok(body.includes('<main class="landing"'), `status ${status} must render a page`);
        assert.ok(body.includes('hero-title'));
      }
    } finally {
      live.close();
    }

    // Private rooms: plaintext rejected with an explanatory HTML page.
    const slug = randomSlug();
    await createRoomMod(srv.base, slug);
    const priv = await postPlain(srv.base, slug, { handle: 'quiet-moth', text: 'nope' });
    assert.equal(priv.status, 403);
    const privBody = await priv.text();
    assert.ok(privBody.includes('only accept encrypted messages'));
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Lobby presence: every join/leave/nick-change/reconnect reaches everyone
// ---------------------------------------------------------------------------
test('lobby presence stays consistent for 3 then 5 clients, nick change, reconnect', async () => {
  // Short grace so the deliberate leave below is observable quickly; the
  // default 15s grace has its own tests further down.
  const srv = await startServer({ UMBRA_GRACE_MS: '600' });
  const sessions = [];
  const urlFor = (qs = '') => `ws://127.0.0.1:${srv.mainPort}/ws?room=lobby${qs}`;
  const lastPresence = (c) => [...c.frames].reverse().find((f) => f.type === 'presence');
  const expectAll = (clients, names, label) =>
    waitFor(
      () =>
        clients.every((c) => {
          const p = lastPresence(c);
          return (
            p &&
            p.n === names.length &&
            p.members.length === names.length &&
            names.every((n) => p.members.some((m) => m.handle === n))
          );
        }),
      8000,
      label,
    );
  try {
    // Sequential joins: after each join, ALL connected clients (including
    // the joiner, via welcome + presence) see the full member list.
    const a = await wsSession(urlFor('&nick=alice'));
    sessions.push(a);
    assert.equal(a.welcome.nickStatus, 'ok');
    assert.ok(
      a.welcome.members.some((m) => m.handle === 'alice'),
      'joiner welcome must include itself',
    );
    await expectAll([a], ['alice'], 'a sees itself');

    const b = await wsSession(urlFor('&nick=bob22'));
    sessions.push(b);
    assert.equal(b.welcome.members.length, 2);
    await expectAll([a, b], ['alice', 'bob22'], 'both see each other after b joins');

    const c = await wsSession(urlFor('&nick=carol'));
    sessions.push(c);
    assert.equal(c.welcome.members.length, 3, 'third joiner welcome lists everyone incl. itself');
    assert.ok(c.welcome.members.some((m) => m.handle === 'carol'));
    await expectAll([a, b, c], ['alice', 'bob22', 'carol'], 'all three after c joins');

    // Simultaneous joins (4th + 5th): everyone converges on the full list.
    const [d, e] = await Promise.all([
      wsSession(urlFor('&nick=dave')),
      wsSession(urlFor('&nick=erin')),
    ]);
    sessions.push(d, e);
    const five = ['alice', 'bob22', 'carol', 'dave', 'erin'];
    await expectAll([a, b, c, d, e], five, 'all five after simultaneous joins');

    // Nick change propagates to every member list.
    a.send({ type: 'set-nick', nick: 'alice2' });
    await a.waitFor((f) => f.type === 'nick-ok' && f.handle === 'alice2', 'nick-ok');
    await expectAll(
      [a, b, c, d, e],
      ['alice2', 'bob22', 'carol', 'dave', 'erin'],
      'all see the nick change',
    );

    // Leave propagates, then reconnect (same sid + nick) rejoins visibly.
    b.close();
    await b.expectClosed();
    await waitFor(async () => {
      const h = await (await fetch(`http://127.0.0.1:${srv.healthPort}/health`)).json();
      return h.connections === 4;
    }, 6000, 'b fully gone server-side');
    await expectAll([a, c, d, e], ['alice2', 'carol', 'dave', 'erin'], 'all see b leave');

    const b2 = await wsSession(
      urlFor(`&nick=bob22&sid=${encodeURIComponent(b.welcome.sid)}`),
    );
    sessions.push(b2);
    assert.equal(b2.welcome.handle, 'bob22');
    assert.equal(b2.welcome.members.length, 5, 'rejoiner welcome lists everyone incl. itself');
    await expectAll(
      [a, b2, c, d, e],
      ['alice2', 'bob22', 'carol', 'dave', 'erin'],
      'all see b reconnect',
    );

    // Static guards for the client side of the bug: disconnects must be
    // visible, and an assigned (prefilled) nickname auto-confirms.
    const appJs = await readFile(path.join(root, 'public', 'app.js'), 'utf8');
    assert.ok(appJs.includes("'reconnecting'"), 'drop must be visible in the UI');
    assert.ok(appJs.includes('keepalive'), 'app-level keepalive expected');
    assert.ok(appJs.includes('opened elsewhere'), 'two-tab takeover must be surfaced');
    assert.ok(appJs.includes("payload.nickStatus === 'random'") || appJs.includes("nickStatus === 'resumed'"), 'assigned nickname must auto-confirm');
  } finally {
    for (const s of sessions) s.close();
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// Session stability: half-open sockets, rapid reconnects, random drops,
// two-tab takeover, idle stability. Identity is keyed by session id, never
// by socket, and presence is versioned + idempotent.
// ---------------------------------------------------------------------------
function presenceNs(session) {
  return session.frames.filter((f) => f.type === 'presence').map((f) => Number(f.n));
}

function afterFirst(ns, value) {
  const i = ns.indexOf(value);
  return i < 0 ? [] : ns.slice(i);
}

test('half-open socket: heartbeat terminates it, presence holds through grace, leaves once', async () => {
  const srv = await startServer({ UMBRA_PING_MS: '250', UMBRA_GRACE_MS: '900' });
  try {
    const url = 'ws://127.0.0.1:' + srv.mainPort + '/ws?room=lobby';
    const watcher = await wsSession(`${url}&nick=watcher`);
    const sid = `half${randomBytes(6).toString('hex')}`;

    // autoPong:false = a half-open peer that never answers pings.
    const half = new WebSocket(`${url}&nick=halfopen&sid=${sid}`, { autoPong: false });
    await new Promise((resolve, reject) => {
      half.on('message', (d) => {
        if (JSON.parse(d).type === 'welcome') resolve();
      });
      half.on('error', reject);
    });
    await watcher.waitFor(
      (f) => f.type === 'presence' && f.members.some((m) => m.handle === 'halfopen'),
      'half-open member seen',
    );

    await new Promise((resolve) => half.on('close', resolve)); // heartbeat killed it
    const duringGrace = [...watcher.frames].reverse().find((f) => f.type === 'presence');
    assert.ok(
      duringGrace.members.some((m) => m.handle === 'halfopen'),
      'member stays present during the grace period',
    );
    assert.equal(duringGrace.n, 2, 'no immediate count drop on socket loss');

    await waitFor(() => {
      const last = [...watcher.frames].reverse().find((f) => f.type === 'presence');
      return last && last.n === 1 && !last.members.some((m) => m.handle === 'halfopen');
    }, 8000, 'single leave after grace');

    const ns = presenceNs(watcher);
    assert.ok(!ns.includes(0), `never a phantom zero: ${ns}`);
    watcher.close();
  } finally {
    await srv.stop();
  }
});

test('rapid reconnects keep the nickname and never flap the count', async () => {
  const srv = await startServer();
  try {
    const sid = `rapid${randomBytes(6).toString('hex')}`;
    const url = (nick) =>
      `ws://127.0.0.1:${srv.mainPort}/ws?room=lobby&nick=${nick}&sid=${sid}`;
    const watcher = await wsSession(`ws://127.0.0.1:${srv.mainPort}/ws?room=lobby&nick=watcher`);
    let current = await wsSession(url('rapid-one'));
    assert.equal(current.welcome.handle, 'rapid-one');
    await watcher.waitFor((f) => f.type === 'presence' && f.n === 2, 'both present');

    for (let i = 0; i < 5; i += 1) {
      current.close();
      // Often reconnects before the old socket's close is even processed.
      current = await wsSession(url('rapid-one'));
      assert.equal(current.welcome.handle, 'rapid-one', 'nickname kept across reconnect');
      assert.ok(
        ['resumed', 'ok'].includes(current.welcome.nickStatus),
        `own nick must never be "taken", got ${current.welcome.nickStatus}`,
      );
    }

    await new Promise((r) => setTimeout(r, 800)); // let any stale grace timers fire
    const ns = afterFirst(presenceNs(watcher), 2);
    assert.ok(ns.every((n) => n === 2), `presence never dipped: ${presenceNs(watcher)}`);
    current.close();
    watcher.close();
  } finally {
    await srv.stop();
  }
});

test('5 clients with random drops keep a stable count and identity', async () => {
  const srv = await startServer();
  try {
    const base = `ws://127.0.0.1:${srv.mainPort}/ws?room=lobby`;
    const watcher = await wsSession(`${base}&nick=watcher`);
    const clients = [];
    for (let i = 0; i < 5; i += 1) {
      const c = { sid: `drop${i}${randomBytes(5).toString('hex')}`, nick: `user-${i}` };
      c.session = await wsSession(`${base}&nick=${c.nick}&sid=${c.sid}`);
      clients.push(c);
    }
    await watcher.waitFor((f) => f.type === 'presence' && f.n === 6, 'all six present');

    for (const index of [1, 3, 4]) {
      const c = clients[index];
      c.session.close();
      await new Promise((r) => setTimeout(r, 80 + Math.random() * 250));
      c.session = await wsSession(`${base}&nick=${c.nick}&sid=${c.sid}`);
      assert.equal(c.session.welcome.handle, c.nick, 'nickname retained');
    }

    await new Promise((r) => setTimeout(r, 1200));
    const last = [...watcher.frames].reverse().find((f) => f.type === 'presence');
    assert.equal(last.n, 6);
    const ns = afterFirst(presenceNs(watcher), 6);
    assert.ok(ns.every((n) => n === 6), `count never dipped during drops: ${presenceNs(watcher)}`);

    clients.forEach((c) => c.session.close());
    watcher.close();
  } finally {
    await srv.stop();
  }
});

test('same session id in a second tab takes over; the first is told opened elsewhere', async () => {
  const srv = await startServer();
  try {
    const sid = `tabs${randomBytes(6).toString('hex')}`;
    const url = `ws://127.0.0.1:${srv.mainPort}/ws?room=lobby&nick=tabs-user&sid=${sid}`;
    const first = await wsSession(url);
    assert.equal(first.welcome.handle, 'tabs-user');
    const second = await wsSession(url);

    await first.waitFor((f) => f.type === 'replaced', 'replaced notice');
    await first.expectClosed();
    assert.equal(first.closeCode, 4001, 'first tab closed as opened elsewhere');

    assert.equal(second.welcome.handle, 'tabs-user', 'second tab inherits the nickname');
    assert.equal(second.welcome.resumed, true);
    assert.equal(second.welcome.nickStatus, 'resumed');

    const last = [...second.frames].reverse().find((f) => f.type === 'presence');
    assert.ok(!last || last.n === 1, 'takeover does not change the count');
    second.close();
  } finally {
    await srv.stop();
  }
});

test('idle stability: heartbeats keep 3 clients connected with no phantom changes', async () => {
  const IDLE_MS = Number(process.env.UMBRA_IDLE_MS || 120_000);
  const srv = await startServer(); // real default ping/grace timings
  const sessions = [];
  try {
    const base = `ws://127.0.0.1:${srv.mainPort}/ws?room=lobby`;
    for (let i = 0; i < 3; i += 1) {
      sessions.push(await wsSession(`${base}&nick=idle-${i}`));
    }
    await sessions[0].waitFor((f) => f.type === 'presence' && f.n === 3, 'three present');

    await new Promise((r) => setTimeout(r, IDLE_MS));

    for (const s of sessions) {
      assert.equal(s.ws.readyState, WebSocket.OPEN, 'socket survives idling (heartbeats)');
    }
    const last = [...sessions[0].frames].reverse().find((f) => f.type === 'presence');
    assert.equal(last.n, 3);
    const ns = afterFirst(presenceNs(sessions[0]), 3);
    assert.ok(ns.every((n) => n === 3), `no phantom count changes: ${presenceNs(sessions[0])}`);
  } finally {
    for (const s of sessions) s.close();
    await srv.stop();
  }
});
