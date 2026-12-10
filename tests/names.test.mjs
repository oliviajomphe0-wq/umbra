import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as netServer } from 'node:net';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { scryptSync, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SessionClient } from '../tools/session-runner/client.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_ONION = `${'a'.repeat(56)}.onion`;
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const TAKEN_TEXT = 'That name is taken. Pick another.';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let cidCounter = 0;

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
      UMBRA_MOD_DELAY_MS: '10',
      UMBRA_STATION_SEED_FILE: path.join(mkdtempSync(path.join(os.tmpdir(), 'umbra-names-seed-')), 'station-seed'),
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs = (logs + d).slice(-12000); });
  child.stderr.on('data', (d) => { logs = (logs + d).slice(-12000); });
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
    await Promise.race([new Promise((r) => child.once('exit', r)), sleep(3000)]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  return {
    base: `http://127.0.0.1:${mainPort}`,
    getLogs: () => logs,
    stop,
    async health() {
      return (await fetch(`http://127.0.0.1:${healthPort}/health`)).json();
    },
  };
}

function client(base, slug = 'lobby') {
  const jar = new Map();
  async function req(pathname, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (jar.size && !headers.cookie) {
      headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    const res = await fetch(base + pathname, { redirect: 'manual', ...opts, headers });
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    for (const cookie of setCookies) {
      const pair = cookie.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) jar.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
    return res;
  }
  const json = async (res) => res.json().catch(() => ({}));
  return {
    jar,
    req,
    async page(pathname = `/r/${slug}`) {
      const res = await req(pathname);
      return { status: res.status, html: await res.text() };
    },
    async claim(nick) {
      const res = await req(`/r/${slug}/nick`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nick }),
      });
      return { status: res.status, data: await json(res) };
    },
    async claimForm(nick) {
      return req(`/r/${slug}/nick`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ nick }),
      });
    },
    async poll(qs = '') {
      const res = await req(`/r/${slug}/poll?since=0&v=-1${qs}`);
      return { status: res.status, data: await json(res) };
    },
    async send(text) {
      cidCounter += 1;
      const res = await req(`/r/${slug}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cid: `cid${cidCounter}`, m: { p: text } }),
      });
      return { status: res.status, data: await json(res) };
    },
    async leave() {
      const res = await req(`/r/${slug}/leave`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sid: jar.get('umbra_sid') || undefined }),
      });
      return { status: res.status, data: await json(res) };
    },
    async login(password) {
      const res = await req('/mod/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password, room: slug, sid: jar.get('umbra_sid') || undefined }),
      });
      return { status: res.status, data: await json(res) };
    },
  };
}

function writePasswordFile(password, file) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  writeFileSync(file, `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}\n`, { mode: 0o600 });
  return file;
}

// ---------------------------------------------------------------------------
// Entry flow, uniqueness (exact/case/confusable/reserved/invalid), races
// ---------------------------------------------------------------------------

test('name screen before join: not present, not counted, no join notice until accepted', async () => {
  const srv = await startServer();
  try {
    const a = client(srv.base);
    const b = client(srv.base);
    await a.page(); // name screen (mints a session cookie, claims nothing)
    const screen = await b.page();
    assert.equal(screen.status, 200);
    assert.match(screen.html, /id="name-form"/, 'unnamed visitor sees the name screen');
    assert.match(screen.html, /Choose your name/);
    assert.ok(!screen.html.includes('id="messages"'), 'chat is not shown before joining');

    const solo = await a.poll();
    assert.equal(solo.data.you.handle, null, 'unnamed poll has no handle');
    assert.equal(solo.data.presence.here, 0, 'unnamed visitor is not counted');

    // Observer joins under its own name first (unnamed polls get no history).
    assert.equal((await b.claim('Observer1')).data.ok, true);
    assert.equal((await a.poll()).data.presence.here, 1, 'only the named observer is present');

    assert.equal((await a.claim('Bob')).data.ok, true);
    const joined = await b.poll();
    assert.equal(joined.data.presence.here, 2, 'accepted name appears in presence');
    assert.ok(
      joined.data.messages.some((m) => m.text === 'Bob joined'),
      'join notice sent on acceptance',
    );
    assert.deepEqual(
      joined.data.messages.filter((m) => / joined$/.test(m.text)).map((m) => m.text).sort(),
      ['Bob joined', 'Observer1 joined'],
      'no join notice for the unnamed visitor period',
    );

    // Duplicates: exact, case variant, confusable skeletons — same shape.
    for (const attempt of ['Bob', 'bob', 'BOB', 'b0b', 'B_ob', 'b-ob']) {
      const res = await b.claim(attempt);
      assert.equal(res.data.ok, false, attempt);
      assert.equal(res.data.error, 'taken', `${attempt} rejected with the generic error`);
    }
    // Reserved + look-alikes and invalid shapes: identical generic shape.
    for (const attempt of ['admin', 'Administrator', 'moderator', 'mod', 'adm1n', 'm0d', 'root', 'x', 'has space', 'two words', 'emoji😀', '']) {
      const res = await b.claim(attempt);
      assert.equal(res.data.ok, false, JSON.stringify(attempt));
      assert.equal(res.data.error, 'taken', `${JSON.stringify(attempt)} uses the generic error`);
    }
    // Surrounding whitespace is trimmed before validation.
    assert.equal((await b.claim('  Bobby  ')).data.handle, 'Bobby');
  } finally {
    await srv.stop();
  }
});

test('20 simultaneous claims of one name yield exactly one winner', async () => {
  const srv = await startServer();
  try {
    const clients = Array.from({ length: 20 }, () => client(srv.base));
    for (const c of clients) await c.page(); // mint a distinct session each
    const results = await Promise.all(clients.map((c) => c.claim('RaceName')));
    const winners = results.filter((r) => r.data.ok);
    assert.equal(winners.length, 1, `exactly one winner (got ${winners.length})`);
    for (const r of results) {
      if (!r.data.ok) assert.equal(r.data.error, 'taken');
    }
  } finally {
    await srv.stop();
  }
});

test('reload keeps the accepted name; session color is stable per session', async () => {
  const srv = await startServer();
  try {
    const a = client(srv.base);
    await a.page();
    const claimed = await a.claim('StableColor');
    assert.equal(claimed.data.ok, true);
    const color = claimed.data.color;
    assert.ok(Number.isInteger(color));

    const again = await a.page();
    assert.ok(!again.html.includes('id="name-form"'), 'reload does not ask again');
    assert.match(again.html, /StableColor/);

    const p1 = await a.poll();
    const p2 = await a.poll();
    assert.equal(p1.data.you.handle, 'StableColor');
    assert.equal(p1.data.you.color, color, 'color stable across polls');
    assert.equal(p2.data.you.color, color);

    await a.send('color check');
    const b = client(srv.base);
    await b.claim('OtherOne');
    const seen = await b.poll();
    const msg = seen.data.messages.find((m) => m.text === 'color check');
    assert.equal(msg.handle, 'StableColor', 'past messages keep the name they were sent with');
    assert.equal(msg.color, color, 'past messages keep the sender color');
  } finally {
    await srv.stop();
  }
});

test('change name: notice line, old name freed immediately, 5-minute cooldown', async () => {
  // NOTICE_MIN_MS=1 so the rename line is observable right after the join
  // line (the default 30s per-person limiter would suppress it).
  const srv = await startServer({ UMBRA_NOTICE_MIN_MS: '1' });
  try {
    const a = client(srv.base);
    const b = client(srv.base);
    await a.page();
    await b.page();
    assert.equal((await b.claim('Watcher1')).data.ok, true, 'observer joins under its own name');
    assert.equal((await a.claim('FirstName')).data.ok, true);
    assert.equal((await a.claim('SecondName')).data.ok, true, 'first change allowed immediately');
    const seen = await b.poll();
    assert.ok(
      seen.data.messages.some((m) => m.text === 'FirstName is now SecondName'),
      'rename system line posted',
    );
    const blocked = await a.claim('ThirdName');
    assert.equal(blocked.data.ok, false, 'second change inside cooldown rejected');
    assert.equal(blocked.data.error, 'taken');
    assert.equal((await b.claim('FirstName')).data.ok, true, 'old name released immediately');
  } finally {
    await srv.stop();
  }
});

test('name released after leave grace and after abandonment, then takeable', async () => {
  const srv = await startServer({
    UMBRA_LEAVE_GRACE_MS: '300',
    UMBRA_SWEEP_MS: '50',
    UMBRA_ABANDON_MS: '1500',
  });
  try {
    const a = client(srv.base);
    await a.page();
    assert.equal((await a.claim('LeaverOne')).data.ok, true);
    await a.leave();
    const during = client(srv.base);
    await during.page();
    assert.equal((await during.claim('leaverone')).data.ok, false, 'still held during leave grace');
    await sleep(450);
    assert.equal((await during.claim('leaverone')).data.ok, true, 'released after grace; case variant takeable');

    const c = client(srv.base);
    await c.page();
    assert.equal((await c.claim('GoneSoon')).data.ok, true);
    await c.poll('&vis=0&act=1');
    await sleep(1900);
    const d = client(srv.base);
    await d.page();
    assert.equal((await d.claim('gonesoon')).data.ok, true, 'released after abandonment');
  } finally {
    await srv.stop();
  }
});

test('no-JS flow: form claim, generic error text, room after acceptance', async () => {
  const srv = await startServer();
  try {
    const a = client(srv.base);
    const screen = await a.page();
    assert.match(screen.html, /<form id="name-form" method="post"/, 'plain form post path');

    const ok = await a.claimForm('FormUser');
    assert.equal(ok.status, 303);
    assert.match(ok.headers.get('location') || '', /\/r\/lobby$/);
    await ok.text();
    const room = await a.page();
    assert.ok(!room.html.includes('id="name-form"'), 'accepted: room shown, no screen');
    assert.match(room.html, /FormUser/);

    const b = client(srv.base);
    const bad = await b.claimForm('formuser');
    assert.equal(bad.status, 303);
    assert.match(bad.headers.get('location') || '', /nameError=taken/);
    await bad.text();
    const again = await b.page('/r/lobby?nameError=taken');
    assert.match(again.html, /That name is taken\. Pick another\./, 'exact generic error text');
    assert.ok(again.html.includes('id="name-form"'), 'still on the name screen');
  } finally {
    await srv.stop();
  }
});

test('random suggestion prefills the field without joining', async () => {
  const srv = await startServer();
  try {
    const a = client(srv.base);
    const res = await a.page('/r/lobby?random=1');
    assert.ok(res.html.includes('id="name-form"'), 'random request still shows the screen');
    const match = res.html.match(/id="name-input"[^>]*value="([^"]+)"/) || res.html.match(/value="([^"]+)"[^>]*id="name-input"/);
    assert.ok(match && match[1].length >= 3, 'field prefilled with a suggestion');
    const health = await srv.health();
    assert.equal(health.presence.here, 0, 'suggestion alone joins nobody');
  } finally {
    await srv.stop();
  }
});

test('private rooms use the same entry flow and rules', async () => {
  const srv = await startServer();
  try {
    const slug = randomSlug();
    const created = await fetch(`${srv.base}/api/rooms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug }),
    });
    assert.equal(created.status, 201);
    await created.text();

    const a = client(srv.base, slug);
    const screen = await a.page();
    assert.ok(screen.html.includes('id="name-form"'), 'private room opens on the name screen');
    assert.equal((await a.claim('PrivateOne')).data.ok, true);
    const room = await a.page();
    assert.match(room.html, /PrivateOne/);

    const b = client(srv.base, slug);
    await b.page();
    const dup = await b.claim('privateone');
    assert.equal(dup.data.ok, false);
    assert.equal(dup.data.error, 'taken');
  } finally {
    await srv.stop();
  }
});

test('moderator badge follows the chosen name; mods have no name claim', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'umbra-names-mod-'));
  const adminFile = path.join(dir, 'admin-password-hash');
  const modFile = path.join(dir, 'mod-password-hash');
  writePasswordFile('owner-admin-password-123', adminFile);
  writePasswordFile('correct-horse-battery-staple-99', modFile);
  const srv = await startServer({
    UMBRA_ADMIN_PASSWORD_FILE: adminFile,
    UMBRA_MOD_PASSWORD_FILE: modFile,
  });
  try {
    const a = client(srv.base);
    await a.page();
    assert.equal((await a.claim('HelperOne')).data.ok, true);
    const login = await a.login('correct-horse-battery-staple-99');
    assert.equal(login.data.role, 'mod');
    const poll = await a.poll();
    assert.equal(poll.data.you.handle, 'HelperOne');
    assert.equal(poll.data.you.role, 'mod');
    const member = poll.data.presence.members.find((m) => m.handle === 'HelperOne');
    assert.equal(member.role, 'mod', 'badge sits next to the chosen name');

    const b = client(srv.base);
    await b.page();
    assert.equal((await b.claim('moderator')).data.ok, false, 'role names stay reserved even for claiming');
    assert.equal((await b.claim('HelperOne')).data.ok, false, 'mods get no special claim on taken names');
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session runner handles a taken name by picking another', async () => {
  const srv = await startServer();
  try {
    const first = new SessionClient({ baseUrl: srv.base });
    assert.equal(await first.join('TakenName'), 'TakenName');
    const second = new SessionClient({ baseUrl: srv.base });
    const handle = await second.join('TakenName');
    assert.notEqual(handle, 'TakenName', 'runner falls back when its first choice is taken');
    assert.match(handle, /^TakenName-\d+$/);
    const poll = await second.pollOnce();
    assert.equal(poll.you.handle, handle);
  } finally {
    await srv.stop();
  }
});
