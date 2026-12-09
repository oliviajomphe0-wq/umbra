import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { SessionClient } from '../tools/session-runner/client.mjs';
import {
  DEFAULT_THRESHOLDS,
  expectedPresenceState,
  compareSnapshots,
  MessageTracker,
  summarizeLatencies,
} from '../tools/session-runner/checker.mjs';
import {
  personaFor,
  assignPersonas,
  chattyIntervalMs,
  flakyDropMs,
} from '../tools/session-runner/personas.mjs';
import { Socks5Agent } from '../tools/session-runner/socks.mjs';
import { parseDurationMs, validateTargetUrl } from '../tools/session-runner/run.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Persona assignment + timing ranges
// ---------------------------------------------------------------------------
test('persona assignment covers mixed and each scenario', () => {
  assert.deepEqual(assignPersonas(3, 'mixed'), ['chatty', 'lurker', 'idler']);
  assert.equal(personaFor(0, 'join-storm'), 'chatty');
  assert.equal(personaFor(1, 'join-storm'), 'lurker');
  assert.equal(personaFor(0, 'slow-bleed'), 'chatty');
  assert.equal(personaFor(4, 'slow-bleed'), 'leaver');
  assert.equal(personaFor(2, 'reconnect-chaos'), 'flaky');
  assert.deepEqual(assignPersonas(2, 'mixed', 'lurker'), ['lurker', 'lurker']);
});

test('persona timing helpers stay in their documented ranges', () => {
  assert.equal(chattyIntervalMs(() => 0), 20_000);
  assert.ok(chattyIntervalMs(() => 0.999) <= 60_000);
  assert.equal(flakyDropMs(() => 0), 30_000);
  assert.ok(flakyDropMs(() => 0.999) <= 90_000);
});

// ---------------------------------------------------------------------------
// Lifecycle derivation (mirrors the server thresholds)
// ---------------------------------------------------------------------------
test('expectedPresenceState walks joined -> active -> idle -> away -> left', () => {
  const t0 = 1_700_000_000_000;
  const th = DEFAULT_THRESHOLDS;
  const base = {
    joinedAt: t0,
    lastSeen: t0,
    lastActiveAt: t0,
    visible: true,
    hasActivitySignal: true,
    leftAt: null,
  };
  assert.equal(expectedPresenceState(base, t0 + 5_000, th), 'joined');
  assert.equal(expectedPresenceState(base, t0 + 31_000, th), 'active');
  assert.equal(expectedPresenceState({ ...base, lastSeen: t0 + 121_000 }, t0 + 121_000, th), 'idle');
  // Hidden tab: away immediately, left after the abandon window even while polling.
  assert.equal(expectedPresenceState({ ...base, visible: false, lastSeen: t0 + 40_000 }, t0 + 40_000, th), 'away');
  assert.equal(
    expectedPresenceState({ ...base, visible: false, lastSeen: t0 + th.abandonMs + 1000 }, t0 + th.abandonMs + 1000, th),
    'left',
  );
  // Visible + polling never abandons, however quiet.
  assert.equal(
    expectedPresenceState({ ...base, lastSeen: t0 + 20 * 60 * 1000 }, t0 + 20 * 60 * 1000, th),
    'idle',
  );
  // Explicit leave is left right away; 10 min of silence is left too.
  assert.equal(expectedPresenceState({ ...base, leftAt: t0 + 1000 }, t0 + 2000, th), 'left');
  assert.equal(expectedPresenceState({ ...base, lastSeen: t0 }, t0 + th.goneMs + 1, th), 'left');
  // No-JS fallback: polling counts as activity, never idle-with-signal.
  const nojs = { ...base, hasActivitySignal: false, lastSeen: t0 + 300_000 };
  assert.equal(expectedPresenceState(nojs, t0 + 300_000, th), 'active');
});

// ---------------------------------------------------------------------------
// Consistency checker
// ---------------------------------------------------------------------------
test('compareSnapshots flags member/count disagreements only', () => {
  const snap = (sessionId, members, here, away) => ({
    sessionId,
    at: 1000,
    presence: { here, away, n: here, members },
  });
  const a = snap('a', [{ handle: 'x', state: 'active' }, { handle: 'y', state: 'idle' }], 2, 0);
  const same = snap('b', [{ handle: 'y', state: 'idle' }, { handle: 'x', state: 'active' }], 2, 0);
  const diffState = snap('c', [{ handle: 'x', state: 'away' }, { handle: 'y', state: 'idle' }], 1, 1);
  assert.deepEqual(compareSnapshots([a, same]), []);
  assert.equal(compareSnapshots([a, diffState]).length, 1);
  assert.deepEqual(compareSnapshots([a]), []);
});

test('MessageTracker detects duplicates, gaps and delivery delays', () => {
  const tracker = new MessageTracker();
  tracker.record('s1', [{ id: 1, handle: 'x', kind: 'plain' }, { id: 2, handle: 'x', kind: 'plain' }], 1000);
  tracker.record('s2', [{ id: 1, handle: 'x', kind: 'plain' }, { id: 2, handle: 'x', kind: 'plain' }], 1500);
  tracker.record('s1', [{ id: 1, handle: 'x', kind: 'plain' }], 2000); // duplicate delivery
  assert.equal(tracker.duplicates, 1);

  const missing = tracker.missing(['s1', 's2', 's3'], { now: 40_000, graceMs: 30_000 });
  assert.equal(missing.length, 2);
  assert.deepEqual(missing[0].missingFrom, ['s3']);

  const stats = tracker.deliveryStats(['s1', 's2']);
  assert.equal(stats.messages, 2);
  assert.equal(stats.delivered, 4);
  assert.equal(stats.rate, 1);
  assert.equal(stats.longestDelayMs, 500);

  assert.equal(summarizeLatencies([{ latencyMs: 10, status: 200 }, { latencyMs: 30, status: 500 }]).p95, 30);
});

// ---------------------------------------------------------------------------
// Target allowlist
// ---------------------------------------------------------------------------
test('target validation refuses anything but my onion or loopback', () => {
  const onion = `${'a'.repeat(56)}.onion`;
  assert.equal(validateTargetUrl(`http://${onion}/`, 'tor', onion).hostname, onion);
  assert.throws(() => validateTargetUrl('http://evil.example/', 'tor', onion));
  assert.throws(() => validateTargetUrl(`http://${'b'.repeat(56)}.onion/`, 'tor', onion));
  assert.throws(() => validateTargetUrl('http://127.0.0.1:3000/', 'tor', onion));
  assert.equal(validateTargetUrl('http://127.0.0.1:3000/', 'direct', onion).port, '3000');
  assert.equal(validateTargetUrl('http://localhost:4311/', 'direct', onion).port, '4311');
  assert.throws(() => validateTargetUrl('http://example.com/', 'direct', onion));
});

test('parseDurationMs handles s/m/h and plain seconds', () => {
  assert.equal(parseDurationMs('60s'), 60_000);
  assert.equal(parseDurationMs('10m'), 600_000);
  assert.equal(parseDurationMs('2h'), 7_200_000);
  assert.equal(parseDurationMs('45'), 45_000);
  assert.throws(() => parseDurationMs('soon'));
});

// ---------------------------------------------------------------------------
// Mock server: protocol fidelity of SessionClient
// ---------------------------------------------------------------------------
async function startMockServer() {
  const requests = [];
  const messages = [];
  const byCid = new Map();
  let seq = 0;
  let nick = 'mock-random';
  let failNextSend = false;
  let leaveBody = null;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyText = Buffer.concat(chunks).toString('utf8');
      let body = {};
      try { body = JSON.parse(bodyText || '{}'); } catch { body = {}; }
      const url = new URL(req.url, 'http://mock');
      requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, cookie: req.headers.cookie || '' });
      const json = (obj, status = 200, extra = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...extra });
        res.end(JSON.stringify(obj));
      };

      if (req.method === 'GET' && url.pathname === '/r/lobby') {
        res.writeHead(200, {
          'content-type': 'text/html',
          'set-cookie': 'umbra_sid=mocktoken123456; HttpOnly; Path=/; SameSite=Strict',
        });
        res.end(`<input name="handle" value="${nick}">`);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/r/lobby/nick') {
        nick = body.nick;
        json({ ok: true, handle: nick, color: 2 });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/r/lobby/poll') {
        const since = Number(url.searchParams.get('since') || 0);
        json({
          ok: true,
          sid: 'mocktoken123456',
          v: 7,
          cursor: seq,
          messages: messages.filter((m) => m.id > since),
          removed: [],
          cleared: 0,
          presence: { n: 1, here: 1, away: 0, members: [{ handle: nick, state: 'active' }] },
          you: { handle: nick, color: 2, mod: false, muted: false },
        });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/r/lobby/send') {
        if (failNextSend) {
          failNextSend = false;
          json({ ok: false, error: 'slow down' }, 429);
          return;
        }
        if (byCid.has(body.cid)) {
          json({ ok: true, id: byCid.get(body.cid), duplicate: true });
          return;
        }
        seq += 1;
        byCid.set(body.cid, seq);
        messages.push({ id: seq, handle: nick, color: 2, kind: 'plain', text: body.m?.p || '', ts: Date.now() });
        json({ ok: true, id: seq });
        return;
      }
      if (req.method === 'POST' && url.pathname === '/r/lobby/leave') {
        leaveBody = body;
        json({ ok: true });
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'nope' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    port: server.address().port,
    requests,
    messages,
    setFailNextSend: (v) => { failNextSend = v; },
    getLeaveBody: () => leaveBody,
    async stop() {
      await new Promise((r) => server.close(r));
    },
  };
}

test('SessionClient mirrors the real client (jar, nick, act throttle, vis, idempotent send, leave)', async () => {
  const mock = await startMockServer();
  try {
    const client = new SessionClient({
      baseUrl: `http://127.0.0.1:${mock.port}`,
      budgetPerMin: 600,
      pollTimeoutMs: 5000,
    });

    const handle = await client.join('alice');
    assert.equal(handle, 'alice');
    assert.equal(client.jar.get('umbra_sid'), 'mocktoken123456');
    assert.ok(mock.requests.some((r) => r.path === '/r/lobby/nick' && r.body.nick === 'alice'));

    client.markActivity();
    client.markActivity(); // inside the 15s throttle: still one flag
    await client.pollOnce();
    let polls = mock.requests.filter((r) => r.path === '/r/lobby/poll');
    assert.equal(polls[0].query.act, '1');
    assert.equal(polls[0].query.vis, '1');
    assert.equal(polls[0].query.sid, 'mocktoken123456');
    assert.equal(polls[0].query.nick, 'alice');
    assert.ok(polls[0].cookie.includes('umbra_sid=mocktoken123456'));

    await client.pollOnce();
    polls = mock.requests.filter((r) => r.path === '/r/lobby/poll');
    assert.equal(polls[1].query.act, undefined, 'activity flag consumed once');

    client.lastActivityMark = Date.now() - 16_000;
    client.markActivity();
    client.setVisible(false);
    await client.pollOnce();
    polls = mock.requests.filter((r) => r.path === '/r/lobby/poll');
    assert.equal(polls[2].query.act, '1');
    assert.equal(polls[2].query.vis, '0');

    // 429 then retry with the SAME cid stores exactly one message.
    mock.setFailNextSend(true);
    const sent = await client.send('hello mock', { retries: 2 });
    assert.equal(sent.ok, true);
    assert.equal(mock.messages.length, 1);
    assert.equal(mock.messages[0].text, 'hello mock');
    const sendCids = mock.requests.filter((r) => r.path === '/r/lobby/send').map((r) => r.body.cid);
    assert.equal(sendCids.length, 2);
    assert.equal(sendCids[0], sendCids[1], 'retry reuses the client message id');

    await client.leave();
    assert.equal(mock.getLeaveBody().sid, 'mocktoken123456');

    // None of the forbidden surfaces were touched.
    assert.ok(!mock.requests.some((r) => /\/mod|\/drop|\/rooms/.test(r.path)));
  } finally {
    await mock.stop();
  }
});

// ---------------------------------------------------------------------------
// SOCKS5 agent against a fake proxy + local target
// ---------------------------------------------------------------------------
test('Socks5Agent authenticates and tunnels to the target', async () => {
  const target = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('via socks');
  });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const targetPort = target.address().port;

  let seenAuth = null;
  const proxy = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    let stage = 0;
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (stage === 0) {
          if (buf.length < 2) return;
          const greetingLen = 2 + buf[1];
          if (buf.length < greetingLen) return;
          buf = buf.subarray(greetingLen);
          socket.write(Buffer.from([5, 2])); // require username/password
          stage = 1;
          continue;
        }
        if (stage === 1) {
          if (buf.length < 2) return;
          const ulen = buf[1];
          if (buf.length < 2 + ulen + 1) return;
          const user = buf.subarray(2, 2 + ulen).toString();
          const plen = buf[2 + ulen];
          if (buf.length < 3 + ulen + plen) return;
          const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString();
          seenAuth = { user, pass };
          buf = buf.subarray(3 + ulen + plen);
          socket.write(Buffer.from([1, 0]));
          stage = 2;
          continue;
        }
        if (stage === 3) return; // relaying: bytes are buffered in buf until upstream opens
        // stage 2: CONNECT request (domain form)
        if (buf.length < 5) return;
        const hlen = buf[4];
        if (buf.length < 5 + hlen + 2) return;
        buf = buf.subarray(5 + hlen + 2);
        stage = 3;
        const upstream = net.connect(targetPort, '127.0.0.1', () => {
          socket.write(Buffer.concat([Buffer.from([5, 0, 0, 3, 10]), Buffer.from('fake.onion'), Buffer.from([0, 80])]));
          if (buf.length) upstream.write(buf);
          socket.removeAllListeners('data');
          socket.pipe(upstream);
          upstream.pipe(socket);
        });
        upstream.on('error', () => socket.destroy());
        return;
      }
    });
    socket.on('error', () => {});
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const proxyPort = proxy.address().port;

  try {
    const agent = new Socks5Agent('127.0.0.1', proxyPort, 'runner-test', 'secret-test');
    const body = await new Promise((resolve, reject) => {
      const req = http.get({ hostname: 'fake.onion', port: 80, path: '/', agent }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve(Buffer.concat(chunks).toString()));
      });
      req.on('error', reject);
    });
    assert.equal(body, 'via socks');
    assert.deepEqual(seenAuth, { user: 'runner-test', pass: 'secret-test' });
  } finally {
    proxy.close();
    await new Promise((r) => target.close(r));
  }
});

// ---------------------------------------------------------------------------
// Integration: 3 sessions, --direct, 60s against the real server
// ---------------------------------------------------------------------------
test('integration: 3 direct sessions run 60s and write a clean log', async () => {
  const { spawn: spawnServer } = await import('node:child_process');
  const free = () => new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
  const mainPort = await free();
  const healthPort = await free();
  const server = spawnServer(process.execPath, ['server/index.js'], {
    cwd: root,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(mainPort),
      HEALTH_PORT: String(healthPort),
      UMBRA_POLL_MS: '3000',
      ONION_ADDRESS: `${'a'.repeat(56)}.onion`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        const r = await fetch(`http://127.0.0.1:${healthPort}/health`);
        if (r.ok) break;
      } catch { /* not up */ }
      if (Date.now() > deadline) throw new Error('server did not start in time');
      await sleep(100);
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'umbra-runner-'));
    const runnerPath = path.join(root, 'tools', 'session-runner', 'run.mjs');
    const run = spawn(process.execPath, [
      runnerPath,
      '--sessions', '3',
      '--scenario', 'mixed',
      '--duration', '62s',
      '--direct',
      '--target', `http://127.0.0.1:${mainPort}`,
      '--time-scale', '0.15',
    ], { cwd: tmp, env: process.env });

    let out = '';
    run.stdout.on('data', (d) => { out += d; });
    run.stderr.on('data', (d) => { out += d; });
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        run.kill('SIGKILL');
        reject(new Error('runner did not finish in 100s'));
      }, 100_000);
      run.on('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(exitCode, 0, out.slice(-2000));
    assert.match(out, /SUMMARY \{/);

    const logs = fs.readdirSync(path.join(tmp, 'runner-logs')).filter((f) => f.endsWith('.json'));
    assert.equal(logs.length, 1, 'exactly one log file written');
    const logText = fs.readFileSync(path.join(tmp, 'runner-logs', logs[0]), 'utf8');
    assert.ok(!logText.includes('umbra_sid='), 'log contains no cookie values');
    const log = JSON.parse(logText);
    assert.equal(log.sessions.length, 3);
    assert.ok(log.summary.latenciesByMode.direct, 'direct latency summary present');
    assert.equal(typeof log.summary.messageDelivery.rate, 'number');
  } finally {
    server.kill('SIGTERM');
    await sleep(300);
    try { server.kill('SIGKILL'); } catch { /* already gone */ }
  }
}, { timeout: 150_000 });
