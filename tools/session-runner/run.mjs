// Tor Session Runner: lightweight simulated visitors for one Umbra lobby.
// Built-ins only for HTTP/SOCKS. Run `node tools/session-runner/run.mjs --help`.
import http from 'node:http';
import readline from 'node:readline';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import { Socks5Agent, parseSocksEndpoint } from './socks.mjs';
import { SessionClient } from './client.mjs';
import {
  PERSONAS,
  personaFor,
  chattyIntervalMs,
  chattyFirstDelayMs,
  lurkerActivityMs,
  flakyDropMs,
  flakyDelayMs,
  leaverStayMs,
  leaverReturnMs,
  jitteredBackoffMs,
} from './personas.mjs';
import {
  DEFAULT_THRESHOLDS,
  expectedPresenceState,
  compareSnapshots,
  MessageTracker,
  summarizeLatencies,
} from './checker.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_SESSIONS = 5;

export function parseDurationMs(value) {
  const m = /^(\d+(?:\.\d+)?)(s|m|h)?$/.exec(String(value).trim());
  if (!m) throw new Error(`invalid duration: ${value}`);
  const n = Number(m[1]);
  const unit = m[2] || 's';
  return Math.round(n * (unit === 'h' ? 3600_000 : unit === 'm' ? 60_000 : 1000));
}

export function parseArgs(argv = process.argv.slice(2)) {
  const opts = {
    sessions: 3,
    scenario: 'mixed',
    duration: '10m',
    direct: false,
    target: null,
    socks: '127.0.0.1:9050',
    maxRequestsPerMin: 60,
    timeScale: 1,
    persona: null,
    control: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    // --direct is an undocumented CLI diagnostic only (loopback bypass);
    // the dashboard/control protocol always runs through Tor.
    if (arg === '--direct') { opts.direct = true; continue; }
    if (arg === '--control') { opts.control = true; continue; }
    const eq = arg.indexOf('=');
    const key = eq >= 0 ? arg.slice(0, eq) : arg;
    const value = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
    switch (key) {
      case '--sessions': opts.sessions = Number(value); break;
      case '--scenario': opts.scenario = value; break;
      case '--duration': opts.duration = value; break;
      case '--target': opts.target = value; break;
      case '--socks': opts.socks = value; break;
      case '--max-requests-per-min': opts.maxRequestsPerMin = Number(value); break;
      case '--time-scale': opts.timeScale = Number(value); break;
      case '--persona': opts.persona = value; break;
      default: throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}


// UMBRA_HOME is the data directory itself (default $HOME/.umbra); expand "~"
// and reject relative values, exactly like the control server.
export function resolveUmbraHome(env = process.env) {
  const raw = String(env.UMBRA_HOME || '').trim();
  if (!raw) return path.join(os.homedir(), '.umbra');
  let expanded = raw;
  if (expanded === '~') expanded = os.homedir();
  else if (expanded.startsWith('~/')) expanded = path.join(os.homedir(), expanded.slice(2));
  if (!path.isAbsolute(expanded)) {
    throw new Error(`UMBRA_HOME must be an absolute path or ~/... (got "${raw}")`);
  }
  return path.resolve(expanded);
}

function expandConfiguredPath(value, fallback) {
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  let expanded = raw;
  if (expanded === '~') expanded = os.homedir();
  else if (expanded.startsWith('~/')) expanded = path.join(os.homedir(), expanded.slice(2));
  if (!path.isAbsolute(expanded)) {
    throw new Error(`configured path must be absolute or ~/... (got "${raw}")`);
  }
  return path.resolve(expanded);
}

export function resolveAllowedOnion() {
  const candidates = [
    process.env.UMBRA_ONION_ADDRESS,
    process.env.ONION_ADDRESS,
  ];
  const files = [
    process.env.ONION_HOSTNAME_FILE
      ? expandConfiguredPath(process.env.ONION_HOSTNAME_FILE, '')
      : null,
    path.join(resolveUmbraHome(), 'tor', 'hostname'),
  ];
  for (const candidate of candidates) {
    const text = String(candidate || '').trim();
    if (/^[a-z2-7]{56}\.onion$/.test(text)) return text;
  }
  for (const file of files) {
    if (!file) continue;
    try {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (/^[a-z2-7]{56}\.onion$/.test(text)) return text;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

export function validateTargetUrl(rawUrl, mode, allowedOnion) {
  const url = new URL(rawUrl);
  if (url.protocol !== 'http:') throw new Error('only http:// targets are supported');
  if (mode === 'direct') {
    if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) {
      throw new Error(`refusing direct target ${url.hostname}: only localhost is allowed`);
    }
  } else if (mode === 'tor') {
    if (!allowedOnion || url.hostname !== allowedOnion) {
      throw new Error(`refusing onion ${url.hostname}: only your own instance (${allowedOnion || 'unknown'}) is allowed`);
    }
  } else {
    throw new Error(`unknown mode: ${mode}`);
  }
  return url;
}

function thresholdsFromEnv() {
  const num = (name, fallback) => {
    const v = Number(process.env[name]);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
  };
  return {
    joinedMs: num('UMBRA_JOINED_MS', DEFAULT_THRESHOLDS.joinedMs),
    activeMs: num('UMBRA_ACTIVE_MS', DEFAULT_THRESHOLDS.activeMs),
    awaySilenceMs: num('UMBRA_AWAY_MS', DEFAULT_THRESHOLDS.awaySilenceMs),
    goneMs: num('UMBRA_GONE_MS', DEFAULT_THRESHOLDS.goneMs),
    abandonMs: num('UMBRA_ABANDON_MS', DEFAULT_THRESHOLDS.abandonMs),
    leaveGraceMs: num('UMBRA_LEAVE_GRACE_MS', DEFAULT_THRESHOLDS.leaveGraceMs),
  };
}

function torrcHint() {
  const torrc = path.join(resolveUmbraHome(), 'torrc');
  try {
    const text = fs.readFileSync(torrc, 'utf8');
    const hasSocks = /^\s*SocksPort\s+127\.0\.0\.1:9050\b/m.test(text);
    const isolated = /^\s*IsolateSOCKSAuth\s+1\b/m.test(text);
    if (hasSocks && isolated) return null;
    return torrc;
  } catch {
    return null;
  }
}

let stopping = false;
async function sleepInterruptible(ms) {
  const end = Date.now() + ms;
  while (!stopping) {
    const remain = end - Date.now();
    if (remain <= 0) return;
    await sleep(Math.min(250, remain));
  }
}

class RunnerSession {
  constructor({ index, localIndex, mode, target, socks, persona, scenario, timeScale, budgetPerMin, tracker, disagreements, lifecycle }) {
    this.index = index;
    this.localIndex = localIndex;
    this.mode = mode;
    this.persona = persona;
    this.scenario = scenario;
    this.timeScale = timeScale;
    this.tracker = tracker;
    this.disagreements = disagreements;
    this.lifecycle = lifecycle;
    this.nick = `${persona}-${localIndex + 1}`.slice(0, 20);
    this.key = `${mode}-${localIndex}-${this.nick}`;
    this.metrics = [];
    this.lastSnapshot = null;
    this.lastPollAt = 0;
    this.lastLatencyMs = null;
    this.consecutiveFailures = 0;
    this.stopped = false;
    this.stopPolling = false;
    this.left = false;
    this.leftAtLocal = null;
    this.dropUntil = 0;
    this.startedAt = 0;
    this.nextSendAt = 0;
    this.nextActAt = 0;
    this.nextDropAt = 0;
    this.hideAt = 0;
    this.hiddenSince = null;
    this.hiddenStopAt = 0;
    this.hiddenReturnAt = 0;
    this.leaveAt = 0;
    this.returnAt = 0;
    this.sendCounter = 0;
    this.prevExpected = null;
    this.expectedSince = 0;
    this.prevObserved = null;
    this.lastLifecycleKey = null;

    const agent =
      mode === 'tor'
        ? new Socks5Agent(
            socks.host,
            socks.port,
            `runner-${localIndex}-${randomBytes(6).toString('hex')}`,
            randomBytes(12).toString('hex'),
          )
        : null;

    this.client = new SessionClient({
      baseUrl: target,
      agent,
      mode,
      budgetPerMin,
      onMetric: (m) => {
        this.metrics.push(m);
        this.lastLatencyMs = m.latencyMs;
      },
    });
  }

  scaled(ms) {
    return Math.max(0, Math.round(ms * this.timeScale));
  }

  scheduleFrom(now) {
    const s = (ms) => this.scaled(ms);
    switch (this.persona) {
      case 'chatty':
        this.nextSendAt = now + s(chattyFirstDelayMs());
        break;
      case 'lurker':
        this.nextActAt = now + s(lurkerActivityMs());
        break;
      case 'tab-hider':
        this.hideAt = now + s(30_000);
        break;
      case 'flaky':
        this.nextDropAt = now + s(45_000);
        break;
      case 'leaver':
        this.leaveAt =
          now +
          s(this.scenario === 'slow-bleed' ? 30_000 + this.localIndex * 45_000 : leaverStayMs());
        break;
      default:
        break;
    }
  }

  async start() {
    this.startedAt = Date.now();
    this.scheduleFrom(this.startedAt);
    let lastErr = null;
    for (let attempt = 0; attempt < 5 && !stopping; attempt += 1) {
      try {
        // The name-squatter persona deliberately tries one contested
        // name first; the client falls back to a free variant on "taken".
        await this.client.join(this.persona === 'name-squatter' ? 'squatter-target' : this.nick);
        return true;
      } catch (err) {
        lastErr = err;
        await sleepInterruptible(1000 * (attempt + 1));
      }
    }
    this.stopped = true;
    this.joinError = lastErr ? String(lastErr.message || lastErr) : 'join failed';
    return false;
  }

  async stopSession() {
    this.stopped = true;
    this.stopPolling = true;
    try {
      await this.client.leave();
    } catch {
      /* best-effort, like the beacon */
    }
  }

  setPersona(persona) {
    this.persona = persona;
    this.scheduleFrom(Date.now());
  }

  async personaTick(now) {
    switch (this.persona) {
      case 'chatty': {
        if (now >= this.nextSendAt) {
          this.client.markActivity();
          this.sendCounter += 1;
          try {
            await this.client.send(`chatty ${this.nick} #${this.sendCounter} ${new Date().toISOString()}`);
          } catch {
            /* poll loop / metrics already record the failure */
          }
          this.nextSendAt = Date.now() + this.scaled(chattyIntervalMs());
        }
        break;
      }
      case 'lurker': {
        if (now >= this.nextActAt) {
          this.client.markActivity();
          this.nextActAt = now + this.scaled(lurkerActivityMs());
        }
        break;
      }
      case 'tab-hider': {
        if (this.hiddenSince == null && now >= this.hideAt) {
          this.client.setVisible(false);
          this.hiddenSince = now;
          this.hiddenStopAt = now + this.scaled(5 * 60 * 1000);
          this.hiddenReturnAt = now + this.scaled(7 * 60 * 1000);
        } else if (this.hiddenSince != null && !this.stopPolling && now >= this.hiddenStopAt) {
          this.stopPolling = true; // real client: no network at all while hidden
        } else if (this.hiddenSince != null && this.stopPolling && now >= this.hiddenReturnAt) {
          this.client.setVisible(true);
          this.client.resync();
          this.stopPolling = false;
          this.hiddenSince = null;
          this.hideAt = now + this.scaled(30_000);
        }
        break;
      }
      case 'flaky': {
        if (now >= this.nextDropAt && now >= this.dropUntil) {
          this.dropUntil = now + this.scaled(flakyDropMs());
          this.nextDropAt = this.dropUntil + this.scaled(45_000);
        }
        break;
      }
      case 'leaver': {
        if (!this.left && now >= this.leaveAt) {
          await this.client.leave();
          this.left = true;
          this.leftAtLocal = Date.now();
          this.stopPolling = true;
          this.returnAt = Date.now() + this.scaled(leaverReturnMs());
        } else if (this.left && now >= this.returnAt) {
          try {
            await this.client.join(this.nick);
          } catch {
            /* next persona tick retries via the schedule below */
            this.returnAt = Date.now() + this.scaled(10_000);
            break;
          }
          this.left = false;
          this.leftAtLocal = null;
          this.stopPolling = false;
          this.leaveAt = Date.now() + this.scaled(leaverStayMs());
        }
        break;
      }
      default:
        break;
    }
  }

  observeLifecycle(data, at) {
    const me = (data.presence?.members || []).find((m) => m.handle === this.client.handle);
    const observed = me?.state || 'left';
    const expected = expectedPresenceState(
      {
        joinedAt: this.client.joinedAt,
        lastSeen: at,
        lastActiveAt: this.client.lastInteractionAt,
        visible: this.client.visible,
        hasActivitySignal: this.client.sentActivityOnce,
        leftAt: this.leftAtLocal,
      },
      at,
      this.thresholds,
    );

    if (this.prevExpected == null) this.prevExpected = expected;
    if (expected !== this.prevExpected) {
      this.prevExpected = expected;
      this.expectedSince = at;
    }
    if (this.prevObserved != null && observed !== this.prevObserved && observed === expected) {
      const delayMs = at - this.expectedSince;
      if (delayMs >= 0) this.lifecycle.transitionDelays.push(delayMs);
    }
    this.prevObserved = observed;

    const key = `${expected}|${observed}`;
    if (expected !== observed && key !== this.lastLifecycleKey) {
      this.lastLifecycleKey = key;
      this.lifecycle.mismatches.push({
        at: new Date(at).toISOString(),
        session: this.key,
        nick: this.client.handle,
        expected,
        observed,
      });
    }
    if (expected === observed) this.lastLifecycleKey = null;
    this.selfState = observed;
  }

  async pollLoop() {
    while (!stopping && !this.stopped) {
      if (this.stopPolling || this.left || Date.now() < this.dropUntil) {
        await sleepInterruptible(250);
        continue;
      }
      if (this.persona === 'flaky') {
        await sleepInterruptible(this.scaled(flakyDelayMs()));
        if (stopping || this.stopped) break;
      }
      let data;
      try {
        data = await this.client.pollOnce();
      } catch {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= 10) {
          this.stopped = true;
          break;
        }
        await sleepInterruptible(jitteredBackoffMs(this.consecutiveFailures));
        continue;
      }
      if (data && data.banned) {
        this.stopped = true;
        break;
      }
      this.consecutiveFailures = 0;
      this.lastPollAt = Date.now();
      this.lastSnapshot = {
        sessionId: this.key,
        at: this.lastPollAt,
        presence: data.presence || { members: [] },
      };
      this.tracker.record(this.key, data.messages || [], this.lastPollAt);
      this.observeLifecycle(data, this.lastPollAt);
      await sleepInterruptible(150);
    }
  }

  async actionLoop() {
    while (!stopping && !this.stopped) {
      try {
        await this.personaTick(Date.now());
      } catch {
        /* persona actions are best-effort; metrics record failures */
      }
      await sleepInterruptible(400);
    }
  }

  seenCount() {
    let n = 0;
    for (const rec of this.tracker.byId.values()) {
      if (rec.seenAt.has(this.key)) n += 1;
    }
    return n;
  }

  summary() {
    return {
      id: this.directoryId || this.key,
      key: this.key,
      persona: this.persona,
      mode: this.mode,
      nick: this.client.handle,
      stopped: this.stopped,
      errors: this.metrics.filter((m) => m.error || m.status >= 400).length,
      requests: this.metrics.length,
      lastLatencyMs: this.lastLatencyMs,
      seen: this.seenCount(),
      lastState: this.selfState || null,
    };
  }
}


async function runControlMode(opts, { directTarget, torTarget, socks, thresholds, tracker, disagreements, lifecycle }) {
  const sessions = new Map();
  let seq = 0;
  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
  const snapshot = () => ({
    type: 'tick',
    sessions: [...sessions.values()].map((s) => s.summary()),
    disagreements,
    lifecycleMismatches: lifecycle.mismatches,
  });
  emit({ type: 'ready', sessions: [] });
  const tickTimer = setInterval(() => emit(snapshot()), 2000);

  let stoppingAll = false;
  async function stopAll() {
    if (stoppingAll) return;
    stoppingAll = true;
    stopping = true;
    clearInterval(tickTimer);
    for (const s of sessions.values()) {
      try { await s.stopSession(); } catch { /* best-effort */ }
    }
    const delivery = tracker.deliveryStats([...sessions.values()].map((s) => s.key));
    emit({
      type: 'summary',
      summary: {
        sessions: [...sessions.values()].map((s) => s.summary()),
        messageDelivery: delivery,
        presenceDisagreements: disagreements.length,
        lifecycleMismatches: lifecycle.mismatches.length,
        longestMessageDelayMs: delivery.longestDelayMs,
      },
    });
    setTimeout(() => process.exit(0), 50);
  }
  process.once('SIGINT', () => { stopAll(); });
  process.once('SIGTERM', () => { stopAll(); });

  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let cmd;
    try {
      cmd = JSON.parse(line);
    } catch {
      emit({ type: 'error', message: 'invalid JSON command' });
      continue;
    }
    try {
      if (cmd.type === 'start-session') {
        const id = typeof cmd.id === 'string' && /^s\d+$/.test(cmd.id) ? cmd.id : `s${seq}`;
        if (sessions.size >= 5) { emit({ type: 'error', message: 'session cap reached' }); continue; }
        if (sessions.has(id)) { emit({ type: 'error', message: `session ${id} already running` }); continue; }
        if (cmd.mode !== undefined) {
          emit({ type: 'error', message: 'mode is not accepted in control mode; sessions always run through Tor' });
          continue;
        }
        const mode = 'tor';
        const persona =
          !cmd.persona || cmd.persona === 'random'
            ? personaFor(sessions.size, opts.scenario)
            : cmd.persona;
        if (!PERSONAS.includes(persona)) { emit({ type: 'error', message: 'invalid persona' }); continue; }
        const target = mode === 'tor' ? torTarget : directTarget;
        if (!target) { emit({ type: 'error', message: 'tor target unavailable' }); continue; }
        const session = new RunnerSession({
          index: seq,
          localIndex: sessions.size,
          mode,
          target,
          socks,
          persona,
          scenario: opts.scenario,
          timeScale: opts.timeScale,
          budgetPerMin: opts.maxRequestsPerMin,
          tracker,
          disagreements,
          lifecycle,
        });
        seq += 1;
        session.thresholds = thresholds;
        session.directoryId = id;
        sessions.set(id, session);
        const ok = await session.start();
        if (ok) {
          session.pollLoop();
          session.actionLoop();
        }
        emit({ type: 'session', session: session.summary() });
        emit(snapshot());
      } else if (cmd.type === 'stop-session') {
        const session = sessions.get(cmd.id);
        if (session) {
          await session.stopSession();
          sessions.delete(cmd.id);
          emit({ type: 'session-removed', id: cmd.id });
          emit(snapshot());
        }
      } else if (cmd.type === 'set-persona') {
        const session = sessions.get(cmd.id);
        if (!session) { emit({ type: 'error', message: 'unknown session' }); continue; }
        if (!PERSONAS.includes(cmd.persona)) { emit({ type: 'error', message: 'invalid persona' }); continue; }
        session.setPersona(cmd.persona);
        emit({ type: 'session', session: session.summary() });
      } else if (cmd.type === 'stop-all') {
        await stopAll();
        return;
      } else if (cmd.type === 'status') {
        emit(snapshot());
      } else {
        emit({ type: 'error', message: `unknown command: ${cmd.type}` });
      }
    } catch (err) {
      emit({ type: 'error', message: String(err?.message || err) });
    }
  }
  await stopAll();
}

function renderLive(sessions, meta) {
  const lines = [
    `tor-session-runner  ${meta.scenario}  sessions=${sessions.length}  elapsed=${Math.round((Date.now() - meta.startedAt) / 1000)}s`,
  ];
  for (const s of sessions) {
    const errors = s.metrics.filter((m) => m.error || m.status >= 400).length;
    lines.push(
      `${s.nick.padEnd(18)} ${String(s.persona).padEnd(10)} ${s.mode.padEnd(6)} state=${String(s.selfState || '-').padEnd(8)} poll=${s.lastLatencyMs == null ? '-' : `${s.lastLatencyMs}ms`} errors=${errors} seen=${s.seenCount()}`,
    );
  }
  const text = lines.join('\n') + '\n';
  if (process.stdout.isTTY) process.stdout.write('\x1b[2J\x1b[H' + text);
  else process.stdout.write(text);
}

async function main() {
  const opts = parseArgs();
  if (opts.help) {
    console.log(
      'Usage: node tools/session-runner/run.mjs --sessions 5 --scenario mixed --duration 10m [--time-scale 1]  (runs through Tor to your own onion)',
    );
    return;
  }
  if (!Number.isInteger(opts.sessions) || opts.sessions < 1 || opts.sessions > MAX_SESSIONS) {
    throw new Error(`--sessions must be 1..${MAX_SESSIONS} (hard cap)`);
  }
  const durationMs = parseDurationMs(opts.duration);
  const timeScale = Number.isFinite(opts.timeScale) && opts.timeScale > 0 ? opts.timeScale : 1;
  const socks = parseSocksEndpoint(opts.socks);
  const thresholds = thresholdsFromEnv();
  const allowedOnion = resolveAllowedOnion();

  const directTarget = validateTargetUrl(opts.target || 'http://127.0.0.1:3000', 'direct', allowedOnion).toString();
  let torTarget = null;
  if (!opts.direct) {
    if (!allowedOnion) {
      throw new Error(
        'no own onion address found (looked in UMBRA_ONION_ADDRESS, ONION_ADDRESS, ~/.umbra/tor/hostname); refusing to guess a target',
      );
    }
    torTarget = validateTargetUrl(`http://${allowedOnion}/`, 'tor', allowedOnion).toString();
    const hintFile = torrcHint();
    if (hintFile) {
      console.error(
        `warning: ${hintFile} does not look SOCKS-ready. For the runner add (loopback only, hidden service unaffected):\n  SocksPort 127.0.0.1:9050\n  IsolateSOCKSAuth 1\nthen restart Tor.`,
      );
    }
  }

  const descriptors = [];
  const addSessions = (mode, count, target) => {
    for (let i = 0; i < count; i += 1) descriptors.push({ mode, target, localIndex: i });
  };
  if (opts.direct) {
    // CLI diagnostic only (loopback bypass); the dashboard never uses this.
    addSessions('direct', opts.sessions, directTarget);
  } else {
    addSessions('tor', opts.sessions, torTarget);
  }

  const tracker = new MessageTracker();
  const disagreements = [];
  const disagreementKeys = new Set();
  const lifecycle = { mismatches: [], transitionDelays: [] };
  if (opts.control) {
    await runControlMode(opts, { directTarget, torTarget, socks, thresholds, tracker, disagreements, lifecycle });
    return;
  }
  const sessions = descriptors.map((d, index) => {
    const persona = opts.persona || personaFor(d.localIndex, opts.scenario);
    const s = new RunnerSession({
      index,
      localIndex: d.localIndex,
      mode: d.mode,
      target: d.target,
      socks,
      persona,
      scenario: opts.scenario,
      timeScale,
      budgetPerMin: opts.maxRequestsPerMin,
      tracker,
      disagreements,
      lifecycle,
    });
    s.thresholds = thresholds;
    return s;
  });

  const startedAt = Date.now();
  const meta = { scenario: opts.scenario, startedAt };
  let finished = false;
  let finishResolve;
  const finishPromise = new Promise((r) => { finishResolve = r; });

  const liveTimer = setInterval(() => renderLive(sessions, meta), 2000);
  const checkTimer = setInterval(() => {
    const nowMs = Date.now();
    const active = sessions.filter((s) => s.lastSnapshot && nowMs - s.lastPollAt < 45_000 && !s.stopped);
    for (const d of compareSnapshots(active.map((s) => s.lastSnapshot))) {
      const key = `${d.sessionId}|${d.detail}`;
      if (!disagreementKeys.has(key)) {
        disagreementKeys.add(key);
        disagreements.push(d);
      }
    }
    for (const missing of tracker.missing(active.map((s) => s.key), { now: nowMs, graceMs: 30_000 })) {
      for (const sid of missing.missingFrom) {
        const key = `missing:${missing.id}:${sid}`;
        if (!disagreementKeys.has(key)) {
          disagreementKeys.add(key);
          disagreements.push({
            at: new Date(nowMs).toISOString(),
            sessionId: sid,
            detail: `missing message ${missing.id} (${missing.handle || '?'} ${missing.kind || ''})`,
          });
        }
      }
    }
    if (sessions.length && sessions.every((s) => s.stopped)) finish('all-sessions-stopped');
  }, 10_000);

  const durationTimer = setTimeout(() => finish('duration'), durationMs);
  const stopWatcher = setInterval(() => {
    if (sessions.every((s) => s.stopped)) finish('all-sessions-stopped');
  }, 1000);

  async function finish(reason) {
    if (finished) return;
    finished = true;
    stopping = true;
    clearTimeout(durationTimer);
    clearInterval(liveTimer);
    clearInterval(checkTimer);
    clearInterval(stopWatcher);

    await Promise.race([
      Promise.allSettled(sessions.map((s) => s.client.leave())),
      sleep(3000),
    ]);

    const byMode = {};
    for (const mode of ['direct', 'tor']) {
      const metrics = sessions.filter((s) => s.mode === mode).flatMap((s) => s.metrics);
      if (metrics.length) byMode[mode] = summarizeLatencies(metrics);
    }
    const delivery = tracker.deliveryStats(sessions.map((s) => s.key));
    const summary = {
      reason,
      durationMs: Date.now() - startedAt,
      sessions: sessions.map((s) => s.summary()),
      latenciesByMode: byMode,
      presenceDisagreements: disagreements.length,
      lifecycleMismatches: lifecycle.mismatches.length,
      longestTransitionDelayMs: lifecycle.transitionDelays.length ? Math.max(...lifecycle.transitionDelays) : 0,
      messageDelivery: delivery,
      longestMessageDelayMs: delivery.longestDelayMs,
    };

    const logDir = path.join(process.cwd(), 'runner-logs');
    fs.mkdirSync(logDir, { recursive: true });
    const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, '-');
    const logPath = path.join(logDir, `${stamp}.json`);
    const log = {
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: new Date().toISOString(),
      scenario: opts.scenario,
      thresholds,
      sessions: sessions.map((s) => ({
        ...s.summary(),
        nick: s.client.handle,
        metrics: s.metrics.map(({ at, method, path: p, status, error, latencyMs, bytes }) => ({
          at: new Date(at).toISOString(),
          method,
          path: p,
          status,
          error,
          latencyMs,
          bytes,
        })),
      })),
      disagreements,
      lifecycleMismatches: lifecycle.mismatches,
      summary,
    };
    fs.writeFileSync(logPath, JSON.stringify(log, null, 2) + '\n', { mode: 0o600 });

    console.log('SUMMARY ' + JSON.stringify(summary));
    console.log(`log: ${logPath}`);
    finishResolve();
    // In-flight polls may still be holding sockets; exit explicitly so a
    // finished run (duration end / Ctrl+C) never lingers on them.
    setTimeout(() => process.exit(0), 100);
  }

  const onSignal = () => {
    finish('signal').then(() => process.exit(0));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  console.log(
    `tor-session-runner: ${sessions.length} session(s), scenario=${opts.scenario}, duration=${opts.duration}, modes=${[...new Set(sessions.map((s) => s.mode))].join('+')}`,
  );

  const starters = sessions.map(async (s) => {
    const stagger = s.scenario === 'join-storm' ? s.localIndex * 600 : s.localIndex * 400;
    await sleepInterruptible(s.scaled(stagger));
    const ok = await s.start();
    if (!ok) return;
    s.pollLoop();
    s.actionLoop();
  });
  await Promise.allSettled(starters);
  if (sessions.every((s) => s.stopped)) finish('all-sessions-stopped');

  await finishPromise;
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error(`session-runner: ${err?.message || err}`);
    process.exit(1);
  });
}
