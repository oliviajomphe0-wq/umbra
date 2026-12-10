import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as netServer } from 'node:net';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadArticles, createContentStore, renderMarkdown, ContentError } from '../server/content.js';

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

function makeContentDir(files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'umbra-content-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  return dir;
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
    const dir = makeContentDir({ 'broken.md': text });
    try {
      assert.throws(
        () => loadArticles(dir),
        (err) => {
          assert.ok(err instanceof ContentError, name);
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
  const reserved = makeContentDir({ 'search.md': articleText({}) });
  assert.throws(() => loadArticles(reserved), (e) => e instanceof ContentError && e.field === 'slug' && /reserved/.test(e.reason));
  rmSync(reserved, { recursive: true, force: true });

  const dupOrder = makeContentDir({
    'one.md': articleText({ title: 'One title' }),
    'two.md': articleText({ title: 'Two title' }),
  });
  assert.throws(() => loadArticles(dupOrder), (e) => e instanceof ContentError && e.field === 'order');
  rmSync(dupOrder, { recursive: true, force: true });

  const dupTitle = makeContentDir({
    'one.md': articleText({ order: '10' }),
    'two.md': articleText({ order: '20' }),
  });
  assert.throws(() => loadArticles(dupTitle), (e) => e instanceof ContentError && e.field === 'title');
  rmSync(dupTitle, { recursive: true, force: true });
});

test('check-content script exits non-zero with file/field/reason on broken content', () => {
  const dir = makeContentDir({ 'broken.md': articleText({ type: 'nope' }) });
  try {
    const res = spawnSync(process.execPath, ['scripts/check-content.mjs'], {
      cwd: root,
      env: { ...process.env, UMBRA_CONTENT_DIR: dir },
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

test('check-content script passes on the archived articles', () => {
  const res = spawnSync(process.execPath, ['scripts/check-content.mjs'], {
    cwd: root,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /check-content: OK/);
});

// ---------------------------------------------------------------------------
// Content store: a failed reload keeps the previously loaded content live.
// ---------------------------------------------------------------------------

test('content store keeps old content after a failed reload and swaps on success', () => {
  const dir = makeContentDir({ 'one.md': articleText({ title: 'Original title' }) });
  try {
    const store = createContentStore({ load: () => loadArticles(dir), label: 'test' });
    const first = store.loadInitial();
    assert.equal(first.ok, true);
    assert.equal(store.get().articles[0].title, 'Original title');
    assert.equal(store.getError(), null);

    writeFileSync(path.join(dir, 'one.md'), articleText({ title: 'Broken next', order: 'nope' }));
    const failed = store.reload();
    assert.equal(failed.ok, false);
    assert.equal(store.get().articles[0].title, 'Original title', 'old content still live after failed reload');
    assert.equal(store.getError().field, 'order');

    writeFileSync(path.join(dir, 'one.md'), articleText({ title: 'Fixed title' }));
    const fixed = store.reload();
    assert.equal(fixed.ok, true);
    assert.equal(store.get().articles[0].title, 'Fixed title');
    assert.equal(store.getError(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Markdown rendering: raw HTML and off-site/dangerous links stay inert.
// ---------------------------------------------------------------------------

test('renderMarkdown neutralizes raw HTML, external links, dangerous schemes and images', () => {
  const body = [
    '# Heading',
    '',
    '## The circuit',
    '',
    'A [beta page](/guide/beta-topic) and an [external example](https://example.com/secret-page)',
    'and a [bad scheme](javascript:alert(1)) and a bare https://example.com/bare link.',
    '',
    '<script>alert(1)</script>',
    '',
    '![tracking pixel alt](https://example.com/pixel.png)',
    '',
  ].join('\n');
  const { html, toc } = renderMarkdown(body);
  assert.ok(!html.includes('<script>alert(1)</script>'), 'raw HTML is escaped, not rendered as an element');
  assert.ok(!html.includes('href="https://example.com'), 'external links are not anchors');
  assert.ok(!html.includes('href="javascript:'), 'dangerous schemes are not anchors');
  assert.ok(!html.includes('<img'), 'images never become <img>');
  assert.match(html, /tracking pixel alt/, 'image alt kept as text');
  assert.match(html, /id="the-circuit"/, 'headings get ids');
  assert.deepEqual(toc.map((h) => h.id), ['the-circuit']);
});

// ---------------------------------------------------------------------------
// Retired Guide: no card, every /guide* route 404s, and visiting those
// paths creates no cookie, session, or presence (health payload counts).
// ---------------------------------------------------------------------------

test('guide is retired: no landing card, /guide* 404s with no cookie/session/presence', async () => {
  const srv = await startServer();
  try {
    const before = await srv.health();
    assert.equal(before.sessions, 0, 'fresh server has no sessions');
    assert.deepEqual(before.presence, { here: 0, away: 0 });

    const home = await fetch(`${srv.base}/`);
    const homeHtml = await home.text();
    assert.equal(home.status, 200);
    assert.ok(!homeHtml.includes('href="/guide"'), 'no Guide card/link on the landing page');
    assert.equal(home.headers.get('set-cookie'), null, 'landing sets no cookie');

    for (const pathname of [
      '/guide',
      '/guide/search?q=onion',
      '/guide/what-tor-and-onion-services-are',
      '/guide/why-random-onion-links-shouldnt-be-trusted',
    ]) {
      const res = await fetch(srv.base + pathname);
      assert.equal(res.status, 404, `${pathname} returns 404`);
      assert.equal(res.headers.get('set-cookie'), null, `${pathname} sets no cookie`);
      await res.text();
    }

    const reload = await fetch(`${srv.base}/guide/reload`, { method: 'POST', redirect: 'manual' });
    assert.equal(reload.status, 404, 'POST /guide/reload is gone too');
    await reload.text();

    const after = await srv.health();
    assert.equal(after.sessions, 0, 'retired-guide visits minted no session');
    assert.deepEqual(after.presence, { here: 0, away: 0 }, 'no presence created');
  } finally {
    await srv.stop();
  }
});
