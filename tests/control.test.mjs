import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, scryptSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_ONION = `${'a'.repeat(56)}.onion`;
const DASHBOARD_PASSWORD = 'dashboard-password-42';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function writeHashFile(password, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  fs.writeFileSync(file, `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}\n`, { mode: 0o600 });
}

async function setupEnv({ umbraHomeMode = 'absolute' } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'umbra-control-'));
  const home = path.join(tmp, 'home');
  const dataDir = path.join(home, '.umbra'); // UMBRA_HOME = the data dir itself
  const runDir = path.join(dataDir, 'run');
  const hiddenDir = path.join(dataDir, 'tor');
  const binDir = path.join(tmp, 'bin');
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(hiddenDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const torrc = path.join(dataDir, 'torrc');
  fs.writeFileSync(
    torrc,
    `SocksPort 127.0.0.1:9050\nIsolateSOCKSAuth 1\nHiddenServiceDir ${hiddenDir}\nHiddenServiceVersion 3\nHiddenServicePort 80 127.0.0.1:3000\n`,
  );
  const secretFile = path.join(hiddenDir, 'hs_ed25519_secret_key');
  fs.writeFileSync(secretFile, 'FAKESECRETKEYMATERIAL-UNTOUCHED\n', { mode: 0o600 });

  const fakeTor = path.join(binDir, 'tor');
  fs.writeFileSync(
    fakeTor,
    `#!/bin/sh\nTORRC=""\nwhile [ $# -gt 0 ]; do case "$1" in -f) TORRC="$2"; shift 2;; *) shift;; esac; done\nDIR=$(awk '/HiddenServiceDir/{print $2}' "$TORRC")\nmkdir -p "$DIR"\nprintf '${FAKE_ONION}\\n' > "$DIR/hostname"\nexec sleep 100000\n`,
    { mode: 0o755 },
  );

  const passwordFile = path.join(dataDir, 'dashboard-password-hash');
  writeHashFile(DASHBOARD_PASSWORD, passwordFile);

  const controlPort = await freePort();
  const appPort = await freePort();
  const healthPort = await freePort();
  const env = {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    UMBRA_HOME: umbraHomeMode === 'tilde' ? '~/.umbra' : umbraHomeMode === 'unset' ? '' : dataDir,
    HOME: home,
    UMBRA_CONTROL_PORT: String(controlPort),
    UMBRA_APP_PORT: String(appPort),
    UMBRA_APP_HEALTH_PORT: String(healthPort),
    UMBRA_DASHBOARD_PASSWORD_FILE: passwordFile,
    UMBRA_TORRC: torrc,
    UMBRA_MOD_CLEAR_FILE: path.join(home, '.umbra', 'mod-lockout-clear'),
    UMBRA_CONTROL_DELAY_MS: '20',
  };
  if (umbraHomeMode === 'unset') delete env.UMBRA_HOME;
  return { tmp, home, dataDir, runDir, hiddenDir, secretFile, torrc, controlPort, appPort, healthPort, env };
}

async function startControl(setup) {
  const child = spawn(process.execPath, [path.join(root, 'tools', 'control', 'server.mjs')], {
    cwd: root,
    env: setup.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const base = `http://127.0.0.1:${setup.controlPort}`;
  const deadline = Date.now() + 15_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`control exited early:\n${logs}`);
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) break;
    } catch { /* not up */ }
    if (Date.now() > deadline) throw new Error(`control did not start:\n${logs}`);
    await sleep(100);
  }
  async function stop() {
    if (child.exitCode !== null) return;
    child.kill('SIGTERM');
    await Promise.race([
      new Promise((r) => child.once('exit', r)),
      sleep(4000),
    ]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  return { child, base, stop, getLogs: () => logs };
}

function rawRequest(port, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try { data = JSON.parse(text); } catch { /* html */ }
        resolve({ status: res.statusCode, headers: res.headers, text, data });
      });
    });
    req.on('error', reject);
    if (body !== null) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

async function login(control, setup) {
  const res = await rawRequest(setup.controlPort, {
    method: 'POST',
    path: '/api/login',
    headers: {
      'content-type': 'application/json',
      origin: control.base,
    },
    body: { password: DASHBOARD_PASSWORD },
  });
  return res;
}

function authed(control, setup, cookie, csrf) {
  const origin = control.base;
  return {
    get: (p) => rawRequest(setup.controlPort, { path: p, headers: { cookie, origin } }),
    post: (p, body = {}) =>
      rawRequest(setup.controlPort, {
        method: 'POST',
        path: p,
        headers: { cookie, origin, 'content-type': 'application/json', 'x-csrf-token': csrf },
        body,
      }),
  };
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${label}`);
    await sleep(200);
  }
}

test('control binds loopback only and enforces Host/Origin/auth/CSRF/backoff', async () => {
  const setup = await setupEnv();
  const control = await startControl(setup);
  try {
    // No auth: state is locked down.
    const unauth = await rawRequest(setup.controlPort, { path: '/api/state' });
    assert.equal(unauth.status, 401);

    // Host allowlist (DNS-rebinding shape).
    const badHost = await rawRequest(setup.controlPort, {
      path: '/api/state',
      headers: { host: 'evil.example' },
    });
    assert.equal(badHost.status, 403);

    // Origin required on POSTs; wrong origin rejected before any password work.
    const noOrigin = await rawRequest(setup.controlPort, {
      method: 'POST',
      path: '/api/login',
      headers: { 'content-type': 'application/json' },
      body: { password: DASHBOARD_PASSWORD },
    });
    assert.equal(noOrigin.status, 403);
    const badOrigin = await rawRequest(setup.controlPort, {
      method: 'POST',
      path: '/api/login',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: { password: DASHBOARD_PASSWORD },
    });
    assert.equal(badOrigin.status, 403);

    // Five wrong passwords -> lockout; correct password refused while locked.
    for (let i = 0; i < 5; i += 1) {
      const res = await rawRequest(setup.controlPort, {
        method: 'POST',
        path: '/api/login',
        headers: { 'content-type': 'application/json', origin: control.base },
        body: { password: `wrong-password-${i}` },
      });
      assert.equal(res.status, 401);
      assert.equal(res.data.error, 'wrong password');
    }
    const locked = await rawRequest(setup.controlPort, {
      method: 'POST',
      path: '/api/login',
      headers: { 'content-type': 'application/json', origin: control.base },
      body: { password: DASHBOARD_PASSWORD },
    });
    assert.equal(locked.status, 429);
    assert.equal(locked.data.error, 'too many attempts, try later');

    // Local shell clears the lockout via the watched file; login then works.
    fs.writeFileSync(setup.env.UMBRA_MOD_CLEAR_FILE, '');
    const good = await login(control, setup);
    assert.equal(good.status, 200);
    const setCookie = good.headers['set-cookie']?.[0] || '';
    assert.match(setCookie, /^umbra_ctrl=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, /Max-Age=2592000/);
    const cookie = setCookie.split(';')[0];
    const csrf = good.data.csrfToken;
    assert.ok(csrf);

    // CSRF required on mutations (missing and wrong both fail).
    const noCsrf = await rawRequest(setup.controlPort, {
      method: 'POST',
      path: '/api/settings',
      headers: { cookie, origin: control.base, 'content-type': 'application/json' },
      body: { autoRestart: false },
    });
    assert.equal(noCsrf.status, 403);
    const api = authed(control, setup, cookie, csrf);
    const wrongCsrf = await rawRequest(setup.controlPort, {
      method: 'POST',
      path: '/api/settings',
      headers: { cookie, origin: control.base, 'content-type': 'application/json', 'x-csrf-token': 'nope' },
      body: { autoRestart: false },
    });
    assert.equal(wrongCsrf.status, 403);

    const ok = await api.post('/api/settings', { autoRestart: false });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.settings.autoRestart, false);
    await api.post('/api/settings', { autoRestart: true });

    const state = await api.get('/api/state');
    assert.equal(state.status, 200);
    assert.equal(state.data.csrfToken, csrf);
    assert.equal(state.data.server.state, 'stopped');
    assert.equal(state.data.settings.autoStartUmbra, false, 'auto-start Umbra defaults to OFF');
  } finally {
    await control.stop();
  }
});

test('UMBRA_HOME unset/absolute/tilde all resolve to the same data dir the scripts write', async () => {
  for (const umbraHomeMode of ['unset', 'absolute', 'tilde']) {
    const setup = await setupEnv({ umbraHomeMode });
    // No path overrides: torrc/password/run files must be derived from
    // UMBRA_HOME (or $HOME/.umbra) alone — the same places the shell scripts
    // write them (termux-setup.sh torrc, set-dashboard-password.sh hash).
    delete setup.env.UMBRA_TORRC;
    delete setup.env.UMBRA_DASHBOARD_PASSWORD_FILE;
    delete setup.env.UMBRA_MOD_CLEAR_FILE;
    delete setup.env.UMBRA_MOD_PASSWORD_FILE;
    delete setup.env.UMBRA_ADMIN_PASSWORD_FILE;
    // A stray doubled directory from the old bug: warn, never delete.
    const stray = path.join(setup.dataDir, '.umbra');
    fs.mkdirSync(stray, { recursive: true });
    fs.writeFileSync(path.join(stray, 'keep-me.txt'), 'do not delete\n');

    const control = await startControl(setup);
    try {
      const logs = control.getLogs();
      assert.ok(logs.includes(`UMBRA_HOME: ${setup.dataDir}`), `${umbraHomeMode}: resolved UMBRA_HOME logged`);
      assert.ok(logs.includes(`torrc: ${setup.torrc}`), `${umbraHomeMode}: resolved torrc logged`);
      assert.ok(!logs.includes('.umbra/.umbra/torrc'), `${umbraHomeMode}: no doubled .umbra in torrc path`);
      assert.ok(logs.includes('stray directory'), `${umbraHomeMode}: stray dir warning logged`);
      assert.ok(fs.existsSync(path.join(stray, 'keep-me.txt')), `${umbraHomeMode}: stray dir left untouched`);

      // Login proves the dashboard password file was found where the setter writes it.
      const good = await login(control, setup);
      assert.equal(good.status, 200, `${umbraHomeMode}: dashboard login works`);
      const cookie = good.headers['set-cookie'][0].split(';')[0];
      const api = authed(control, setup, cookie, good.data.csrfToken);
      const fresh = await api.get('/api/state');
      assert.equal(fresh.data.settings.autoStartUmbra, false, `${umbraHomeMode}: auto-start defaults off`);

      // Start proves the torrc was found (no path override was given).
      assert.equal((await api.post('/api/server/start')).status, 202);
      await waitFor(async () => {
        const st = await api.get('/api/state');
        return st.data.server.state === 'online';
      }, 20_000, `${umbraHomeMode}: umbra online`);
      assert.ok(fs.existsSync(path.join(setup.runDir, 'umbra-app.pid')), `${umbraHomeMode}: pid files in resolved run dir`);
      assert.equal((await api.post('/api/server/stop')).status, 200);
    } finally {
      await control.stop();
    }
  }
});

test('relative UMBRA_HOME is rejected at startup', async () => {
  const setup = await setupEnv();
  const child = spawn(process.execPath, [path.join(root, 'tools', 'control', 'server.mjs')], {
    cwd: root,
    env: { ...setup.env, UMBRA_HOME: 'relative/path' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const exitCode = await Promise.race([
    new Promise((r) => child.once('exit', (code) => r(code))),
    sleep(10_000).then(() => { child.kill('SIGKILL'); return null; }),
  ]);
  assert.equal(exitCode, 1);
  assert.match(logs, /UMBRA_HOME must be an absolute path or ~\//);
});

test('pre-v2 settings with autoStartUmbra:true migrate to OFF', async () => {
  const setup = await setupEnv();
  fs.mkdirSync(setup.runDir, { recursive: true });
  fs.writeFileSync(
    path.join(setup.runDir, 'control-settings.json'),
    JSON.stringify({ autoRestart: true, keepAwake: true, autoStartUmbra: true }),
  );
  const control = await startControl(setup);
  try {
    const good = await login(control, setup);
    assert.equal(good.status, 200);
    const cookie = good.headers['set-cookie'][0].split(';')[0];
    const api = authed(control, setup, cookie, good.data.csrfToken);
    const state = await api.get('/api/state');
    assert.equal(state.data.settings.autoStartUmbra, false, 'legacy autoStartUmbra:true is migrated off');
  } finally {
    await control.stop();
  }
});

test('failed start explains itself in plain language and the switch can retry', async () => {
  const setup = await setupEnv();
  const torrcContent = fs.readFileSync(setup.torrc, 'utf8');
  fs.unlinkSync(setup.torrc); // Tor not set up yet
  const control = await startControl(setup);
  try {
    const good = await login(control, setup);
    const cookie = good.headers['set-cookie'][0].split(';')[0];
    const api = authed(control, setup, cookie, good.data.csrfToken);
    await api.post('/api/server/start');
    const failed = await api.get('/api/state');
    assert.match(failed.data.server.error || '', /Tor is not set up yet/);
    assert.ok(!/\.onion/.test(failed.data.server.error || ''), 'no raw paths/codes leaked as the reason');
    assert.notEqual(failed.data.server.state, 'online');

    // Retry path: setup writes the torrc, the same switch now starts cleanly.
    fs.writeFileSync(setup.torrc, torrcContent);
    assert.equal((await api.post('/api/server/start')).status, 202);
    await waitFor(async () => {
      const st = await api.get('/api/state');
      return st.data.server.state === 'online';
    }, 20_000, 'umbra online after retry');
    assert.equal((await api.post('/api/server/stop')).status, 200);
  } finally {
    await control.stop();
  }
});

test('runner start payloads are allowlist-validated (no free text reaches spawn)', async () => {
  const setup = await setupEnv();
  const control = await startControl(setup);
  try {
    const good = await login(control, setup);
    const cookie = good.headers['set-cookie'][0].split(';')[0];
    const api = authed(control, setup, cookie, good.data.csrfToken);

    const badPayloads = [
      { sessions: Array.from({ length: 6 }, () => ({ enabled: true, persona: 'chatty' })), scenario: 'mixed', mode: 'direct', durationSec: 300 },
      { sessions: [{ enabled: true, persona: 'chatty; rm -rf /' }], scenario: 'mixed', mode: 'direct', durationSec: 300 },
      { sessions: [{ enabled: true, persona: 'chatty' }], scenario: '../etc/passwd', mode: 'direct', durationSec: 300 },
      { sessions: [{ enabled: true, persona: 'chatty' }], scenario: 'mixed', mode: 'shell', durationSec: 300 },
      { sessions: [{ enabled: true, persona: 'chatty' }], scenario: 'mixed', mode: 'direct', durationSec: 999999 },
      { sessions: [{ enabled: true, persona: 'chatty' }], scenario: 'mixed', mode: 'direct', durationSec: '10m; id' },
    ];
    for (const payload of badPayloads) {
      const res = await api.post('/api/runner/start', payload);
      assert.equal(res.status, 400, JSON.stringify(payload));
    }
    const state = await api.get('/api/state');
    assert.equal(state.data.runner.running, false, 'no fuzzed payload spawned a runner');
  } finally {
    await control.stop();
  }
});

test('end-to-end: stale PID cleanup, start, live runner sessions, auto-restart cap, stop', async () => {
  const setup = await setupEnv();
  // Stale pid files: one dead PID, one live-but-unrelated PID (must not be killed).
  const dead = spawn('sleep', ['30']);
  const deadPid = dead.pid;
  dead.kill('SIGKILL');
  const unrelated = spawn('sleep', ['30']);
  fs.writeFileSync(path.join(setup.runDir, 'umbra-app.pid'), `${deadPid}\n`);
  fs.writeFileSync(path.join(setup.runDir, 'umbra-tor.pid'), `${unrelated.pid}\n`);

  const control = await startControl(setup);
  try {
    assert.ok(!fs.existsSync(path.join(setup.runDir, 'umbra-app.pid')), 'dead stale pid file cleaned at boot');
    assert.ok(!fs.existsSync(path.join(setup.runDir, 'umbra-tor.pid')), 'mismatched stale pid file cleaned at boot');
    assert.equal(unrelated.exitCode, null, 'unrelated process was not killed');

    // Log redaction: tokens/passwords/scrypt material never reach the dashboard.
    fs.appendFileSync(
      path.join(setup.runDir, 'umbra.log'),
      `umbra_sid=supersecretcookievalue password=hunter2hunter2 scrypt$16384$8$1$AAAA$BBBB onion http://${FAKE_ONION}\n`,
    );

    const good = await login(control, setup);
    const cookie = good.headers['set-cookie'][0].split(';')[0];
    const api = authed(control, setup, cookie, good.data.csrfToken);
    await api.post('/api/settings', { autoRestart: true, keepAwake: false });

    const redacted = await api.get('/api/state');
    const logsText = (redacted.data.logs?.umbra || []).join('\n');
    assert.ok(!logsText.includes('supersecretcookievalue'));
    assert.ok(!logsText.includes('hunter2hunter2'));
    assert.ok(!logsText.includes('scrypt$16384'));
    assert.ok(logsText.includes(FAKE_ONION), 'the public onion address stays visible');

    // Start Umbra (app + fake tor) from the dashboard.
    assert.equal((await api.post('/api/server/start')).status, 202);
    await waitFor(async () => {
      const s = await api.get('/api/state');
      return s.data.server.state === 'online';
    }, 20_000, 'umbra online');
    const online = await api.get('/api/state');
    assert.equal(online.data.server.onion, `http://${FAKE_ONION}`);
    assert.ok(fs.existsSync(path.join(setup.runDir, 'umbra-app.pid')));
    assert.ok(fs.existsSync(path.join(setup.runDir, 'umbra-tor.pid')));

    // The main app 404s every control route.
    for (const p of ['/control', '/api/state', '/api/control']) {
      assert.equal((await fetch(`http://127.0.0.1:${setup.appPort}${p}`)).status, 404, p);
    }

    // Start a 3-session direct test; close + reopen one session live.
    const started = await api.post('/api/runner/start', {
      sessions: [
        { enabled: true, persona: 'chatty' },
        { enabled: true, persona: 'lurker' },
        { enabled: true, persona: 'idler' },
      ],
      scenario: 'mixed',
      mode: 'direct',
      durationSec: null,
    });
    assert.equal(started.status, 200, JSON.stringify(started.data));
    await waitFor(async () => {
      const s = await api.get('/api/state');
      return s.data.runner.sessions.length === 3;
    }, 20_000, 'three runner sessions live');

    assert.equal((await api.post('/api/runner/session', { id: 's1', action: 'close' })).status, 200);
    await waitFor(async () => {
      const s = await api.get('/api/state');
      return s.data.runner.running && s.data.runner.sessions.length === 2;
    }, 15_000, 's1 closed live');

    assert.equal((await api.post('/api/runner/session', { id: 's1', action: 'open', persona: 'lurker' })).status, 200);
    await waitFor(async () => {
      const s = await api.get('/api/state');
      return s.data.runner.sessions.length === 3;
    }, 20_000, 's1 reopened live');

    assert.equal((await api.post('/api/runner/stop')).status, 200);
    await waitFor(async () => {
      const s = await api.get('/api/state');
      return !s.data.runner.running;
    }, 15_000, 'runner stopped');

    // Auto-restart: three app crashes restart; the fourth does not.
    const appPidFile = path.join(setup.runDir, 'umbra-app.pid');
    for (let round = 1; round <= 3; round += 1) {
      const pid = Number(fs.readFileSync(appPidFile, 'utf8').trim());
      process.kill(pid, 'SIGKILL');
      await waitFor(async () => {
        try {
          const next = Number(fs.readFileSync(appPidFile, 'utf8').trim());
          return next !== pid && next > 0;
        } catch {
          return false;
        }
      }, 15_000, `auto-restart #${round}`);
    }
    const cappedPid = Number(fs.readFileSync(appPidFile, 'utf8').trim());
    process.kill(cappedPid, 'SIGKILL');
    await sleep(4000);
    const afterCap = await api.get('/api/state');
    assert.notEqual(afterCap.data.server.state, 'online', 'fourth crash within 10 minutes is not auto-restarted');
    assert.ok(!fs.existsSync(appPidFile), 'no new app pid after the cap');

    // Restart manually, then stop everything. The Tor key material is untouched throughout.
    assert.equal((await api.post('/api/server/start')).status, 202);
    await waitFor(async () => {
      const s = await api.get('/api/state');
      return s.data.server.state === 'online';
    }, 20_000, 'umbra back online');
    assert.equal((await api.post('/api/server/stop')).status, 200);
    const stopped = await api.get('/api/state');
    assert.equal(stopped.data.server.state, 'stopped');
    assert.ok(!fs.existsSync(appPidFile));
    assert.equal(fs.readFileSync(setup.secretFile, 'utf8'), 'FAKESECRETKEYMATERIAL-UNTOUCHED\n', 'onion key directory untouched');
  } finally {
    unrelated.kill('SIGKILL');
    await control.stop();
  }
});

test('dashboard UI at 360px: login, no overflow, 44px targets', async (t) => {
  let playwright;
  try {
    playwright = await import('playwright');
  } catch {
    t.skip('playwright not installed');
    return;
  }
  let browser;
  try {
    browser = await playwright.chromium.launch();
  } catch {
    t.skip('chromium unavailable in this environment');
    return;
  }
  const setup = await setupEnv();
  const control = await startControl(setup);
  try {
    const context = await browser.newContext({ viewport: { width: 360, height: 640 } });
    const page = await context.newPage();
    await page.goto(control.base, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('#login-view:not([hidden])', { timeout: 10_000 });
    await page.fill('#login-password', DASHBOARD_PASSWORD);
    await page.click('#login-btn');
    await page.waitForSelector('#dash-view:not([hidden])', { timeout: 10_000 });
    await page.waitForSelector('#server-state', { state: 'visible' });

    const layout = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
      powerRowH: document.querySelector('.power-row')?.getBoundingClientRect().height,
      stepperBtnH: document.getElementById('sessions-plus')?.getBoundingClientRect().height,
      startBtnH: document.getElementById('start-test-btn')?.getBoundingClientRect().height,
      minusText: document.getElementById('sessions-minus')?.textContent,
      autoStartChecked: document.getElementById('setting-auto-start')?.checked,
    }));
    assert.equal(layout.overflow, false, 'no horizontal overflow at 360px');
    assert.ok(layout.powerRowH >= 44, `power row touch target ${layout.powerRowH}`);
    assert.ok(layout.stepperBtnH >= 44, `stepper touch target ${layout.stepperBtnH}`);
    assert.ok(layout.startBtnH >= 44, `start button touch target ${layout.startBtnH}`);
    assert.equal(layout.minusText?.codePointAt(0), 0x2212, 'stepper shows a real minus sign (U+2212)');
    assert.ok(!layout.minusText?.includes('\\u2212'), 'no literal escaped-unicode text');
    assert.equal(layout.autoStartChecked, false, 'auto-start switch renders OFF by default');
  } finally {
    await browser.close();
    await control.stop();
  }
});
