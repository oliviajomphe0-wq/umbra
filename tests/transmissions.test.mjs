import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as netServer } from 'node:net';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, statSync, mkdirSync } from 'node:fs';
import { scryptSync, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadOrCreateSeed,
  scheduleForDate,
  encodeSentence,
  decodeGroups,
  loadWrittenTransmissions,
  formatRelative,
} from '../server/station.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_ONION = `${'a'.repeat(56)}.onion`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

function writePasswordFile(password, file) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  writeFileSync(file, `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}\n`, { mode: 0o600 });
  return file;
}

function jarClient(base) {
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
  return {
    jar,
    req,
    async login(password, room = 'lobby') {
      const res = await req('/mod/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password, room, sid: jar.get('umbra_sid') || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      return { status: res.status, data };
    },
  };
}

function seedEnv(dir, fill = 7) {
  const seedFile = path.join(dir, 'station-seed');
  writeFileSync(seedFile, Buffer.alloc(32, fill));
  return seedFile;
}

function writtenEnv(dir, items) {
  const txDir = path.join(dir, 'transmissions');
  mkdirSync(txDir, { recursive: true });
  for (const [name, text] of Object.entries(items)) writeFileSync(path.join(txDir, name), text);
  return txDir;
}

function writtenText({ datetime, codename, note = null, groups }) {
  const head = ['---', `datetime: ${datetime}`, `codename: ${codename}`];
  if (note) head.push(`note: ${note}`);
  head.push('---', '');
  return head.join('\n') + groups.join(' ') + '\n';
}

// ---------------------------------------------------------------------------
// Seed handling
// ---------------------------------------------------------------------------

test('seed: created once at 0600 with 32 bytes, never overwritten; invalid seed left untouched', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'umbra-seed-'));
  try {
    const seedPath = path.join(dir, 'nested', 'station-seed');
    const first = loadOrCreateSeed(seedPath);
    const onDisk = readFileSync(seedPath);
    assert.equal(onDisk.length, 32, 'seed file holds 32 bytes');
    assert.equal(statSync(seedPath).mode & 0o777, 0o600, 'seed file mode is 0600');
    const second = loadOrCreateSeed(seedPath);
    assert.deepEqual(second, first, 'same seed file gives the same key after “restart”');
    assert.deepEqual(readFileSync(seedPath), onDisk, 'existing seed never overwritten');

    const badPath = path.join(dir, 'bad-seed');
    writeFileSync(badPath, Buffer.from('abc'));
    const badKey = loadOrCreateSeed(badPath);
    assert.equal(badKey.length, 32, 'bad seed still yields a usable key without crashing');
    assert.deepEqual(readFileSync(badPath), Buffer.from('abc'), 'bad seed file left exactly as found');
    assert.equal(scheduleForDate(badKey, '2026-12-10').length >= 1, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('schedule: deterministic per seed/date, differs across seeds, 1-3 irregular times', () => {
  const a = loadOrCreateSeed(seedEnv(mkdtempSync(path.join(os.tmpdir(), 'umbra-seed-a-')), 7));
  const b = loadOrCreateSeed(seedEnv(mkdtempSync(path.join(os.tmpdir(), 'umbra-seed-b-')), 9));
  const day = '2026-12-10';
  const a1 = scheduleForDate(a, day);
  const a2 = scheduleForDate(a, day);
  assert.deepEqual(a1, a2, 'same seed gives the same schedule and noise');
  assert.notDeepEqual(a1, scheduleForDate(b, day), 'different seeds give different schedules');
  assert.ok(a1.length >= 1 && a1.length <= 3, `1-3 transmissions per day (got ${a1.length})`);
  const stamps = a1.map((t) => t.timestamp);
  assert.deepEqual(stamps, [...stamps].sort((x, y) => x - y), 'times sorted');
  for (const t of a1) {
    assert.equal(new Date(t.timestamp).toISOString().slice(0, 10), day, 'timestamp inside the UTC day');
    assert.match(t.codename, /^[A-Z]{2} \d{3}$/);
    assert.ok(t.groups.length >= 5 && t.groups.length <= 10);
    for (const g of t.groups) assert.match(g, /^\d{5}$/);
  }
  assert.notDeepEqual(scheduleForDate(a, '2026-12-11'), a1, 'different days differ');
});

// ---------------------------------------------------------------------------
// Puzzle encoding
// ---------------------------------------------------------------------------

test('encode then decode returns the sentence; wrong keys give gibberish, never an error', () => {
  const sentence = 'meet at the old pier at dawn ☁';
  const key = 'violet-lantern-key-42';
  const groups = encodeSentence(sentence, key);
  for (const g of groups) assert.match(g, /^\d{5}$/);
  assert.equal(decodeGroups(groups, key), sentence);
  const wrong = decodeGroups(groups, 'wrong-key-99');
  assert.notEqual(wrong, sentence, 'wrong key does not reveal the sentence');
  assert.equal(typeof wrong, 'string');
  assert.equal(decodeGroups(groups, ''), decodeGroups(groups, ''), 'empty key is deterministic gibberish, not an error');
  assert.equal(encodeSentence('', key).length >= 1, true);
});

test('authoring script writes a file the server loader can decode with the right key only', () => {
  const home = mkdtempSync(path.join(os.tmpdir(), 'umbra-author-'));
  try {
    const sentence = 'meet at the old pier at dawn';
    const key = 'violet-lantern-key-42';
    const res = spawnSync('bash', ['scripts/new-transmission.sh'], {
      cwd: root,
      env: { ...process.env, HOME: home },
      input: `${sentence}\n${key}\nQUIET HARBOR\nbring the map\n\n`,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.ok(!res.stdout.includes(key), 'key never printed');
    assert.match(res.stdout, /(\d{5} )+\d{5}/, 'script prints the digit groups');
    const dir = path.join(home, '.umbra', 'transmissions');
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    const items = loadWrittenTransmissions(dir);
    assert.equal(items.length, 1);
    assert.equal(items[0].codename, 'QUIET HARBOR');
    assert.equal(items[0].note, 'bring the map');
    assert.equal(decodeGroups(items[0].groups, key), sentence);
    assert.notEqual(decodeGroups(items[0].groups, 'nope'), sentence);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Written transmissions outside the repo: broken files skipped, app boots
// ---------------------------------------------------------------------------

test('written loader skips broken files with a logged reason and keeps valid ones', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'umbra-written-'));
  try {
    const groups = encodeSentence('hello there', 'k');
    writeFileSync(
      path.join(dir, 'good-one.txt'),
      writtenText({ datetime: '2026-12-10T10:00:00Z', codename: 'GOOD ONE', groups }),
    );
    writeFileSync(
      path.join(dir, 'bad-groups.txt'),
      writtenText({ datetime: '2026-12-10T11:00:00Z', codename: 'BAD', groups: ['1234'] }),
    );
    writeFileSync(
      path.join(dir, 'bad-date.txt'),
      writtenText({ datetime: 'not-a-date', codename: 'BAD DATE', groups }),
    );
    const errors = [];
    const origError = console.error;
    console.error = (...args) => errors.push(args.join(' '));
    let items;
    try {
      items = loadWrittenTransmissions(dir);
    } finally {
      console.error = origError;
    }
    assert.equal(items.length, 1);
    assert.equal(items[0].id, 'good-one');
    const logText = errors.join('\n');
    assert.match(logText, /bad-groups\.txt: groups:/);
    assert.match(logText, /bad-date\.txt: datetime:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('relative time formatting is server-side and coarse', () => {
  const now = Date.parse('2026-12-10T12:00:00Z');
  assert.match(formatRelative(now - 30_000, now), /just now/);
  assert.equal(formatRelative(now - 3 * 3600_000, now), '3 h ago');
  assert.equal(formatRelative(now - 26 * 3600_000, now), '1 d ago');
});

// ---------------------------------------------------------------------------
// HTTP: station page, decode box, global rate limit, admin reload, no session
// ---------------------------------------------------------------------------

test('transmissions page, decode right/wrong key, no cookie/session/presence', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'umbra-station-'));
  const seedFile = seedEnv(dir, 7);
  const when = new Date(Date.now() - 3600_000).toISOString().replace(/\.\d+Z$/, 'Z');
  const txDir = writtenEnv(dir, {
    'test-lamp.txt': writtenText({
      datetime: when,
      codename: 'TESTLAMP',
      note: 'a written test',
      groups: encodeSentence('meet at dawn', 'violet-key-42'),
    }),
  });
  const srv = await startServer({
    UMBRA_STATION_SEED_FILE: seedFile,
    UMBRA_TRANSMISSIONS_DIR: txDir,
  });
  try {
    const home = await fetch(`${srv.base}/`);
    const homeHtml = await home.text();
    assert.match(homeHtml, /href="\/transmissions"/, 'landing has Transmissions card');
    assert.match(homeHtml, /Numbers, noise, and the occasional message\. Next: unknown\./);

    const res = await fetch(`${srv.base}/transmissions`);
    const html = await res.text();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('set-cookie'), null, 'transmissions sets no cookie');
    assert.match(html, /next: unknown/);
    assert.match(html, /name="robots" content="noindex"/);
    assert.match(html, /TESTLAMP/, 'written transmission appears (latest)');
    assert.match(html, /a written test/);
    assert.match(html, /1 h ago/, 'server-rendered relative time');
    assert.match(html, /archive/i);
    assert.match(html, /name="key"/, 'decode box present');
    assert.ok(!html.includes('violet-key-42'), 'key never in page');

    const decode = async (key) => {
      const t0 = Date.now();
      const r = await fetch(`${srv.base}/transmissions/test-lamp/decode`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ key }),
      });
      const text = await r.text();
      return { status: r.status, text, ms: Date.now() - t0, headers: r.headers };
    };

    const right = await decode('violet-key-42');
    assert.equal(right.status, 200);
    assert.match(right.text, /meet at dawn/, 'right key decodes the sentence');
    assert.ok(!right.text.includes('violet-key-42'), 'key never echoed in response');
    assert.equal(right.headers.get('set-cookie'), null);

    const wrong = await decode('wrong-key-99');
    assert.equal(wrong.status, 200, 'wrong key is not an error');
    assert.ok(!wrong.text.includes('meet at dawn'), 'wrong key does not reveal the sentence');
    assert.match(wrong.text, /Decoded/, 'wrong key gets the same response shape');
    assert.ok(!wrong.text.includes('wrong-key-99'), 'wrong key never echoed');

    assert.ok(right.ms >= 180 && wrong.ms >= 180, `both decodes pay the constant delay (${right.ms}ms/${wrong.ms}ms)`);
    assert.ok(Math.abs(right.ms - wrong.ms) < 600, 'right/wrong timing in same class');

    const missing = await fetch(`${srv.base}/transmissions/no-such-id/decode`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ key: 'whatever' }),
    });
    assert.equal(missing.status, 404);
    await missing.text();

    const health = await srv.health();
    assert.equal(health.sessions, 0, 'station visits minted no session');
    assert.deepEqual(health.presence, { here: 0, away: 0 }, 'no presence created');
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('decode rate limit is global across visitors', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'umbra-station-rate-'));
  const seedFile = seedEnv(dir, 3);
  const txDir = writtenEnv(dir, {
    'one-time.txt': writtenText({
      datetime: new Date(Date.now() - 7200_000).toISOString().replace(/\.\d+Z$/, 'Z'),
      codename: 'ONETIME',
      groups: encodeSentence('secret words', 'right-key'),
    }),
  });
  const srv = await startServer({
    UMBRA_STATION_SEED_FILE: seedFile,
    UMBRA_TRANSMISSIONS_DIR: txDir,
  });
  try {
    let saw429 = false;
    for (let i = 0; i < 16 && !saw429; i++) {
      const r = await fetch(`${srv.base}/transmissions/one-time/decode`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ key: `guess-${i}` }),
      });
      if (r.status === 429) saw429 = true;
      await r.text();
    }
    assert.ok(saw429, 'global decode rate limit eventually returns 429');

    // A “different visitor” (fresh cookieless client) is still limited:
    // over Tor everyone shares the same apparent origin.
    const again = await fetch(`${srv.base}/transmissions/one-time/decode`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ key: 'right-key' }),
    });
    assert.equal(again.status, 429, 'limit is instance-global, not per-client');
    const body = await again.text();
    assert.ok(!body.includes('right-key'), 'key never echoed even when limited');
    assert.ok(!body.includes('secret words'), 'limited attempt does not decode');
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('admin reload picks up written files without restart; broken files are skipped', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'umbra-station-reload-'));
  const pwDir = mkdtempSync(path.join(os.tmpdir(), 'umbra-station-pw-'));
  const adminFile = path.join(pwDir, 'admin-password-hash');
  const modFile = path.join(pwDir, 'mod-password-hash');
  writePasswordFile('owner-admin-password-123', adminFile);
  writePasswordFile('correct-horse-battery-staple-99', modFile);
  const seedFile = seedEnv(dir, 5);
  const txDir = writtenEnv(dir, {});
  const srv = await startServer({
    UMBRA_STATION_SEED_FILE: seedFile,
    UMBRA_TRANSMISSIONS_DIR: txDir,
    UMBRA_ADMIN_PASSWORD_FILE: adminFile,
    UMBRA_MOD_PASSWORD_FILE: modFile,
  });
  try {
    const writeValid = () => writeFileSync(path.join(txDir, 'reload-test.txt'), writtenText({
      datetime: new Date(Date.now() - 1800_000).toISOString().replace(/\.\d+Z$/, 'Z'),
      codename: 'RELOADTEST',
      groups: encodeSentence('after reload', 'k'),
    }));
    writeValid();

    const anon = await fetch(`${srv.base}/transmissions/reload`, { method: 'POST', redirect: 'manual' });
    assert.equal(anon.status, 403, 'unauthenticated reload refused');
    await anon.text();

    const before = await (await fetch(`${srv.base}/transmissions`)).text();
    assert.ok(!before.includes('RELOADTEST'), 'new file not live before reload');

    const mod = jarClient(srv.base);
    await mod.req('/r/lobby');
    assert.equal((await mod.login('correct-horse-battery-staple-99')).data.role, 'mod');
    const modReload = await mod.req('/transmissions/reload', { method: 'POST' });
    assert.equal(modReload.status, 403, 'mod cannot reload station content');
    await modReload.text();

    const admin = jarClient(srv.base);
    await admin.req('/r/lobby');
    assert.equal((await admin.login('owner-admin-password-123')).data.role, 'admin');
    const reloaded = await admin.req('/transmissions/reload', { method: 'POST' });
    assert.equal(reloaded.status, 303, 'admin reload redirects on success');
    const after = await (await fetch(`${srv.base}/transmissions`)).text();
    assert.match(after, /RELOADTEST/, 'written transmission live after reload, no restart');

    writeFileSync(path.join(txDir, 'broken-one.txt'), writtenText({
      datetime: 'not-a-date',
      codename: 'BROKEN',
      groups: ['12345'],
    }));
    const again = await admin.req('/transmissions/reload', { method: 'POST' });
    assert.equal(again.status, 303, 'reload with a broken file still succeeds (file skipped)');
    const still = await (await fetch(`${srv.base}/transmissions`)).text();
    assert.match(still, /RELOADTEST/, 'valid content survives reload with broken sibling');
    assert.ok(!still.includes('BROKEN'), 'broken file not rendered');
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(pwDir, { recursive: true, force: true });
  }
});
