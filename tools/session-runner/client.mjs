// Protocol-faithful Umbra lobby client for the session runner.
// Mirrors public/app.js exactly: cookie jar per session, nick via
// /r/<slug>/nick, long-poll with since cursor + v version, throttled act=1
// activity flag, vis=0/1 visibility reports, idempotent sends with client
// message ids, and the leave beacon payload. Lobby only — this client has
// no code paths for /mod, /drop, or room creation.
import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function b64u(bytes) {
  return Buffer.from(bytes).toString('base64url');
}

const LOCAL_ADJECTIVES = ['quiet', 'amber', 'hollow', 'velvet', 'distant', 'pale', 'slow', 'hidden', 'silent', 'soft', 'copper', 'misty', 'still', 'winter', 'paper', 'silver'];
const LOCAL_NOUNS = ['moth', 'fern', 'ember', 'willow', 'river', 'stone', 'cloud', 'candle', 'meadow', 'otter', 'raven', 'field', 'dust', 'petal', 'wren', 'frost'];

export function localRandomHandle() {
  const a = LOCAL_ADJECTIVES[Math.floor(Math.random() * LOCAL_ADJECTIVES.length)];
  const n = LOCAL_NOUNS[Math.floor(Math.random() * LOCAL_NOUNS.length)];
  return `${a}-${n}`;
}

// Next explicit candidate after a "taken" rejection: bump a numeric
// suffix (…-2, …-3) staying within the 20-char name limit.
export function bumpCandidate(candidate) {
  const match = /^(.*)-(\d+)$/.exec(candidate);
  if (match) return `${match[1]}-${Number(match[2]) + 1}`.slice(0, 20);
  return `${String(candidate).slice(0, 17)}-2`;
}

export class HttpStatusError extends Error {
  constructor(status, data, path) {
    super(`HTTP ${status} for ${path}`);
    this.status = status;
    this.data = data;
  }
}

export class SessionClient {
  constructor({
    baseUrl,
    agent = null,
    mode = 'direct',
    budgetPerMin = 60,
    onMetric = null,
    pollTimeoutMs = null,
    requestTimeoutMs = null,
  }) {
    this.base = new URL(baseUrl);
    this.agent = agent;
    this.mode = mode;
    this.budgetPerMin = Math.max(1, Math.floor(budgetPerMin) || 60);
    this.onMetric = onMetric;
    this.pollTimeoutMs = pollTimeoutMs || (mode === 'tor' ? 60_000 : 40_000);
    this.requestTimeoutMs = requestTimeoutMs || (mode === 'tor' ? 30_000 : 20_000);

    this.jar = new Map();
    this.sid = null;
    this.handle = null;
    this.color = null;
    this.cursor = 0;
    this.version = -1;
    this.cleared = 0;
    this.visible = true;
    this.pendingActivity = false;
    this.lastActivityMark = 0;
    this.lastInteractionAt = null;
    this.joinedAt = null;
    this.sentActivityOnce = false;
    this.requestTimes = [];
  }

  cookieHeader() {
    return [...this.jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  storeCookies(setCookie) {
    for (const header of setCookie || []) {
      const pair = String(header).split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) this.jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    const sid = this.jar.get('umbra_sid');
    if (sid) this.sid = sid;
  }

  async waitBudget() {
    for (;;) {
      const now = Date.now();
      this.requestTimes = this.requestTimes.filter((t) => now - t < 60_000);
      if (this.requestTimes.length < this.budgetPerMin) return;
      const wait = Math.min(5_000, Math.max(50, this.requestTimes[0] + 60_000 - now));
      await sleep(wait);
    }
  }

  request(method, path, { json = null, timeoutMs = null } = {}) {
    const run = async () => {
      await this.waitBudget();
      this.requestTimes.push(Date.now());
      const started = Date.now();
      const bodyText = json === null ? null : JSON.stringify(json);
      const headers = {};
      const cookie = this.cookieHeader();
      if (cookie) headers.cookie = cookie;
      if (bodyText !== null) {
        headers['content-type'] = 'application/json';
        headers['content-length'] = Buffer.byteLength(bodyText);
      }
      const timeout = timeoutMs || this.requestTimeoutMs;
      const transport = this.base.protocol === 'https:' ? https : http;

      return await new Promise((resolve, reject) => {
        const req = transport.request(
          {
            protocol: this.base.protocol,
            hostname: this.base.hostname,
            port: this.base.port || (this.base.protocol === 'https:' ? 443 : 80),
            path,
            method,
            headers,
            agent: this.agent || false,
          },
          (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
              const buf = Buffer.concat(chunks);
              this.storeCookies(res.headers['set-cookie']);
              const metric = {
                mode: this.mode,
                method,
                path: path.split('?')[0],
                status: res.statusCode,
                error: null,
                latencyMs: Date.now() - started,
                bytes: buf.length,
                at: Date.now(),
              };
              this.onMetric?.(metric);
              let data = null;
              const text = buf.toString('utf8');
              try {
                data = JSON.parse(text);
              } catch {
                data = text;
              }
              resolve({ status: res.statusCode, data, text, headers: res.headers, metric });
            });
          },
        );
        req.setTimeout(timeout, () => {
          const err = new Error(`timed out after ${timeout}ms`);
          err.code = 'ETIMEDOUT';
          req.destroy(err);
        });
        req.on('error', (err) => {
          this.onMetric?.({
            mode: this.mode,
            method,
            path: path.split('?')[0],
            status: 0,
            error: err.code || err.message,
            latencyMs: Date.now() - started,
            bytes: 0,
            at: Date.now(),
          });
          reject(err);
        });
        if (bodyText !== null) req.write(bodyText);
        req.end();
      });
    };
    return run();
  }

  // Browser-equivalent: at most one pending flag per 15s window.
  markActivity() {
    const t = Date.now();
    if (t - this.lastActivityMark >= 15_000) {
      this.pendingActivity = true;
      this.lastActivityMark = t;
      this.lastInteractionAt = t;
    }
  }

  setVisible(visible) {
    this.visible = Boolean(visible);
  }

  resync() {
    this.cursor = 0;
    this.version = -1;
  }

  async join(desiredNick = null) {
    const res = await this.request('GET', '/r/lobby');
    if (res.status >= 400) throw new HttpStatusError(res.status, res.data, '/r/lobby');
    // The room now opens on a name screen: no name exists until one is
    // claimed. Prefer the caller's explicit choice, then the screen's
    // server suggestion, then a locally generated explicit name. If the
    // candidate is taken, pick another and try again.
    let candidate = desiredNick || null;
    if (!candidate) {
      const match = String(res.text).match(/name="nick"[^>]*value="([^"]+)"/);
      if (match) candidate = match[1];
    }
    if (!candidate) candidate = localRandomHandle();
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const data = await this.setNick(candidate);
      if (data && data.ok) {
        this.handle = data.handle;
        this.joinedAt = Date.now();
        this.lastInteractionAt = this.joinedAt;
        return this.handle;
      }
      candidate = bumpCandidate(candidate);
    }
    throw new Error(`could not claim a name (last tried ${candidate})`);
  }

  async setNick(nick) {
    const res = await this.request('POST', '/r/lobby/nick', { json: { nick } });
    const data = res.data && typeof res.data === 'object' ? res.data : {};
    if (data.ok) {
      this.handle = data.handle;
      if (Number.isInteger(data.color)) this.color = data.color;
      this.lastInteractionAt = Date.now();
    }
    return data;
  }

  pollPath(withActivity) {
    const parts = [
      `since=${encodeURIComponent(String(this.cursor))}`,
      `v=${encodeURIComponent(String(this.version))}`,
    ];
    if (this.sid) parts.push(`sid=${encodeURIComponent(this.sid)}`);
    if (this.handle) parts.push(`nick=${encodeURIComponent(this.handle)}`);
    if (Number.isInteger(this.color)) parts.push(`c=${this.color}`);
    parts.push(`vis=${this.visible ? '1' : '0'}`);
    if (withActivity) parts.push('act=1');
    return `/r/lobby/poll?${parts.join('&')}`;
  }

  async pollOnce() {
    const sentActivity = this.pendingActivity;
    this.pendingActivity = false;
    let res;
    try {
      res = await this.request('GET', this.pollPath(sentActivity), {
        timeoutMs: this.pollTimeoutMs,
      });
    } catch (err) {
      if (sentActivity) this.pendingActivity = true;
      throw err;
    }
    if (sentActivity) {
      this.sentActivityOnce = true;
    }
    if (res.status === 403) return { banned: true, data: res.data };
    if (res.status >= 400) {
      if (sentActivity) this.pendingActivity = true;
      throw new HttpStatusError(res.status, res.data, '/r/lobby/poll');
    }
    const data = res.data && typeof res.data === 'object' ? res.data : {};
    if (typeof data.sid === 'string') {
      this.sid = data.sid;
      this.jar.set('umbra_sid', data.sid);
    }
    if (Number.isFinite(Number(data.cleared)) && Number(data.cleared) > this.cleared) {
      this.cleared = Number(data.cleared);
      this.cursor = 0;
    }
    if (Array.isArray(data.messages)) {
      for (const m of data.messages) {
        if (m && Number.isFinite(Number(m.id))) {
          this.cursor = Math.max(this.cursor, Number(m.id));
        }
      }
    }
    if (Number.isFinite(Number(data.v))) this.version = Number(data.v);
    if (data.you && typeof data.you === 'object') {
      if (data.you.handle) this.handle = data.you.handle;
      if (Number.isInteger(data.you.color)) this.color = data.you.color;
    }
    return data;
  }

  async send(text, { retries = 3 } = {}) {
    this.markActivity();
    const cid = b64u(randomBytes(12));
    let lastErr = null;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const res = await this.request('POST', '/r/lobby/send', {
          json: { cid, m: { p: text } },
        });
        if (res.status === 200) {
          this.lastInteractionAt = Date.now();
          return { ok: true, ...res.data };
        }
        lastErr = new HttpStatusError(res.status, res.data, '/r/lobby/send');
        if ((res.status === 429 || res.status === 503) && attempt < retries) {
          await sleep(1000 + Math.random() * 2000);
          continue;
        }
        return { ok: false, status: res.status, data: res.data, cid };
      } catch (err) {
        lastErr = err;
        if (attempt < retries) {
          await sleep(500 + Math.random() * 1500);
          continue;
        }
      }
    }
    throw lastErr || new Error('send failed');
  }

  async leave() {
    try {
      await this.request('POST', '/r/lobby/leave', {
        json: { sid: this.sid || undefined },
        timeoutMs: 5000,
      });
    } catch {
      /* the beacon is best-effort, exactly like navigator.sendBeacon */
    }
  }
}
