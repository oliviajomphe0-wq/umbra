// Umbra Control supervisor: a loopback-only dashboard backend.
// Bound to 127.0.0.1 only (never forwarded by Tor). Password + CSRF +
// Host/Origin checks on every mutating request. Spawns children with
// argument arrays only, from fixed allowlists. Never reads password files
// beyond the dashboard hash, never touches the Tor hidden-service keys.
import http from 'node:http';
import net from 'node:net';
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
// App/Tor logs live beside the torrc (same files scripts/termux-start.sh
// writes), NOT in the run dir — the dashboard logs card reads these.
const APP_LOG_FILE = path.join(UMBRA_HOME, 'app.log');
const TOR_LOG_FILE = path.join(UMBRA_HOME, 'tor.log');
const RUNNER_LOG_FILE = path.join(RUN_DIR, 'runner.log');
const CONTROL_LOG_FILE = path.join(RUN_DIR, 'control.log');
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

const PERSONAS = ['random', 'chatty', 'lurker', 'idler', 'tab-hider', 'flaky', 'leaver', 'name-squatter'];
const SCENARIOS = ['mixed', 'join-storm', 'slow-bleed', 'reconnect-chaos'];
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

function readTailText(file, maxBytes = 262144) {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const { size } = fs.fstatSync(fd);
      const start = Math.max(0, size - maxBytes);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      let text = buf.toString('utf8');
      if (start > 0) {
        const nl = text.indexOf('\n');
        if (nl >= 0) text = text.slice(nl + 1);
      }
      return text;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function readTailLinesRaw(file, maxLines = 400) {
  return readTailText(file).split(/\r?\n/).filter((l) => l.length > 0).slice(-maxLines);
}

function readLastLines(file, count = 50) {
  return readTailLinesRaw(file, count).map(redactLine);
}

function readLogLines(candidates, count = 50) {
  for (const file of candidates) {
    if (!file) continue;
    try {
      if (!fs.existsSync(file)) continue;
      const lines = readLastLines(file, count);
      if (lines.length) return lines;
    } catch {
      /* try the next candidate */
    }
  }
  return [];
}

function torLogPath() {
  return fs.existsSync(TOR_LOG_FILE) ? TOR_LOG_FILE : path.join(RUN_DIR, 'tor.log');
}

const TOR_LOG_PATTERN = /Bootstrapped|\[warn\]|\[err\]|failed|exception|could not|opening |shutting down/i;
const APP_LOG_PATTERN = /error|EADDR|listen|ready|failed/i;

function lastRelevantLines(file, pattern, count = 3) {
  const hits = readTailLinesRaw(file, 400).filter((l) => pattern.test(l));
  return hits.slice(-count).map(redactLine);
}

function readTorBootstrap() {
  let pct = null;
  for (const line of readTailLinesRaw(torLogPath(), 500)) {
    const m = /Bootstrapped\s+(\d+)%/.exec(line);
    if (m) pct = Number(m[1]);
  }
  return pct;
}

// ---------------------------------------------------------------------------
// process management (app + tor), PIDs in ~/.umbra/run/
// ---------------------------------------------------------------------------
let appPid = null;
let torPid = null;
let appChild = null;
let torChild = null;
let serverError = '';
let serverErrorDetail = [];
let appStartedAt = 0;
let intentionalStop = false;
const restartTimes = [];

// Action lock: start/stop/restart/cleanup are serialized through one promise
// chain, so two taps (or an auto-restart racing a manual stop) can never
// overlap. busyOp ('starting' | 'stopping' | null) drives transitional state.
let actionChain = Promise.resolve();
let busyOp = null;
function enqueueAction(op, fn) {
  const run = actionChain.then(async () => {
    busyOp = op;
    try {
      return await fn();
    } finally {
      busyOp = null;
    }
  });
  actionChain = run.then(
    () => {},
    () => {},
  );
  return run;
}

// Periodic health probe cache (refreshed every 2s + on demand). The shown
// state is derived from this and live pid checks, not remembered flags.
const derived = { health: null, socksOk: false, bootstrap: null, probedAt: 0 };
const handledExternalDeaths = new Set();

function setServerFailure(message, detailLines = []) {
  serverError = message;
  serverErrorDetail = (detailLines || []).filter(Boolean).slice(-3).map(redactLine);
}
function clearServerFailure() {
  serverError = '';
  serverErrorDetail = [];
}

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
  if (!pidAlive(appPid)) {
    consider(appPidFile(), 'server/index.js', (pid) => { appPid = pid; if (!appStartedAt) appStartedAt = Date.now(); });
  }
  if (!pidAlive(torPid)) {
    consider(torPidFile(), 'tor', (pid) => { torPid = pid; });
  }
}

function parseTorrcValue(key) {
  try {
    const text = fs.readFileSync(TORRC, 'utf8');
    const line = text.split(/\r?\n/).find((l) => new RegExp(`^\\s*${key}\\s+`).test(l));
    if (!line) return null;
    return line.trim().split(/\s+/).slice(1).join(' ');
  } catch {
    return null;
  }
}

function expandTorrcPath(raw) {
  let p = String(raw || '').trim().split(/\s+/)[0];
  if (p === '$HOME') return os.homedir();
  if (p.startsWith('$HOME/')) p = path.join(os.homedir(), p.slice('$HOME/'.length));
  else p = expandHomePrefix(p);
  return path.isAbsolute(p) ? path.resolve(p) : null;
}

function parseTorrcHiddenDir() {
  const raw = parseTorrcValue('HiddenServiceDir');
  return raw ? expandTorrcPath(raw) : null;
}

function parseTorrcDataDir() {
  const raw = parseTorrcValue('DataDirectory');
  return (raw && expandTorrcPath(raw)) || path.join(UMBRA_HOME, 'tor-data');
}

function parseTorrcSocksPort() {
  const raw = parseTorrcValue('SocksPort');
  if (!raw) return { host: '127.0.0.1', port: 9050 };
  const v = raw.trim().split(/\s+/)[0];
  const idx = v.lastIndexOf(':');
  if (idx > 0) {
    const port = Number(v.slice(idx + 1));
    const host = v.slice(0, idx).replace(/^\[|\]$/g, '') || '127.0.0.1';
    if (Number.isInteger(port) && port > 0 && port < 65536) return { host, port };
  }
  const port = Number(v);
  if (Number.isInteger(port) && port > 0 && port < 65536) return { host: '127.0.0.1', port };
  return { host: '127.0.0.1', port: 9050 };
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

function portAccepts(host, port, timeoutMs = 400) {
  return new Promise((resolve) => {
    if (!port) return resolve(false);
    let settled = false;
    const sock = net.connect({ host: host || '127.0.0.1', port });
    const done = (v) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(v);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

// Find the pid listening on a loopback port via /proc (Linux/Android, same
// uid). Returns null when unavailable or nothing matches.
function findPidByPort(port) {
  try {
    const inodes = new Set();
    for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
      let text;
      try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
      for (const line of text.split('\n').slice(1)) {
        const cols = line.trim().split(/\s+/);
        if (cols.length < 10) continue;
        const p = parseInt((cols[1] || '').split(':')[1] || '', 16);
        if (cols[3] === '0A' && p === port && cols[9] && cols[9] !== '0') inodes.add(cols[9]);
      }
    }
    if (!inodes.size) return null;
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      const fdDir = `/proc/${name}/fd`;
      let fds;
      try { fds = fs.readdirSync(fdDir); } catch { continue; }
      for (const fd of fds) {
        try {
          const link = fs.readlinkSync(path.join(fdDir, fd));
          const m = /^socket:\[(\d+)\]$/.exec(link);
          if (m && inodes.has(m[1])) return Number(name);
        } catch { /* raced exit */ }
      }
    }
  } catch { /* /proc unavailable */ }
  return null;
}

// Fallback when /proc/net/tcp is unreadable (proot/Android): find our app/tor
// by scanning /proc cmdlines (and environ ports for the app).
function readEnviron(pid) {
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0');
  } catch {
    return [];
  }
}

function findProcessPid(kind) {
  try {
    for (const name of fs.readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      if (pid === process.pid) continue;
      const cmd = readCmdline(pid);
      if (!cmd) continue;
      if (kind === 'app') {
        if (!cmd.includes('server/index.js')) continue;
        const env = readEnviron(pid);
        const entry = (k) => (env.find((e) => e.startsWith(`${k}=`)) || '').slice(k.length + 1);
        if (entry('PORT') === String(APP_PORT) || entry('HEALTH_PORT') === String(APP_HEALTH_PORT)) return pid;
        if (!env.length) return pid; // health already proved it is our app
      } else {
        if (!cmd.includes('tor')) continue;
        if (cmd.includes(TORRC) || /(^|\s)tor(\s|$)/.test(cmd)) return pid;
      }
    }
  } catch { /* /proc unavailable */ }
  return null;
}

async function torReadyNow() {
  const bootstrap = readTorBootstrap();
  derived.bootstrap = bootstrap;
  if (bootstrap !== null && bootstrap >= 100) return true;
  const socks = parseTorrcSocksPort();
  return portAccepts(socks.host, socks.port, 300);
}

async function busyPorts() {
  const socks = parseTorrcSocksPort();
  const checks = [
    { label: 'app', host: '127.0.0.1', port: APP_PORT },
    { label: 'app health', host: '127.0.0.1', port: APP_HEALTH_PORT },
    { label: 'Tor SOCKS', host: socks.host, port: socks.port },
  ];
  const busy = [];
  for (const c of checks) {
    if (await portAccepts(c.host, c.port, 300)) busy.push(c);
  }
  return busy;
}

async function waitPidGone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await sleep(100);
  }
  return !pidAlive(pid);
}

// Deterministic stop for one pid: SIGTERM, poll up to 10s until actually
// gone, SIGKILL only if still alive, then poll again.
async function stopPidDeterministic(pid) {
  if (!pid || !pidAlive(pid)) return true;
  try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
  if (await waitPidGone(pid, 10_000)) return true;
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  return waitPidGone(pid, 5_000);
}

// Remove Tor's DataDirectory lock only when its recorded owner is dead.
// The hidden-service key directory is never touched (guarded explicitly).
function removeStaleTorLock() {
  try {
    const dataDir = path.resolve(parseTorrcDataDir());
    const hiddenDir = parseTorrcHiddenDir();
    if (hiddenDir) {
      const hid = path.resolve(hiddenDir);
      if (dataDir === hid || dataDir.startsWith(hid + path.sep)) return false;
    }
    const lock = path.join(dataDir, 'lock');
    if (!fs.existsSync(lock)) return false;
    let owner = null;
    try {
      owner = Number((fs.readFileSync(lock, 'utf8').trim().split(/\s+/)[0] || ''));
    } catch { /* unreadable lock counts as stale once tor itself is gone */ }
    if (Number.isInteger(owner) && owner > 0 && pidAlive(owner)) return false;
    fs.unlinkSync(lock);
    return true;
  } catch {
    return false;
  }
}

function tryConsumeRestartSlot() {
  const cutoff = Date.now() - 10 * 60 * 1000;
  while (restartTimes.length && restartTimes[0] < cutoff) restartTimes.shift();
  if (restartTimes.length >= 3) return false;
  restartTimes.push(Date.now());
  return true;
}

function handleUnexpectedExit(kind) {
  if (intentionalStop || busyOp === 'stopping') return;
  if (settings.autoRestart && tryConsumeRestartSlot()) {
    clearServerFailure();
    setTimeout(() => {
      enqueueAction('starting', () => performStartInternal()).catch(() => {});
    }, 1500).unref?.();
    return;
  }
  setServerFailure(
    kind === 'app'
      ? 'Umbra stopped unexpectedly. Turn it off and on again; if it keeps happening, check the logs below.'
      : 'Tor stopped unexpectedly. Turn Umbra off and on again; if it keeps happening, check the logs below.',
    lastRelevantLines(kind === 'app' ? APP_LOG_FILE : torLogPath(), kind === 'app' ? APP_LOG_PATTERN : TOR_LOG_PATTERN),
  );
}

function spawnLogged(kind, command, args, env) {
  fs.mkdirSync(RUN_DIR, { recursive: true });
  fs.mkdirSync(UMBRA_HOME, { recursive: true });
  const logPath = kind === 'app' ? APP_LOG_FILE : TOR_LOG_FILE;
  const fd = fs.openSync(logPath, 'a');
  const child = spawn(command, args, {
    cwd: REPO_ROOT,
    env,
    stdio: ['ignore', fd, fd],
  });
  try { fs.closeSync(fd); } catch { /* child owns it now */ }
  child.on('error', (err) => {
    if (err && err.code === 'ENOENT') {
      setServerFailure(
        kind === 'tor'
          ? 'Tor was not found on this device. Run the one-time setup in Termux, then try again.'
          : 'Umbra could not start because a required program is missing. Run the one-time setup, then try again.',
      );
    }
    onChildExit(kind, child.pid, 1, null);
  });
  child.on('exit', (code, signal) => onChildExit(kind, child.pid, code, signal));
  return child;
}

function onChildExit(kind, pid, code, signal) {
  if (kind === 'app') {
    if (appPid === pid) { appPid = null; appChild = null; appStartedAt = 0; }
    clearPidFile(appPidFile(), pid);
  } else {
    if (torPid === pid) { torPid = null; torChild = null; }
    clearPidFile(torPidFile(), pid);
  }
  if (intentionalStop || busyOp === 'stopping') return;
  const crashed = code !== 0 || Boolean(signal);
  const otherAlive = kind === 'app' ? pidAlive(torPid) : pidAlive(appPid);
  if (!crashed && !otherAlive) {
    clearServerFailure();
    return;
  }
  handleUnexpectedExit(kind);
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
    UMBRA_MOD_CLEAR_FILE: MOD_CLEAR_FILE,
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

// Adopt processes left by an earlier supervisor/run via pid files, then via
// health + listening-port discovery. Never kills anything here.
async function discoverOrphans(healthHint) {
  if (!pidAlive(appPid)) {
    const health = healthHint !== undefined ? healthHint : await fetchHealth().catch(() => null);
    if (health?.ok) {
      const pid =
        findPidByPort(APP_PORT) || findPidByPort(APP_HEALTH_PORT) || findProcessPid('app');
      if (pid && pidAlive(pid)) {
        appPid = pid;
        if (!appStartedAt) appStartedAt = Date.now();
        writePidFile(appPidFile(), pid);
        console.log(`[umbra-control] adopted already-running Umbra app (pid ${pid})`);
      }
    }
  }
  if (!pidAlive(torPid)) {
    const socks = parseTorrcSocksPort();
    if (await portAccepts(socks.host, socks.port, 300)) {
      derived.socksOk = true;
      const pid = findPidByPort(socks.port) || findProcessPid('tor');
      if (pid && pidAlive(pid)) {
        const cmd = readCmdline(pid);
        if (!cmd || cmd.includes('tor')) {
          torPid = pid;
          writePidFile(torPidFile(), pid);
          console.log(`[umbra-control] adopted already-running Tor (pid ${pid})`);
        }
      }
    }
  }
}

// Periodic reconciliation: refresh derived health, adopt orphans, clean
// stale pid files, and notice adopted processes dying (no child handler).
async function probeNow() {
  derived.health = await fetchHealth().catch(() => null);
  derived.bootstrap = readTorBootstrap();
  const socks = parseTorrcSocksPort();
  derived.socksOk = await portAccepts(socks.host, socks.port, 300);
  derived.probedAt = Date.now();
  if (busyOp) return;
  adoptStalePids();
  await discoverOrphans(derived.health);
  if (appPid && !pidAlive(appPid) && !handledExternalDeaths.has(appPid)) {
    handledExternalDeaths.add(appPid);
    clearPidFile(appPidFile(), appPid);
    appPid = null;
    appStartedAt = 0;
    handleUnexpectedExit('app');
  }
  if (torPid && !pidAlive(torPid) && !derived.socksOk && !handledExternalDeaths.has(-torPid)) {
    handledExternalDeaths.add(-torPid);
    clearPidFile(torPidFile(), torPid);
    torPid = null;
    handleUnexpectedExit('tor');
  }
}

async function performStopInternal({ preserveError = false } = {}) {
  intentionalStop = true;
  try {
    await stopRunnerInternal().catch(() => {});
    adoptStalePids();
    if (appPid) await stopPidDeterministic(appPid);
    if (torPid) await stopPidDeterministic(torPid);
    appPid = null;
    torPid = null;
    appChild = null;
    torChild = null;
    appStartedAt = 0;
    removeStaleTorLock();
    try { fs.unlinkSync(appPidFile()); } catch { /* ignore */ }
    try { fs.unlinkSync(torPidFile()); } catch { /* ignore */ }
    const busy = await busyPorts();
    if (busy.length) {
      setServerFailure(
        `Umbra stopped, but something is still using the ${busy.map((b) => b.label).join(' and ')} port. Tap “Clean up and retry” below, or close that program, then try again.`,
        [
          ...lastRelevantLines(torLogPath(), TOR_LOG_PATTERN),
          ...lastRelevantLines(APP_LOG_FILE, APP_LOG_PATTERN, 1),
        ],
      );
    } else if (!preserveError) {
      clearServerFailure();
    }
    return await getState();
  } finally {
    intentionalStop = false;
  }
}

async function performStartInternal() {
  if (!fs.existsSync(TORRC)) {
    setServerFailure(
      'Umbra could not start because Tor is not set up yet. Run the one-time setup in Termux (bash scripts/termux-setup.sh), then try again.',
      [`Tor config missing (expected at ${TORRC})`],
    );
    return getState();
  }
  adoptStalePids();
  await discoverOrphans();
  const health0 = await fetchHealth().catch(() => null);
  if (pidAlive(appPid) && pidAlive(torPid) && health0?.ok && readOnionAddress() && (await torReadyNow())) {
    clearServerFailure();
    return getState();
  }
  if (pidAlive(appPid) || pidAlive(torPid)) {
    // Partial or unhealthy leftovers: stop deterministically before starting.
    const stopped = await performStopInternal();
    if (stopped.server.state === 'error') return stopped;
  } else {
    const busy = await busyPorts();
    if (busy.length) {
      setServerFailure(
        `Umbra could not start because something else is already using the ${busy.map((b) => b.label).join(' and ')} port. Close that program, or tap “Clean up and retry” below.`,
        [...lastRelevantLines(torLogPath(), TOR_LOG_PATTERN)],
      );
      return getState();
    }
    removeStaleTorLock();
  }
  clearServerFailure();
  intentionalStop = false;
  try {
    spawnTor();
    spawnApp();
  } catch (err) {
    const msg = 'Umbra could not start. Check the logs below, then try the switch again.';
    const detail = [String(err?.message || err)];
    await performStopInternal({ preserveError: true }).catch(() => {});
    setServerFailure(msg, detail);
    return getState();
  }
  const deadline = Date.now() + 120_000;
  let ok = false;
  let appDied = !pidAlive(appPid);
  let torDied = !pidAlive(torPid);
  while (Date.now() < deadline) {
    if (!pidAlive(appPid)) { appDied = true; break; }
    if (!pidAlive(torPid)) { torDied = true; break; }
    const health = await fetchHealth().catch(() => null);
    if (health?.ok) derived.health = health;
    if (health?.ok && readOnionAddress() && (await torReadyNow())) { ok = true; break; }
    await sleep(500);
  }
  if (ok) {
    clearServerFailure();
    return getState();
  }
  const detail = [
    ...lastRelevantLines(torLogPath(), TOR_LOG_PATTERN),
    ...lastRelevantLines(APP_LOG_FILE, APP_LOG_PATTERN, 2),
  ];
  const msg = torDied
    ? 'Tor stopped while starting. The last Tor log lines are shown below — fix that, then try the switch again.'
    : appDied
      ? 'Umbra stopped while starting. The last log lines are shown below, then try the switch again.'
      : 'Umbra did not come online in time (Tor may still be connecting). The last log lines are shown below — try again in a moment.';
  // Clean up the partial start deterministically, then keep the failure shown.
  intentionalStop = true;
  if (appPid) await stopPidDeterministic(appPid);
  if (torPid) await stopPidDeterministic(torPid);
  appPid = null; torPid = null; appChild = null; torChild = null; appStartedAt = 0;
  removeStaleTorLock();
  try { fs.unlinkSync(appPidFile()); } catch { /* ignore */ }
  try { fs.unlinkSync(torPidFile()); } catch { /* ignore */ }
  intentionalStop = false;
  setServerFailure(msg, detail);
  return getState();
}

async function performRestartInternal() {
  const stopped = await performStopInternal();
  if ((await busyPorts()).length) return stopped;
  return performStartInternal();
}

// One-tap recovery: stop everything (incl. port owners that look like our
// tor/app), remove a stale Tor lock, verify ports are free, then start.
async function performCleanupRetryInternal() {
  adoptStalePids();
  await discoverOrphans();
  await performStopInternal();
  let busy = await busyPorts();
  if (busy.length) {
    for (const b of busy) {
      const pid = findPidByPort(b.port) || findProcessPid(b.label === 'Tor SOCKS' ? 'tor' : 'app');
      if (!pid || !pidAlive(pid)) continue;
      const cmd = readCmdline(pid);
      const ours =
        cmd.includes('server/index.js') || /(^|\s)tor(\s|$)/.test(cmd) || cmd.startsWith('tor ');
      if (ours) await stopPidDeterministic(pid);
    }
    removeStaleTorLock();
    try { fs.unlinkSync(appPidFile()); } catch { /* ignore */ }
    try { fs.unlinkSync(torPidFile()); } catch { /* ignore */ }
    busy = await busyPorts();
  }
  if (busy.length) {
    setServerFailure(
      `Cleanup could not free the ${busy.map((b) => b.label).join(' and ')} port because another program is using it. Close that program, then tap retry again.`,
      [...lastRelevantLines(torLogPath(), TOR_LOG_PATTERN)],
    );
    return getState();
  }
  clearServerFailure();
  return performStartInternal();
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
  // No "mode" anywhere in the dashboard/API: sessions always run through Tor
  // to this instance's own onion address.
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw Object.assign(new Error('invalid body'), { status: 400 });
  }
  for (const key of Object.keys(body)) {
    if (!['sessions', 'scenario', 'durationSec'].includes(key)) {
      throw Object.assign(new Error(`invalid field: ${key}`), { status: 400 });
    }
  }
  const { sessions, scenario, durationSec } = body;
  if (!SCENARIOS.includes(scenario)) throw Object.assign(new Error('invalid scenario'), { status: 400 });
  const durationOk =
    durationSec === null || durationSec === 'until-stop' || DURATIONS.includes(Number(durationSec));
  if (!durationOk) throw Object.assign(new Error('invalid duration'), { status: 400 });
  if (!Array.isArray(sessions) || sessions.length < 1 || sessions.length > 5) {
    throw Object.assign(new Error('sessions must be 1-5'), { status: 400 });
  }
  const enabled = [];
  sessions.forEach((slot, i) => {
    if (!slot || typeof slot !== 'object' || Array.isArray(slot)) {
      throw Object.assign(new Error('invalid session slot'), { status: 400 });
    }
    for (const key of Object.keys(slot)) {
      if (!['enabled', 'persona'].includes(key)) {
        throw Object.assign(new Error(`invalid session field: ${key}`), { status: 400 });
      }
    }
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

async function stopRunnerInternal() {
  if (runner.timer) {
    clearTimeout(runner.timer);
    runner.timer = null;
  }
  const child = runner.child;
  if (!child) return;
  runnerSend({ type: 'stop-all' });
  runner.child = null;
  const exited = new Promise((r) => {
    if (child.exitCode !== null) r();
    else child.once('exit', () => r());
  });
  await Promise.race([exited, sleep(5000)]);
  if (child.exitCode === null) {
    try { child.kill('SIGTERM'); } catch { /* ignore */ }
    await Promise.race([exited, sleep(3000)]);
  }
  if (child.exitCode === null) {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    await Promise.race([exited, sleep(2000)]);
  }
}

async function startRunner(payload) {
  const valid = validateRunnerStart(payload);
  if (runner.child) throw Object.assign(new Error('a test is already running'), { status: 409 });
  // Tests run through Tor to our own onion, so Tor must actually be ready —
  // not just the app. Checked fresh here even though the UI disables itself.
  const health = await fetchHealth().catch(() => null);
  const onionNow = readOnionAddress();
  if (!health?.ok || !onionNow || !(await torReadyNow())) {
    throw Object.assign(
      new Error('Umbra is not online yet — Tor needs to be ready before a test can run. Use the Server switch first.'),
      { status: 409 },
    );
  }

  const socksEndpoint = parseTorrcSocksPort();
  const args = [
    path.join(REPO_ROOT, 'tools', 'session-runner', 'run.mjs'),
    '--control',
    '--scenario', valid.scenario,
    '--time-scale', '1',
    '--socks', `${socksEndpoint.host}:${socksEndpoint.port}`,
  ];
  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      UMBRA_HOME,
      UMBRA_ONION_ADDRESS: onionNow,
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
  // Runner diagnostics go to runner.log (shown in the dashboard Logs card).
  let runnerLogFd = null;
  try {
    fs.mkdirSync(RUN_DIR, { recursive: true });
    runnerLogFd = fs.openSync(RUNNER_LOG_FILE, 'a');
  } catch { /* fall back to discarding */ }
  child.stderr.on('data', (chunk) => {
    if (runnerLogFd !== null) {
      try { fs.writeSync(runnerLogFd, chunk); } catch { /* ignore */ }
    }
  });
  child.on('exit', () => {
    if (runner.child === child) runner.child = null;
    if (runnerLogFd !== null) {
      try { fs.closeSync(runnerLogFd); } catch { /* ignore */ }
    }
    if (runner.timer) {
      clearTimeout(runner.timer);
      runner.timer = null;
    }
  });

  valid.enabled.forEach((slot) => {
    runnerSend({
      type: 'start-session',
      id: `s${slot.slot}`,
      persona: slot.persona === 'random' ? undefined : slot.persona,
    });
  });

  if (valid.durationSec !== null) {
    runner.timer = setTimeout(() => {
      stopRunnerInternal().catch(() => {});
    }, valid.durationSec * 1000);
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
  // Tor readiness: bootstrapped from tor.log, or its SOCKS port answering.
  const bootstrap = readTorBootstrap();
  derived.bootstrap = bootstrap;
  const socksFresh = derived.probedAt && Date.now() - derived.probedAt < 10_000;
  const socksOk = socksFresh ? derived.socksOk === true : false;
  const torReady = (bootstrap !== null && bootstrap >= 100) || socksOk;
  const appAlive = pidAlive(appPid);
  const torAlive = pidAlive(torPid) || socksOk;
  const readyNow = Boolean(health?.ok && onion && torReady && torAlive);

  // Derived state: transitional busy ops, then reality (health + pids + tor
  // bootstrap), then the last failure, then stopped.
  let serverState;
  if (busyOp === 'stopping') serverState = 'stopping';
  else if (readyNow) serverState = 'online';
  else if (busyOp === 'starting') serverState = 'starting';
  else if (torAlive && (appAlive || health?.ok)) serverState = 'starting'; // tor still connecting
  else if (appAlive || torAlive || health?.ok) serverState = serverError ? 'error' : 'starting';
  else if (serverError) serverState = 'error';
  else serverState = 'stopped';

  const appLines = readLogLines([APP_LOG_FILE, path.join(RUN_DIR, 'umbra.log')], 50);
  return {
    ok: true,
    server: {
      state: serverState,
      error: serverError || null,
      errorLines: serverErrorDetail,
      onion: onion ? `http://${onion}` : null,
      uptimeSec: appStartedAt && serverState === 'online' ? Math.floor((Date.now() - appStartedAt) / 1000) : 0,
      presentHere: health?.presence?.here ?? 0,
      presentAway: health?.presence?.away ?? 0,
      tor: {
        running: torAlive,
        ready: torReady,
        bootstrapPercent: bootstrap,
        socksOk,
      },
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
      app: appLines,
      umbra: appLines,
      tor: readLogLines([TOR_LOG_FILE, path.join(RUN_DIR, 'tor.log')], 50),
      runner: readLogLines([RUNNER_LOG_FILE], 50),
      control: readLogLines([CONTROL_LOG_FILE], 50),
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
            enqueueAction('starting', () => performStartInternal()).catch(() => {});
          }
          return sendJson(res, 200, { ok: true, settings });
        }

        if (pathname === '/api/server/start') {
          enqueueAction('starting', () => performStartInternal()).catch(() => {});
          return sendJson(res, 202, { ok: true, state: 'starting' });
        }
        if (pathname === '/api/server/stop') {
          await enqueueAction('stopping', () => performStopInternal());
          const stoppedState = await getState();
          return sendJson(res, 200, { ok: true, state: stoppedState.server.state });
        }
        if (pathname === '/api/server/restart') {
          enqueueAction('starting', () => performRestartInternal()).catch(() => {});
          return sendJson(res, 202, { ok: true, state: 'starting' });
        }
        if (pathname === '/api/server/cleanup-retry') {
          enqueueAction('starting', () => performCleanupRetryInternal()).catch(() => {});
          return sendJson(res, 202, { ok: true, state: 'starting' });
        }

        if (pathname === '/api/runner/start') {
          try {
            const valid = await startRunner(body);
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
              ? runnerSend({ type: 'start-session', id, persona: persona === 'random' ? undefined : persona })
              : action === 'close'
                ? runnerSend({ type: 'stop-session', id })
                : runnerSend({ type: 'set-persona', id, persona });
          if (!sent) return sendJson(res, 409, { ok: false, error: 'runner unavailable' });
          return sendJson(res, 200, { ok: true });
        }

        if (pathname === '/api/runner/stop') {
          await stopRunnerInternal();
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
probeNow().catch(() => {});
setInterval(() => {
  probeNow().catch(() => {});
}, 2000).unref?.();
if (settings.autoStartUmbra) {
  enqueueAction('starting', () => performStartInternal()).catch(() => {});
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
console.log(`[umbra-control] app log: ${APP_LOG_FILE}`);
console.log(`[umbra-control] tor log: ${TOR_LOG_FILE}`);
console.log(`[umbra-control] tor data dir: ${parseTorrcDataDir()}`);
console.log(`[umbra-control] runner log: ${RUNNER_LOG_FILE}`);
console.log(`[umbra-control] control log: ${CONTROL_LOG_FILE}`);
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
    try {
      await Promise.race([
        enqueueAction('stopping', () => performStopInternal()),
        sleep(12_000),
      ]);
    } catch {
      /* shutting down anyway */
    }
    process.exit(0);
  });
}
