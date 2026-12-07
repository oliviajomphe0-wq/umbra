import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as netServer, connect as netConnect } from 'node:net';
import { readFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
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

    const home = await fetch(`${srv.base}/`);
    assert.equal(home.status, 200);

    const torrc = await readFile(path.join(root, 'tor', 'torrc'), 'utf8');
    assert.match(torrc, /HiddenServicePort\s+80\s+app:3000/);
    assert.ok(!torrc.includes('3001'), 'tor must not forward the health port');
    assert.ok(!/health/.test(torrc), 'torrc must not mention health');
  } finally {
    await srv.stop();
  }
});

// ---------------------------------------------------------------------------
// (a) TTL expiry (+ UNENCRYPTED markers on the no-JS path)
// ---------------------------------------------------------------------------
test('messages expire after TTL and plaintext is marked UNENCRYPTED', async () => {
  const srv = await startServer({
    UMBRA_TTL_MS: '500',
    UMBRA_SWEEP_MS: '100',
    UMBRA_ROOM_IDLE_MS: '500',
  });
  try {
    const slug = randomSlug();
    assert.equal((await createRoom(srv.base, slug)).status, 201);

    const emptyPage = await (await fetch(`${srv.base}/r/${slug}`)).text();
    assert.match(emptyPage, /id="unencrypted-pill"[^>]*>UNENCRYPTED</);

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
    const markers = page.split('UNENCRYPTED').length - 1;
    assert.ok(markers >= 2, `expected header + per-message markers, found ${markers}`);

    await waitFor(async () => {
      const res = await fetch(`${srv.base}/r/${slug}`);
      return res.status === 404;
    }, 8000, 'room to expire after TTL');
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
    const slug = randomSlug();
    assert.equal((await createRoom(srv.base, slug)).status, 201);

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
    assert.match(appJs, /new WebSocket\(`[^`]*\/ws\?room=/);
    assert.ok(!/new WebSocket\(`[^`]*#k=/.test(appJs), 'key must not be in the WS URL');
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
