import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as netServer } from 'node:net';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { scryptSync, randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGuide, GuideError } from '../server/guide.js';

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

function articleText(overrides = {}, body = 'Body text.\n') {
  const f = {
    title: 'Alpha circuits explained',
    summary: 'How circuits and relays route traffic.',
    section: 'Getting Started',
    type: 'established guidance',
    last_reviewed: '2026-12-09',
    status: 'verified',
    order: '20',
    sources: ['https://support.torproject.org/about-tor/how-tor-works/overview/'],
    ...overrides,
  };
  const head = [
    `title: ${f.title}`,
    `summary: ${f.summary}`,
    `section: ${f.section}`,
    `type: ${f.type}`,
    `last_reviewed: ${f.last_reviewed}`,
    `status: ${f.status}`,
    `order: ${f.order}`,
    'sources:',
    ...f.sources.map((s) => `  - ${s}`),
  ].join('\n');
  return `---\n${head}\n---\n\n${body}`;
}

function makeGuideDir(files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'umbra-guide-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  return dir;
}

function writePasswordFile(password, file) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  writeFileSync(file, `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}\n`, { mode: 0o600 });
  return file;
}

// Minimal cookie jar client, mirroring the integration harness.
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

const alphaBody = `# Alpha circuits explained

## The circuit

A [beta page](/guide/beta-topic) and an [external example](https://example.com/secret-page)
and a [bad scheme](javascript:alert(1)) and a bare https://example.com/bare link.

<script>alert(1)</script>

![tracking pixel alt](https://example.com/pixel.png)

## Relays

uniquebodyword lives only in the body.

## Wrapping up

Done.
`;

const betaBody = `## Beta intro

Beta body.
`;

function fixtureGuide() {
  return makeGuideDir({
    'alpha-topic.md': articleText({}, alphaBody),
    'beta-topic.md': articleText(
      {
        title: 'Beta onion basics',
        summary: 'A practical look at onion addresses.',
        type: 'practical suggestion',
        order: '10',
        sources: ['https://support.torproject.org/tor-browser/features/onion-services/'],
      },
      betaBody,
    ),
    'gamma-topic.md': articleText(
      {
        title: 'Gamma draft notes',
        summary: 'Draft heading nowhere near ready.',
        section: 'Finding Your Way Around',
        type: 'practical suggestion',
        status: 'needs review',
        sources: [],
      },
      '## Gamma\n\n[Verification needed: placeholder]\n',
    ),
  });
}

// ---------------------------------------------------------------------------
// Loader unit tests: every broken shape fails with file + field + reason.
// ---------------------------------------------------------------------------

test('loader rejects broken front matter with file, field and reason', () => {
  const cases = [
    ['missing title', articleText({ title: '' }), 'title'],
    ['bad type', articleText({ type: 'guaranteed truth' }), 'type'],
    ['bad status', articleText({ status: 'maybe' }), 'status'],
    ['bad date shape', articleText({ last_reviewed: 'Dec 9 2026' }), 'last_reviewed'],
    ['impossible date', articleText({ last_reviewed: '2026-02-30' }), 'last_reviewed'],
    ['future date', articleText({ last_reviewed: '2999-01-01' }), 'last_reviewed'],
    ['unknown key', articleText({}).replace('order: 20', 'order: 20\nbogus: 1'), 'bogus'],
    ['bad section', articleText({ section: 'Nowhere' }), 'section'],
    ['non-integer order', articleText({ order: 'first' }), 'order'],
    ['non-official source', articleText({ sources: ['https://example.com/x'] }), 'sources'],
    ['verified without sources', articleText({ sources: [] }), 'sources'],
  ];
  for (const [name, text, field] of cases) {
    const dir = makeGuideDir({ 'broken.md': text });
    try {
      assert.throws(
        () => loadGuide(dir),
        (err) => {
          assert.ok(err instanceof GuideError, name);
          assert.equal(err.field, field, name);
          assert.match(err.file, /broken\.md$/, name);
          assert.ok(err.reason.length > 0, name);
          return true;
        },
        name,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('loader rejects reserved slug, duplicate order and duplicate title', () => {
  const reserved = makeGuideDir({ 'search.md': articleText({}) });
  assert.throws(() => loadGuide(reserved), (e) => e instanceof GuideError && e.field === 'slug' && /reserved/.test(e.reason));
  rmSync(reserved, { recursive: true, force: true });

  const dupOrder = makeGuideDir({
    'one.md': articleText({ title: 'One title' }),
    'two.md': articleText({ title: 'Two title' }),
  });
  assert.throws(() => loadGuide(dupOrder), (e) => e instanceof GuideError && e.field === 'order');
  rmSync(dupOrder, { recursive: true, force: true });

  const dupTitle = makeGuideDir({
    'one.md': articleText({ order: '10' }),
    'two.md': articleText({ order: '20' }),
  });
  assert.throws(() => loadGuide(dupTitle), (e) => e instanceof GuideError && e.field === 'title');
  rmSync(dupTitle, { recursive: true, force: true });
});

test('check-guide script exits non-zero with file/field/reason on broken content', () => {
  const dir = makeGuideDir({ 'broken.md': articleText({ type: 'nope' }) });
  try {
    const res = spawnSync(process.execPath, ['scripts/check-guide.mjs'], {
      cwd: root,
      env: { ...process.env, UMBRA_GUIDE_DIR: dir },
      encoding: 'utf8',
    });
    assert.equal(res.status, 1);
    const out = res.stdout + res.stderr;
    assert.match(out, /file: .*broken\.md/);
    assert.match(out, /field: type/);
    assert.match(out, /reason: /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('check-guide script passes on the shipped content', () => {
  const res = spawnSync(process.execPath, ['scripts/check-guide.mjs'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /check-guide: OK/);
});

// ---------------------------------------------------------------------------
// HTTP behaviour with valid fixture content.
// ---------------------------------------------------------------------------

test('guide pages: landing card, index order, article rendering, no-JS, no cookies, marked reference links only', async () => {
  const dir = fixtureGuide();
  const srv = await startServer({ UMBRA_GUIDE_DIR: dir });
  try {
    // Landing card (live space linking to /guide).
    const home = await fetch(`${srv.base}/`);
    const homeHtml = await home.text();
    assert.equal(home.status, 200);
    assert.match(homeHtml, /href="\/guide"/);
    assert.match(homeHtml, /Guide/);
    assert.equal(home.headers.get('set-cookie'), null, 'landing sets no cookie');

    // Index: section order (Getting Started before Finding Your Way Around), then
    // article order field within a section (beta order 10 before alpha 20).
    const indexRes = await fetch(`${srv.base}/guide`);
    const indexHtml = await indexRes.text();
    assert.equal(indexRes.status, 200);
    assert.equal(indexRes.headers.get('set-cookie'), null, 'guide index sets no cookie');
    assert.match(indexRes.headers.get('cache-control') || '', /no-store/);
    assert.match(indexRes.headers.get('content-security-policy') || '', /default-src 'self'/);
    assert.ok(indexHtml.indexOf('Beta onion basics') < indexHtml.indexOf('Alpha circuits explained'), 'order field puts beta before alpha');
    assert.ok(indexHtml.indexOf('Getting Started') < indexHtml.indexOf('Finding Your Way Around'), 'section order A before B');
    assert.match(indexHtml, /Established guidance/);
    assert.match(indexHtml, /Practical suggestion/);
    assert.match(indexHtml, /Last reviewed/);
    assert.match(indexHtml, /Needs review/, 'gamma shows needs-review badge');

    // Article: headings get ids, TOC links resolve, prev/next by order.
    const artRes = await fetch(`${srv.base}/guide/alpha-topic`);
    const html = await artRes.text();
    assert.equal(artRes.status, 200);
    assert.equal(artRes.headers.get('set-cookie'), null, 'article sets no cookie');
    assert.ok(!html.includes('<script src="/app.js"'), 'bare layout loads no app.js (works without JS)');
    assert.match(html, /id="the-circuit"/);
    assert.match(html, /href="#the-circuit"/, 'TOC links to heading id');
    assert.match(html, /href="\/guide\/beta-topic"/, 'prev link to beta (order 10)');
    assert.match(html, /References/);
    assert.match(html, /<span class="guide-ext-tag">external<\/span> <a class="guide-ref" href="https:\/\/support\.torproject\.org\/about-tor\/how-tor-works\/overview\/" target="_blank" rel="noopener noreferrer">/, 'reference is a marked external anchor (deliberate click only)');
    assert.match(html, /Nothing loads automatically/, 'references carry the leaves-Umbra notice');
    assert.match(html, /Tell us in <a href="\/r\/lobby">the lobby<\/a>/, 'report pointer uses option B (text only, lobby)');

    // External/dangerous links in article *text* and raw HTML are inert;
    // only the marked References anchors point off-site.
    assert.ok(!html.includes('href="https://example.com'), 'no external anchors');
    assert.ok(!html.includes('href="javascript:'), 'no javascript: anchors');
    assert.ok(!html.includes('<script>alert(1)</script>'), 'raw HTML body script did not execute/render as element');
    assert.ok(!html.includes('<img'), 'markdown images never become <img>');
    assert.match(html, /tracking pixel alt/, 'image alt kept as text');

    // Beta: next points to alpha.
    const betaHtml = await (await fetch(`${srv.base}/guide/beta-topic`)).text();
    assert.match(betaHtml, /href="\/guide\/alpha-topic"/, 'beta next link to alpha');

    // Unknown slug 404.
    const missing = await fetch(`${srv.base}/guide/does-not-exist`);
    assert.equal(missing.status, 404);
    await missing.text();
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guide search: title/summary only, no-match, empty query, XSS escaped', async () => {
  const dir = fixtureGuide();
  const srv = await startServer({ UMBRA_GUIDE_DIR: dir });
  try {
    const search = async (q) => {
      const res = await fetch(`${srv.base}/guide/search?q=${encodeURIComponent(q)}`);
      return { status: res.status, html: await res.text(), headers: res.headers };
    };

    const bySummary = await search('circuits and relays');
    assert.equal(bySummary.status, 200);
    assert.match(bySummary.html, /Alpha circuits explained/);
    assert.equal(bySummary.headers.get('set-cookie'), null);

    const bodyOnly = await search('uniquebodyword');
    assert.match(bodyOnly.html, /No articles match/, 'body-only word is not searched');

    const empty = await search('');
    assert.match(empty.html, /Enter a word or two/);

    const xss = await search('<script>alert(1)</script>');
    assert.ok(!xss.html.includes('<script>alert(1)</script>'), 'query is escaped, not injected');
    assert.match(xss.html, /&lt;script&gt;/);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Broken content at startup: app boots, /guide unavailable, admin reload
// fixes it live; a failed reload keeps the old content serving.
// ---------------------------------------------------------------------------

test('broken content at startup boots app with /guide unavailable; admin reload fixes and preserves on failure', async () => {
  const dir = makeGuideDir({ 'fixme.md': articleText({ type: 'bogus type' }) });
  const pwDir = mkdtempSync(path.join(os.tmpdir(), 'umbra-guide-pw-'));
  const adminFile = path.join(pwDir, 'admin-password-hash');
  const modFile = path.join(pwDir, 'mod-password-hash');
  writePasswordFile('owner-admin-password-123', adminFile);
  writePasswordFile('correct-horse-battery-staple-99', modFile);

  const srv = await startServer({
    UMBRA_GUIDE_DIR: dir,
    UMBRA_ADMIN_PASSWORD_FILE: adminFile,
    UMBRA_MOD_PASSWORD_FILE: modFile,
  });
  try {
    // App boots normally despite broken guide content.
    const home = await fetch(`${srv.base}/`);
    assert.equal(home.status, 200, 'app boots with broken guide content');
    await home.text();
    assert.match(srv.getLogs(), /\[guide\] content unavailable: .*fixme\.md: type:/, 'startup log names file and field');

    const unavail = await fetch(`${srv.base}/guide`);
    assert.equal(unavail.status, 503);
    const unavailHtml = await unavail.text();
    assert.match(unavailHtml, /Temporarily unavailable/);
    assert.ok(!unavailHtml.includes('fixme.md'), 'public 503 page does not leak the broken filename');
    assert.ok(!unavailHtml.includes('bogus type'), 'public 503 page does not leak validation detail');
    assert.match(srv.getLogs(), /fixme\.md: type:/, 'detail stays in the server log');
    assert.equal(unavail.headers.get('set-cookie'), null);

    const art = await fetch(`${srv.base}/guide/fixme`);
    assert.equal(art.status, 503, 'articles also unavailable while content broken');
    await art.text();

    // Unauthenticated reload refused.
    const anon = await fetch(`${srv.base}/guide/reload`, { method: 'POST', redirect: 'manual' });
    assert.equal(anon.status, 403, 'unauthenticated reload refused');
    await anon.text();

    // Mod (non-admin) reload refused.
    const mod = jarClient(srv.base);
    await mod.req('/r/lobby');
    assert.equal((await mod.login('correct-horse-battery-staple-99')).data.role, 'mod');
    const modReload = await mod.req('/guide/reload', { method: 'POST' });
    assert.equal(modReload.status, 403, 'mod cannot reload');
    await modReload.text();

    // Admin login; fix the file; reload succeeds (303 to /guide) and content goes live.
    const admin = jarClient(srv.base);
    await admin.req('/r/lobby');
    assert.equal((await admin.login('owner-admin-password-123')).data.role, 'admin');
    const adminSid = admin.jar.get('umbra_sid');
    assert.ok(adminSid, 'admin session cookie captured');

    // Query-string sid alone is NOT accepted (cookie only), even for admin.
    const viaQuery = await fetch(`${srv.base}/guide/reload?sid=${encodeURIComponent(adminSid)}`, {
      method: 'POST',
      redirect: 'manual',
    });
    assert.equal(viaQuery.status, 403, 'query sid reload refused');
    await viaQuery.text();

    // Cross-origin admin reload refused.
    const crossOrigin = await admin.req('/guide/reload', {
      method: 'POST',
      headers: { origin: 'http://evil.example' },
    });
    assert.equal(crossOrigin.status, 403, 'cross-origin reload refused');
    await crossOrigin.text();

    writeFileSync(path.join(dir, 'fixme.md'), articleText({ title: 'Fixed article title' }));
    const reloaded = await admin.req('/guide/reload', { method: 'POST' });
    assert.equal(reloaded.status, 303, 'admin reload redirects on success');
    const live = await fetch(`${srv.base}/guide`);
    assert.equal(live.status, 200, 'guide live after fixed reload');
    assert.match(await live.text(), /Fixed article title/);

    // Break it again: failed reload reports the error (422) and old content stays live.
    writeFileSync(path.join(dir, 'fixme.md'), articleText({ title: 'Fixed article title', order: 'notanint' }));
    const failed = await admin.req('/guide/reload', { method: 'POST' });
    assert.equal(failed.status, 422, 'failed reload reports error');
    const failedHtml = await failed.text();
    assert.match(failedHtml, /Reload failed/);
    assert.match(failedHtml, /fixme\.md/);
    assert.match(failedHtml, /order/);
    assert.match(failedHtml, /still live/);
    const still = await fetch(`${srv.base}/guide/fixme`);
    assert.equal(still.status, 200, 'old content still served after failed reload');
    assert.match(await still.text(), /Fixed article title/);
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
    rmSync(pwDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// No-session behaviour, verified directly: guide visits (no cookie jar)
// must not set cookies, mint sessions, or add lobby presence. The loopback
// health payload reports total sessions and lobby presence counts.
// ---------------------------------------------------------------------------

test('guide visits create no cookies, sessions, or presence', async () => {
  const dir = fixtureGuide();
  const srv = await startServer({ UMBRA_GUIDE_DIR: dir });
  try {
    const anon = async (pathname) => {
      const res = await fetch(srv.base + pathname);
      assert.equal(res.headers.get('set-cookie'), null, `${pathname} sets no cookie`);
      await res.text();
      return res;
    };

    const before = await srv.health();
    assert.equal(before.sessions, 0, 'fresh server has no sessions');
    assert.deepEqual(before.presence, { here: 0, away: 0 });

    await anon('/');
    await anon('/guide');
    await anon('/guide/alpha-topic');
    await anon('/guide/search?q=circuits');

    const afterGuide = await srv.health();
    assert.equal(afterGuide.sessions, 0, 'guide visits minted no session');
    assert.deepEqual(afterGuide.presence, { here: 0, away: 0 }, 'guide visits added no presence');

    // One real lobby observer joins: exactly its own session/presence appears.
    const observer = jarClient(srv.base);
    await observer.req('/r/lobby');
    const pollRes = await observer.req('/r/lobby/poll?since=0&v=-1');
    const poll = await pollRes.json();
    assert.equal(poll.presence.here, 1, 'observer is the one present user');
    const withObserver = await srv.health();
    assert.equal(withObserver.sessions, 1, 'only the observer session exists');

    await anon('/guide');
    await anon('/guide/beta-topic');
    await anon('/guide/search?q=onion');

    const afterMoreGuide = await srv.health();
    assert.equal(afterMoreGuide.sessions, 1, 'further guide visits minted no session');
    assert.deepEqual(afterMoreGuide.presence, withObserver.presence, 'presence unchanged by guide visits');
  } finally {
    await srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Shipped Phase 1 content serves correctly from the default directory.
// ---------------------------------------------------------------------------

test('shipped Phase 1 articles serve with labels, dates and marked external references', async () => {
  const srv = await startServer();
  try {
    const a1 = await fetch(`${srv.base}/guide/what-tor-and-onion-services-are`);
    assert.equal(a1.status, 200);
    const h1 = await a1.text();
    assert.match(h1, /What Tor and onion services are/);
    assert.match(h1, /Established guidance/);
    assert.match(h1, /Last reviewed/);
    assert.match(h1, /<a class="guide-ref" href="https:\/\/support\.torproject\.org\//, 'article 1 references are marked external links');
    assert.ok([...h1.matchAll(/href="(https:\/\/[^"]+)"/g)].every((m) => new URL(m[1]).hostname.endsWith('.torproject.org')), 'article 1 external hrefs are official Tor Project only');
    assert.match(h1, /href="\/guide\/why-random-onion-links-shouldnt-be-trusted"/, 'article 1 links to article 2');

    const a2 = await fetch(`${srv.base}/guide/why-random-onion-links-shouldnt-be-trusted`);
    assert.equal(a2.status, 200);
    const h2 = await a2.text();
    assert.match(h2, /Why random onion links shouldn/);
    assert.match(h2, /Practical suggestion/);
    assert.ok([...h2.matchAll(/href="(https:\/\/[^"]+)"/g)].every((m) => new URL(m[1]).hostname.endsWith('.torproject.org')), 'article 2 external hrefs (references only) are official Tor Project only');
    assert.ok([...h2.matchAll(/<a [^>]*href="https:\/\/[^"]*"[^>]*>/g)].every((m) => /rel="noopener noreferrer"/.test(m[0])), 'article 2 reference anchors carry rel="noopener noreferrer"');

    const index = await (await fetch(`${srv.base}/guide`)).text();
    assert.ok(index.indexOf('Getting Started') < index.indexOf('Scams and Misleading Services'), 'sections A then D in shipped content');
  } finally {
    await srv.stop();
  }
});
