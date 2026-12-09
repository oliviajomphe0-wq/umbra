// Umbra Control supervisor: a loopback-only dashboard backend.
// Bound to 127.0.0.1 only (never forwarded by Tor). Password + CSRF +
// Host/Origin checks on every mutating request. Spawns children with
// argument arrays only, from fixed allowlists. Never reads password files
// beyond the dashboard hash, never touches the Tor hidden-service keys.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const scryptAsync = promisify(scrypt);
const CONTROL_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(CONTROL_DIR, '..', '..');
const PUBLIC_DIR = path.join(CONTROL_DIR, 'public');

// UMBRA_HOME means the data directory itself (default $HOME/.umbra) — every
// path below is derived from the one resolved value. "~" is expanded and
// relative values are rejected at startup instead of silently doubling.
function expandHomePrefix(raw) {
  const text = String(raw || '').trim();
  if (text === '~') return os.homedir();
  if (text.startsWith('~/')) return path.join(os.homedir(), text.slice(2));
  return text;
}

function resolveUmbraHome() {
  const raw = String(process.env.UMBRA_HOME || '').trim();
  if (!raw) return path.join(os.homedir(), '.umbra');
  const expanded = expandHomePrefix(raw);
  if (!path.isAbsolute(expanded)) {
    throw new Error(`UMBRA_HOME must be an absolute path or ~/... (got "${raw}")`);
  }
  return path.resolve(expanded);
}

function resolveConfiguredPath(value, fallback) {
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  const expanded = expandHomePrefix(raw);
  if (!path.isAbsolute(expanded)) {
    throw new Error(`configured path must be absolute or ~/... (got "${raw}")`);
  }
  return path.resolve(expanded);
}

let UMBRA_HOME;
try {
  UMBRA_HOME = resolveUmbraHome();
} catch (err) {
  console.error(`[umbra-control] ${err.message}`);
  process.exit(1);
}

const RUN_DIR = path.join(UMBRA_HOME, 'run');
const PORT = (() => {
  const v = Number(process.env.UMBRA_CONTROL_PORT || 3100);
  return Number.isInteger(v) && v > 0 && v < 65536 ? v : 3100;
})();
const APP_PORT = Number(process.env.UMBRA_APP_PORT || 3000) || 3000;
const APP_HEALTH_PORT = Number(process.env.UMBRA_APP_HEALTH_PORT || 3001) || 3001;
let TORRC;
let DASHBOARD_PASSWORD_FILE;
let MOD_CLEAR_FILE;
let MOD_PASSWORD_FILE;
let ADMIN_PASSWORD_FILE;
try {
  TORRC = resolveConfiguredPath(process.env.UMBRA_TORRC, path.join(UMBRA_HOME, 'torrc'));
  DASHBOARD_PASSWORD_FILE = resolveConfiguredPath(
    process.env.UMBRA_DASHBOARD_PASSWORD_FILE,
    path.join(UMBRA_HOME, 'dashboard-password-hash'),
  );
  MOD_CLEAR_FILE = resolveConfiguredPath(
    process.env.UMBRA_MOD_CLEAR_FILE,
    path.join(UMBRA_HOME, 'mod-lockout-clear'),
  );
  MOD_PASSWORD_FILE = resolveConfiguredPath(
    process.env.UMBRA_MOD_PASSWORD_FILE,
    path.join(UMBRA_HOME, 'mod-password-hash'),
  );
  ADMIN_PASSWORD_FILE = resolveConfiguredPath(
    process.env.UMBRA_ADMIN_PASSWORD_FILE,
    path.join(UMBRA_HOME, 'admin-password-hash'),
  );
} catch (err) {
  console.error(`[umbra-control] ${err.message}`);
  process.exit(1);
}
const LOGIN_DELAY_MS = Number(process.env.UMBRA_CONTROL_DELAY_MS || 1000) || 0;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const COOKIE = 'umbra_ctrl';

const PERSONAS = ['random', 'chatty', 'lurker', 'idler', 'tab-hider', 'flaky', 'leaver'];
const SCENARIOS = ['mixed', 'join-storm', 'slow-bleed', 'reconnect-chaos'];
const MODES = ['direct', 'tor', 'both'];
const DURATIONS = [300, 600, 1800, 3600];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// settings (persisted in the run dir; never contains secrets)
// ---------------------------------------------------------------------------
const SETTINGS_FILE = path.join(RUN_DIR, 'control-settings.json');
let settings = { autoRestart: true, keepAwake: true, autoStartUmbra: false, version: 2 };
try {
  const parsed = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
  settings = { ...settings, ...parsed };
  if (parsed.version !== 2) {
    // Pre-v2 settings files could carry autoStartUmbra:true from the old
    // default-on bug. The specified default is OFF; migrate once.
    settings.autoStartUmbra = false;
    settings.version = 2;
  }
} catch {
  /* defaults */
}
function saveSettings() {
  try {
    fs.mkdirSync(RUN_DIR, { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  } catch {
    /* best-effort */
  }
}

// ---------------------------------------------------------------------------
// dashboard password (scrypt file, same format as the mod/admin setters)
// ---------------------------------------------------------------------------
function parseScryptRecord(raw) {
  if (typeof raw !== 'string') return null;
  const line = raw.split(/\r?\n/).map((s) => s.trim()).find((s) => s && !s.startsWith('#'));
  if (!line) return null;
  const parts = line.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const N = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return null;
  if (N < 1024 || N > 1048576 || (N & (N - 1)) !== 0 || r < 1 || r > 8 || p < 1 || p > 4) return null;
  let salt;
  let hash;
  try {
    salt = Buffer.from(parts[4], 'base64');
    hash = Buffer.from(parts[5], 'base64');
  } catch {
    return null;
  }
  if (salt.length < 8 || salt.length > 64 || hash.length < 16 || hash.length > 64) return null;
  return { salt, hash, N, r, p };
}

function dashboardRecord() {
  try {
    return parseScryptRecord(fs.readFileSync(DASHBOARD_PASSWORD_FILE, 'utf8'));
  } catch {
    return null;
  }
}

async function verifyDashboardPassword(password) {
  const record = dashboardRecord();
  if (!record || typeof password !== 'string') return false;
  try {
    const derived = await scryptAsync(password, record.salt, record.hash.length, {
      N: record.N,
      r: record.r,
      p: record.p,
      maxmem: 128 * 1024 * 1024,
    });
    return derived.length === record.hash.length && timingSafeEqual(derived, record.hash);
  } catch {
    return false;
  }
}

// Global login lockout: 5 failures / 10 min, exponential backoff to 1 h,
// constant-delay padded. A local shell can clear it via the clear file.
let loginFailures = [];
let loginLockUntil = 0;
let loginLockLevel = 0;
let clearSeen = null;

function checkClearFile() {
  let mtime = 0;
  try {
    mtime = fs.statSync(MOD_CLEAR_FILE).mtimeMs;
  } catch {
    mtime = 0;
  }
  if (clearSeen === null) {
    clearSeen = mtime;
    return;
  }
  if (mtime > clearSeen) {
    clearSeen = mtime;
    loginFailures = [];
    loginLockUntil = 0;
    loginLockLevel = 0;
  }
}

function recordLoginFailure() {
  const t = Date.now();
  loginFailures = loginFailures.filter((ts) => t - ts < 10 * 60 * 1000);
  loginFailures.push(t);
  if (loginFailures.length >= 5) {
    const duration = Math.min(60 * 60 * 1000, 60 * 1000 * 2 ** loginLockLevel);
    loginLockUntil = t + duration;
    loginLockLevel = Math.min(loginLockLevel + 1, 16);
    loginFailures = [];
  }
}

async function padLoginDelay(started) {
  const wait = LOGIN_DELAY_MS - (Date.now() - started);
  if (wait > 0) await sleep(wait);
}

// ---------------------------------------------------------------------------
// sessions + CSRF
// ---------------------------------------------------------------------------
const authSessions = new Map(); // token -> { csrf, expires }

function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function getSession(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (!token) return null;
  const session = authSessions.get(token);
  if (!session) return null;
  if (session.expires <= Date.now()) {
    authSessions.delete(token);
    return null;
  }
  return { token, ...session };
}

function hostAllowed(req) {
  const host = String(req.headers.host || '');
  const match = /^\[?(127\.0\.0\.1|localhost|::1)\]?(?::(\d+))?$/.exec(host.toLowerCase());
  if (!match) return false;
  if (match[2] && Number(match[2]) !== PORT) return false;
  return true;
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    const url = new URL(origin);
    return url.protocol === 'http:' && url.host === req.headers.host;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// log redaction: anything secret-looking never reaches the dashboard
// ---------------------------------------------------------------------------
export function redactLine(line) {
  return String(line)
    .replace(/hs_ed25519_secret_key[^\n]*/g, 'hs_ed25519_secret_key [redacted]')
    .replace(/scrypt\$[^\s]+/g, 'scrypt$[redacted]')
    .replace(/\b(password|passwd|pwd|token|secret|umbra_sid|umbra_mod|umbra_ctrl)\b(\s*[:=]\s*)\S+/gi, '$1$2[redacted]')
    .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_-]|\.onion)/g, '[redacted]');
}

function readLastLines(file, count = 50) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
    return lines.slice(-count).map(redactLine);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// process management (app + tor), PIDs in ~/.umbra/run/
// ---------------------------------------------------------------------------
let appPid = null;
let torPid = null;
let appChild = null;
let torChild = null;
let starting = false;
let stoppingIntentional = false;
let serverError = '';
let appStartedAt = 0;
const restartTimes = [];

const appPidFile = () => path.join(RUN_DIR, 'umbra-app.pid');
const torPidFile = () => path.join(RUN_DIR, 'umbra-tor.pid');

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function readCmdline(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
  } catch {
    return '';
  }
}

function writePidFile(file, pid) {
  try {
    fs.mkdirSync(RUN_DIR, { recursive: true });
    fs.writeFileSync(file, `${pid}\n`, { mode: 0o600 });
  } catch {
    /* best-effort */
  }
}

function clearPidFile(file, pid) {
  try {
    if (Number(fs.readFileSync(file, 'utf8').trim()) === pid) fs.unlinkSync(file);
  } catch {
    /* already gone */
  }
}

function adoptStalePids() {
  const consider = (file, needle, assign) => {
    let pid = null;
    try {
      pid = Number(fs.readFileSync(file, 'utf8').trim());
    } catch {
      return;
    }
    if (!Number.isInteger(pid) || pid <= 0 || !pidAlive(pid)) {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
      return;
    }
    const cmd = readCmdline(pid);
    if (cmd && !cmd.includes(needle)) {
      // Reused PID belonging to something else: drop the stale file, kill nothing.
      try { fs.unlinkSync(file); } catch { /* ignore */ }
      return;
    }
    assign(pid);
  };
  consider(appPidFile(), 'server/index.js', (pid) => { appPid = pid; appStartedAt = Date.now(); });
  consider(torPidFile(), 'tor', (pid) => { torPid = pid; });
}

function parseTorrcHiddenDir() {
  try {
    const text = fs.readFileSync(TORRC, 'utf8');
    const line = text.split(/\r?\n/).find((l) => /^\s*HiddenServiceDir\s+/.test(l));
    if (!line) return null;
    const raw = line.trim().split(/\s+/)[1];
    let dirPath = raw;
    if (dirPath === '$HOME') dirPath = os.homedir();
    else if (dirPath.startsWith('$HOME/')) dirPath = path.join(os.homedir(), dirPath.slice('$HOME/'.length));
    else dirPath = expandHomePrefix(dirPath);
    return path.isAbsolute(dirPath) ? path.resolve(dirPath) : null;
  } catch {
    return null;
  }
}

function readOnionAddress() {
  const dir = parseTorrcHiddenDir();
  if (!dir) return null;
  try {
    const text = fs.readFileSync(path.join(dir, 'hostname'), 'utf8').trim();
    return /^[a-z2-7]{56}\.onion$/.test(text) ? text : null;
  } catch {
    return null;
  }
}

async function fetchHealth() {
  try {
    const res = await fetch(`http://127.0.0.1:${APP_HEALTH_PORT}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function spawnLogged(kind, command, args, env) {
  fs.mkdirSync(RUN_DIR, { recursive: true });
  const logPath = path.join(RUN_DIR, kind === 'app' ? 'umbra.log' : 'tor.log');
  const fd = fs.openSync(logPath, 'a');
  const child = spawn(command, args, {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', fd, fd],
  });
  try { fs.closeSync(fd); } catch { /* child owns it now */ }
  child.on('error', (err) => {
    if (err && err.code === 'ENOENT') {
      serverError =
        kind === 'tor'
          ? 'Tor was not found on this device. Run the one-time setup in Termux, then try again.'
          : 'Umbra could not start because a required program is missing. Run the one-time setup, then try again.';
      starting = false;
    }
    onChildExit(kind, child.pid, 1, null);
  });
  child.on('exit', (code, signal) => onChildExit(kind, child.pid, code, signal));
  return child;
}

function onChildExit(kind, pid, code, signal) {
  if (kind === 'app') {
    if (appPid === pid) { appPid = null; appChild = null; }
    clearPidFile(appPidFile(), pid);
  } else {
    if (torPid === pid) { torPid = null; torChild = null; }
    clearPidFile(torPidFile(), pid);
  }
  if (stoppingIntentional) return;
  const crashed = code !== 0 || Boolean(signal);
  const otherAlive = kind === 'app' ? pidAlive(torPid) : pidAlive(appPid);
  if (!crashed && !otherAlive) {
    serverError = '';
    return;
  }
  if (settings.autoRestart) {
    const cutoff = Date.now() - 10 * 60 * 1000;
    while (restartTimes.length && restartTimes[0] < cutoff) restartTimes.shift();
    if (restartTimes.length < 3) {
      restartTimes.push(Date.now());
      serverError = '';
      starting = true;
      setTimeout(() => {
        starting = false;
        startUmbra().catch(() => {});
      }, 1500).unref?.();
      return;
    }
  }
  starting = false;
  serverError = kind === 'app'
    ? 'Umbra stopped unexpectedly. Turn it off and on again; if it keeps happening, check the logs below.'
    : 'Tor stopped unexpectedly. Turn Umbra off and on again; if it keeps happening, check the logs below.';
}

function spawnApp() {
  if (appPid && pidAlive(appPid)) return;
  const env = {
    ...process.env,
    UMBRA_HOME,
    HOST: '127.0.0.1',
    PORT: String(APP_PORT),
    HEALTH_PORT: String(APP_HEALTH_PORT),
    HEALTH_HOST: '127.0.0.1',
    ONION_HOSTNAME_FILE: path.join(parseTorrcHiddenDir() || path.join(UMBRA_HOME, 'tor'), 'hostname'),
    UMBRA_MOD_PASSWORD_FILE: MOD_PASSWORD_FILE,
    UMBRA_ADMIN_PASSWORD_FILE: ADMIN_PASSWORD_FILE,
    UMBRA_MOD_CLEAR_FILE: resolveConfiguredPath(process.env.UMBRA_MOD_CLEAR_FILE, MOD_CLEAR_FILE),
  };
  appChild = spawnLogged('app', process.execPath, [path.join(REPO_ROOT, 'server', 'index.js')], env);
  appPid = appChild.pid;
  appStartedAt = Date.now();
  writePidFile(appPidFile(), appPid);
}

function spawnTor() {
  if (torPid && pidAlive(torPid)) return;
  torChild = spawnLogged('tor', 'tor', ['-f', TORRC], { ...process.env, UMBRA_HOME });
  torPid = torChild.pid;
  writePidFile(torPidFile(), torPid);
}

async function startUmbra() {
  if (starting) return getState();
  if (appPid && torPid && pidAlive(appPid) && pidAlive(torPid)) return getState();
  if (!fs.existsSync(TORRC)) {
    serverError = 'Umbra could not start because Tor is not set up yet. Run the one-time setup in Termux (bash scripts/termux-setup.sh), then try again.';
    return getState();
  }
  starting = true;
  stoppingIntentional = false;
  serverError = '';
  try {
    adoptStalePids();
    spawnTor();
    spawnApp();
  } catch (err) {
    serverError = String(err?.message || err);
    starting = false;
    return getState();
  }
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (!pidAlive(appPid) || !pidAlive(torPid)) break;
    const health = await fetchHealth();
    if (health?.ok && readOnionAddress()) break;
    await sleep(1000);
  }
  starting = false;
  if (!pidAlive(appPid) || !pidAlive(torPid)) {
    if (!serverError) serverError = 'Umbra stopped while starting. Check the logs below, then try again.';
  } else if (!(await fetchHealth())?.ok) {
    serverError = 'Umbra did not come online in time. Check the logs below, then try the switch again.';
  }
  return getState();
}

async function signalPid(pid, signal) {
  if (!pid) return;
  try {
    process.kill(pid, signal);
  } catch {
    /* already gone */
  }
}

async function stopUmbra() {
  stoppingIntentional = true;
  starting = false;
  const pids = [appPid, torPid].filter(Boolean);
  for (const pid of pids) await signalPid(pid, 'SIGTERM');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && pids.some((p) => pidAlive(p))) {
    await sleep(200);
  }
  for (const pid of pids) {
    if (pidAlive(pid)) await signalPid(pid, 'SIGKILL');
  }
  appPid = null;
  torPid = null;
  appChild = null;
  torChild = null;
  serverError = '';
  stoppingIntentional = false;
  try { fs.unlinkSync(appPidFile()); } catch { /* ignore */ }
  try { fs.unlinkSync(torPidFile()); } catch { /* ignore */ }
  return getState();
}

async function restartUmbra() {
  await stopUmbra();
  return startUmbra();
}

function applyWakeLock() {
  const command = settings.keepAwake ? 'termux-wake-lock' : 'termux-wake-unlock';
  try {
    const child = spawn(command, [], { stdio: 'ignore', detached: true });
    child.unref();
    child.on('error', () => {});
  } catch {
    /* not Termux: ignore */
  }
}

// ---------------------------------------------------------------------------
// runner bridge (JSON-lines control protocol)
// ---------------------------------------------------------------------------
const runner = {
  child: null,
  sessions: new Map(),
  disagreements: [],
  summary: null,
  startedAt: 0,
  timer: null,
  buffer: '',
  lastError: '',
};

export function validateRunnerStart(body) {
  if (!body || typeof body !== 'object') throw Object.assign(new Error('invalid body'), { status: 400 });
  const { sessions, scenario, mode, durationSec } = body;
  if (!SCENARIOS.includes(scenario)) throw Object.assign(new Error('invalid scenario'), { status: 400 });
  if (!MODES.includes(mode)) throw Object.assign(new Error('invalid mode'), { status: 400 });
  const durationOk =
    durationSec === null || durationSec === 'until-stop' || DURATIONS.includes(Number(durationSec));
  if (!durationOk) throw Object.assign(new Error('invalid duration'), { status: 400 });
  if (!Array.isArray(sessions) || sessions.length < 1 || sessions.length > 5) {
    throw Object.assign(new Error('sessions must be 1-5'), { status: 400 });
  }
  const enabled = [];
  sessions.forEach((slot, i) => {
    if (!slot || typeof slot !== 'object') throw Object.assign(new Error('invalid session slot'), { status: 400 });
    if (slot.enabled === false) return;
    const persona = slot.persona || 'random';
    if (!PERSONAS.includes(persona)) throw Object.assign(new Error('invalid persona'), { status: 400 });
    enabled.push({ slot: i, persona });
  });
  if (!enabled.length || enabled.length > 5) {
    throw Object.assign(new Error('enable 1-5 sessions'), { status: 400 });
  }
  return {
    scenario,
    mode,
    durationSec: durationSec === null || durationSec === 'until-stop' ? null : Number(durationSec),
    enabled,
  };
}

function runnerSend(obj) {
  if (!runner.child || runner.child.stdin.destroyed) return false;
  runner.child.stdin.write(JSON.stringify(obj) + '\n');
  return true;
}

function handleRunnerLine(line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return;
  }
  if (obj.type === 'tick' || obj.type === 'ready') {
    runner.sessions = new Map((obj.sessions || []).map((s) => [s.id, s]));
    if (Array.isArray(obj.disagreements)) runner.disagreements = obj.disagreements;
  } else if (obj.type === 'session' && obj.session) {
    runner.sessions.set(obj.session.id, obj.session);
  } else if (obj.type === 'session-removed') {
    runner.sessions.delete(obj.id);
  } else if (obj.type === 'summary') {
    runner.summary = obj.summary;
  } else if (obj.type === 'error') {
    runner.lastError = String(obj.message || 'runner error');
  }
}

function stopRunner() {
  if (runner.timer) {
    clearTimeout(runner.timer);
    runner.timer = null;
  }
  const child = runner.child;
  if (!child) return;
  runnerSend({ type: 'stop-all' });
  setTimeout(() => {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
  }, 3000).unref?.();
  setTimeout(() => {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }, 6000).unref?.();
}

function startRunner(payload) {
  const valid = validateRunnerStart(payload);
  if (runner.child) throw Object.assign(new Error('a test is already running'), { status: 409 });

  const args = [
    path.join(REPO_ROOT, 'tools', 'session-runner', 'run.mjs'),
    '--control',
    '--scenario', valid.scenario,
    '--time-scale', '1',
  ];
  if (valid.mode === 'direct') args.push('--direct');
  if (valid.mode === 'both') args.push('--both');
  if (valid.mode === 'direct' || valid.mode === 'both') {
    args.push('--target', `http://127.0.0.1:${APP_PORT}`);
  }

  const onionNow = readOnionAddress();
  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      UMBRA_HOME,
      ...(onionNow ? { UMBRA_ONION_ADDRESS: onionNow } : {}),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  runner.child = child;
  runner.sessions = new Map();
  runner.disagreements = [];
  runner.summary = null;
  runner.lastError = '';
  runner.startedAt = Date.now();
  runner.buffer = '';

  child.stdout.on('data', (chunk) => {
    runner.buffer += chunk.toString('utf8');
    let idx;
    while ((idx = runner.buffer.indexOf('\n')) >= 0) {
      const line = runner.buffer.slice(0, idx).trim();
      runner.buffer = runner.buffer.slice(idx + 1);
      if (line) handleRunnerLine(line);
    }
  });
  child.stderr.on('data', () => {});
  child.on('exit', () => {
    if (runner.child === child) runner.child = null;
    if (runner.timer) {
      clearTimeout(runner.timer);
      runner.timer = null;
    }
  });

  const torCount = valid.mode === 'both' ? Math.ceil(valid.enabled.length / 2) : 0;
  valid.enabled.forEach((slot, i) => {
    const mode = valid.mode === 'both' ? (i < torCount ? 'tor' : 'direct') : valid.mode;
    runnerSend({
      type: 'start-session',
      id: `s${slot.slot}`,
      persona: slot.persona === 'random' ? undefined : slot.persona,
      mode,
    });
  });

  if (valid.durationSec !== null) {
    runner.timer = setTimeout(() => stopRunner(), valid.durationSec * 1000);
    runner.timer.unref?.();
  }
  return valid;
}

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------
async function getState() {
  const health = await fetchHealth().catch(() => null);
  const onion = readOnionAddress();
  let serverState = 'stopped';
  if (stoppingIntentional) serverState = 'stopping';
  else if (starting) serverState = 'starting';
  else if (serverError) serverState = 'error';
  else if (appPid || torPid) serverState = health?.ok ? 'online' : 'starting';
  else if (health?.ok) serverState = 'online';

  return {
    ok: true,
    server: {
      state: serverState,
      error: serverError || null,
      onion: onion ? `http://${onion}` : null,
      uptimeSec: appStartedAt && serverState === 'online' ? Math.floor((Date.now() - appStartedAt) / 1000) : 0,
      presentHere: health?.presence?.here ?? 0,
      presentAway: health?.presence?.away ?? 0,
    },
    settings,
    runner: {
      running: Boolean(runner.child),
      startedAt: runner.startedAt || null,
      sessions: [...runner.sessions.values()],
      disagreements: runner.disagreements,
      summary: runner.summary,
      lastError: runner.lastError || null,
    },
    logs: {
      umbra: readLastLines(path.join(RUN_DIR, 'umbra.log'), 50),
      tor: readLastLines(path.join(RUN_DIR, 'tor.log'), 50),
    },
    configured: dashboardRecord() !== null || fs.existsSync(DASHBOARD_PASSWORD_FILE),
  };
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function requireAuth(req, res) {
  const session = getSession(req);
  if (!session) {
    sendJson(res, 401, { ok: false, error: 'unauthorized' });
    return null;
  }
  return session;
}

function requireMutation(req, res, session) {
  if (!originAllowed(req)) {
    sendJson(res, 403, { ok: false, error: 'origin rejected' });
    return false;
  }
  if (String(req.headers['x-csrf-token'] || '') !== session.csrf) {
    sendJson(res, 403, { ok: false, error: 'csrf rejected' });
    return false;
  }
  return true;
}

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/favicon.svg': ['icon.svg', 'image/svg+xml'],
};

const server = http.createServer(async (req, res) => {
  try {
    if (!hostAllowed(req)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      return res.end('forbidden host');
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    // Static dashboard assets (no secrets; the page itself checks auth via API).
    if (req.method === 'GET' && STATIC_FILES[pathname]) {
      const [file, type] = STATIC_FILES[pathname];
      const data = fs.readFileSync(path.join(PUBLIC_DIR, file));
      res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
      return res.end(data);
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, configured: dashboardRecord() !== null });
    }

    if (req.method === 'POST' && pathname === '/api/login') {
      const started = Date.now();
      if (!originAllowed(req)) {
        await padLoginDelay(started);
        return sendJson(res, 403, { ok: false, error: 'origin rejected' });
      }
      const body = await readBody(req).catch(() => null);
      checkClearFile();
      if (Date.now() < loginLockUntil) {
        await padLoginDelay(started);
        return sendJson(res, 429, { ok: false, error: 'too many attempts, try later' });
      }
      if (!dashboardRecord()) {
        await padLoginDelay(started);
        return sendJson(res, 403, { ok: false, error: 'dashboard not configured' });
      }
      const ok = body && (await verifyDashboardPassword(body.password || ''));
      if (!ok) {
        recordLoginFailure();
        await padLoginDelay(started);
        return sendJson(res, 401, { ok: false, error: 'wrong password' });
      }
      loginFailures = [];
      loginLockUntil = 0;
      loginLockLevel = 0;
      const token = randomBytes(32).toString('base64url');
      const csrf = randomBytes(24).toString('base64url');
      authSessions.set(token, { csrf, expires: Date.now() + SESSION_TTL_MS });
      await padLoginDelay(started);
      res.setHeader(
        'set-cookie',
        `${COOKIE}=${token}; HttpOnly; Path=/; Max-Age=${SESSION_TTL_MS / 1000}; SameSite=Strict`,
      );
      return sendJson(res, 200, { ok: true, csrfToken: csrf });
    }

    if (pathname === '/api/events' && req.method === 'GET') {
      const session = getSession(req);
      if (!session) return sendJson(res, 401, { ok: false, error: 'unauthorized' });
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      let last = '';
      const tick = async () => {
        try {
          const state = await getState();
          const text = JSON.stringify({ ...state, csrfToken: session.csrf });
          if (text !== last) {
            last = text;
            res.write(`data: ${text}\n\n`);
          } else {
            res.write(': ping\n\n');
          }
        } catch {
          /* client gone */
        }
      };
      await tick();
      const timer = setInterval(tick, 2000);
      req.on('close', () => clearInterval(timer));
      return;
    }

    // Everything below needs auth.
    if (pathname.startsWith('/api/')) {
      const session = requireAuth(req, res);
      if (!session) return;

      if (req.method === 'GET' && pathname === '/api/state') {
        const state = await getState();
        return sendJson(res, 200, { ...state, csrfToken: session.csrf });
      }

      if (req.method === 'POST') {
        if (!requireMutation(req, res, session)) return;
        const body = await readBody(req).catch(() => null);
        if (body === null) return sendJson(res, 400, { ok: false, error: 'invalid body' });

        if (pathname === '/api/logout') {
          authSessions.delete(session.token);
          res.setHeader('set-cookie', `${COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=Strict`);
          return sendJson(res, 200, { ok: true });
        }

        if (pathname === '/api/settings') {
          for (const key of ['autoRestart', 'keepAwake', 'autoStartUmbra']) {
            if (typeof body[key] === 'boolean') settings[key] = body[key];
          }
          saveSettings();
          applyWakeLock();
          if (settings.autoStartUmbra && !appPid && !torPid) {
            startUmbra().catch(() => {});
          }
          return sendJson(res, 200, { ok: true, settings });
        }

        if (pathname === '/api/server/start') {
          startUmbra().catch(() => {});
          return sendJson(res, 202, { ok: true, state: 'starting' });
        }
        if (pathname === '/api/server/stop') {
          await stopUmbra();
          return sendJson(res, 200, { ok: true, state: 'stopped' });
        }
        if (pathname === '/api/server/restart') {
          restartUmbra().catch(() => {});
          return sendJson(res, 202, { ok: true, state: 'starting' });
        }

        if (pathname === '/api/runner/start') {
          try {
            const valid = startRunner(body);
            return sendJson(res, 200, { ok: true, ...valid });
          } catch (err) {
            return sendJson(res, err.status || 400, { ok: false, error: String(err.message || err) });
          }
        }

        if (pathname === '/api/runner/session') {
          const { id, action, persona } = body;
          if (!/^s[0-4]$/.test(String(id || ''))) {
            return sendJson(res, 400, { ok: false, error: 'invalid session id' });
          }
          if (!['open', 'close', 'set-persona'].includes(action)) {
            return sendJson(res, 400, { ok: false, error: 'invalid action' });
          }
          if (action === 'set-persona' && !PERSONAS.includes(persona)) {
            return sendJson(res, 400, { ok: false, error: 'invalid persona' });
          }
          if (!runner.child) return sendJson(res, 409, { ok: false, error: 'no test running' });
          const sent =
            action === 'open'
              ? runnerSend({ type: 'start-session', id, persona: persona === 'random' ? undefined : persona, mode: body.mode })
              : action === 'close'
                ? runnerSend({ type: 'stop-session', id })
                : runnerSend({ type: 'set-persona', id, persona });
          if (!sent) return sendJson(res, 409, { ok: false, error: 'runner unavailable' });
          return sendJson(res, 200, { ok: true });
        }

        if (pathname === '/api/runner/stop') {
          stopRunner();
          return sendJson(res, 200, { ok: true });
        }

        return sendJson(res, 404, { ok: false, error: 'not found' });
      }
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end('not found');
  } catch (err) {
    try {
      sendJson(res, 500, { ok: false, error: 'internal error' });
    } catch {
      /* response already sent */
    }
    void err;
  }
});

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------
fs.mkdirSync(RUN_DIR, { recursive: true });
try {
  fs.writeFileSync(path.join(RUN_DIR, 'control.pid'), `${process.pid}\n`, { mode: 0o600 });
} catch {
  /* best-effort */
}
adoptStalePids();
saveSettings();
if (settings.keepAwake) applyWakeLock();
if (settings.autoStartUmbra) {
  startUmbra().catch(() => {});
}
setInterval(() => {
  const cutoff = Date.now() - SESSION_TTL_MS;
  for (const [token, s] of authSessions) {
    if (s.expires <= cutoff) authSessions.delete(token);
  }
}, 60 * 60 * 1000).unref?.();

console.log(`[umbra-control] UMBRA_HOME: ${UMBRA_HOME}`);
console.log(`[umbra-control] torrc: ${TORRC}`);
console.log(`[umbra-control] dashboard password hash: ${DASHBOARD_PASSWORD_FILE}`);
console.log(`[umbra-control] mod password hash: ${MOD_PASSWORD_FILE}`);
console.log(`[umbra-control] admin password hash: ${ADMIN_PASSWORD_FILE}`);
console.log(`[umbra-control] run dir: ${RUN_DIR}`);
console.log(`[umbra-control] settings: ${path.join(RUN_DIR, 'control-settings.json')}`);
const strayDir = path.join(UMBRA_HOME, '.umbra');
if (fs.existsSync(strayDir)) {
  console.error(
    `[umbra-control] warning: stray directory ${strayDir} exists (UMBRA_HOME may have been set with a doubled suffix). Leaving it untouched.`,
  );
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[umbra-control] listening on http://127.0.0.1:${PORT}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, async () => {
    stopRunner();
    await stopUmbra().catch(() => {});
    process.exit(0);
  });
}
