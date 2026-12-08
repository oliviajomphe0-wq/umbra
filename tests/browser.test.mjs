// Headless browser tests: the lobby must render and join presence with
// storage disabled and WebCrypto (crypto.subtle) unavailable, plus the no-JS
// path and the visible-error safety net.
//
// Run:  npm run test:browser   (needs: npx playwright install firefox chromium)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as netServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let playwright;
try {
  playwright = await import('playwright');
} catch {
  playwright = null;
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

async function startServer() {
  const mainPort = await freePort();
  const healthPort = await freePort();
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: root,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(mainPort),
      HEALTH_PORT: String(healthPort),
      ONION_ADDRESS: `${'a'.repeat(56)}.onion`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs = (logs + d).slice(-4000); });
  child.stderr.on('data', (d) => { logs = (logs + d).slice(-4000); });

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
    await new Promise((r) => setTimeout(r, 100));
  }

  return {
    mainPort,
    base: `http://127.0.0.1:${mainPort}`,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill('SIGTERM');
      await Promise.race([
        new Promise((r) => child.once('exit', r)),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
      if (child.exitCode === null) child.kill('SIGKILL');
    },
  };
}

// Storage throws on access, crypto.subtle is gone: the lobby must not care.
const HOSTILE_ENV = () => {
  const boom = () => {
    throw new DOMException('blocked for test', 'SecurityError');
  };
  for (const name of ['sessionStorage', 'localStorage']) {
    try {
      Object.defineProperty(window, name, { get: boom, configurable: true });
    } catch { /* browser refused: already unavailable */ }
  }
  try {
    Object.defineProperty(window.crypto, 'subtle', { get: () => undefined, configurable: true });
  } catch {
    try {
      Object.defineProperty(Object.getPrototypeOf(window.crypto), 'subtle', {
        get: () => undefined,
        configurable: true,
      });
    } catch { /* give up: not fatal for the test's purpose */ }
  }
};

const skipReason = playwright
  ? false
  : 'playwright is not installed (npm i -D playwright && npx playwright install firefox chromium)';

// Some sandboxed environments (e.g. Android under proot) cannot run Firefox at
// all because content-process shared memory is blocked. Probe once so those
// environments skip instead of failing, while CI/dev machines run both.
async function engineUsable(engine) {
  let browser;
  try {
    browser = await engine.launch();
    const page = await browser.newPage();
    await page.goto('about:blank');
    return true;
  } catch {
    return false;
  } finally {
    try {
      await browser?.close();
    } catch { /* ignore */ }
  }
}

const usable = {};
if (playwright) {
  for (const engineName of ['firefox', 'chromium']) {
    usable[engineName] = await engineUsable(playwright[engineName]);
  }
}

const engineSkip = (engineName) =>
  skipReason ||
  (usable[engineName]
    ? false
    : `${engineName} cannot run in this environment (browser launch/page crash, e.g. sandboxed shared memory)`);

for (const engineName of ['firefox', 'chromium']) {
  test(`lobby works in headless ${engineName} with storage disabled and no WebCrypto`, { skip: engineSkip(engineName) }, async () => {
    const srv = await startServer();
    const engine = playwright[engineName];
    const browser = await engine.launch();
    try {
      const context = await browser.newContext();
      await context.addInitScript(HOSTILE_ENV);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (err) => errors.push(String(err)));

      await page.goto(`${srv.base}/r/lobby`, { waitUntil: 'domcontentloaded' });

      // The page renders a real UI, not a blank/fatal screen.
      await page.waitForSelector('#public-pill', { state: 'visible', timeout: 10_000 });
      assert.equal(await page.locator('#fatal').count(), 0, 'no fatal overlay on a normal lobby load');
      assert.match(await page.textContent('#public-pill'), /PUBLIC . not end-to-end encrypted/);

      // Environment really is hostile: storage throws, subtle is missing.
      const env = await page.evaluate(() => {
        let storageThrows = false;
        try { window.sessionStorage.length; } catch { storageThrows = true; }
        return { storageThrows, subtle: !!(window.crypto && window.crypto.subtle) };
      });
      assert.equal(env.storageThrows, true, 'storage must be blocked in this test');
      assert.equal(env.subtle, false, 'crypto.subtle must be undefined in this test');

      // Joined presence: the client auto-confirms the server-assigned nick,
      // and that nick is listed in "present" (including itself).
      await page.waitForFunction(() => {
        const nick = document.getElementById('nick-input')?.value || '';
        const chips = [...document.querySelectorAll('#members .member-handle')].map((n) => n.textContent);
        return nick && chips.includes(nick) && Number(document.getElementById('presence')?.textContent) >= 1;
      }, null, { timeout: 10_000 });
      const self = await page.evaluate(() => ({
        nick: document.getElementById('nick-input').value,
        chips: [...document.querySelectorAll('#members .member-handle')].map((n) => n.textContent),
        present: Number(document.getElementById('presence').textContent),
        gateHidden: document.getElementById('nick-gate')?.hidden !== false,
      }));
      assert.ok(self.chips.includes(self.nick), 'new joiner must appear in its own member list');
      assert.ok(self.present >= 1);
      assert.equal(self.gateHidden, true, 'assigned nickname is auto-confirmed (no gate)');
      assert.deepEqual(errors, [], 'no uncaught page errors');

      // A second user joins: same browser but a separate context (separate
      // cookie jar = separate session). Two tabs in one context would share
      // a session, and presence must stay 1 in that case.
      const sameSessionTab = await context.newPage();
      await sameSessionTab.goto(`${srv.base}/r/lobby`, { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(500);
      assert.equal(
        Number(await page.textContent('#presence')),
        1,
        'two tabs sharing one session count once',
      );
      await sameSessionTab.close();

      const context2 = await browser.newContext();
      await context2.addInitScript(HOSTILE_ENV);
      const page2 = await context2.newPage();
      await page2.goto(`${srv.base}/r/lobby`, { waitUntil: 'domcontentloaded' });
      await page2.waitForFunction(
        () => Number(document.getElementById('presence')?.textContent) >= 2,
        null,
        { timeout: 10_000 },
      );
      await page.waitForFunction(
        () => Number(document.getElementById('presence')?.textContent) >= 2,
        null,
        { timeout: 10_000 },
      );
      await context2.close();
    } finally {
      await browser.close();
      await srv.stop();
    }
  });
}

test('a thrown startup error shows a visible message instead of a blank page', { skip: engineSkip('chromium') }, async () => {
  const srv = await startServer();
  const browser = await playwright.chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`${srv.base}/r/lobby`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => {
      setTimeout(() => {
        throw new Error('synthetic boom at http://secret.onion/r/lobby#k=SECRETSECRETSECRET');
      }, 0);
    });
    await page.waitForSelector('#fatal', { state: 'visible', timeout: 5000 });
    const text = await page.textContent('#fatal');
    assert.match(text, /Umbra couldn't start: synthetic boom/);
    assert.ok(!text.includes('secret.onion'), 'error message must not leak URLs');
    assert.ok(!text.includes('SECRETSECRET'), 'error message must not leak secrets');
    assert.ok(!text.includes('app.js'), 'no source locations in the message');
    assert.ok(!text.includes('file://'), 'no stack trace in the message');
    assert.ok(!/\n\s+at\s/.test(text), 'no stack frames in the message');

    // Unhandled promise rejections get the same treatment.
    const page2 = await browser.newPage();
    await page2.goto(`${srv.base}/r/lobby`, { waitUntil: 'domcontentloaded' });
    await page2.evaluate(() => {
      Promise.reject(new Error('synthetic reject'));
    });
    await page2.waitForSelector('#fatal', { state: 'visible', timeout: 5000 });
    assert.match(await page2.textContent('#fatal'), /Umbra couldn't start: synthetic reject/);
  } finally {
    await browser.close();
    await srv.stop();
  }
});

test('no-JS path: lobby renders and posts without JavaScript', { skip: engineSkip('chromium') }, async () => {
  const srv = await startServer();
  const browser = await playwright.chromium.launch();
  try {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto(`${srv.base}/r/lobby`);

    // Server-rendered and clearly labeled.
    assert.match(await page.textContent('#public-pill'), /PUBLIC/);
    assert.ok(await page.isVisible('.noscript-warn'), 'no-JS warning is shown');
    const nick = `nojs${randomBytes(3).toString('hex')}`;
    const text = `hello from noscript ${randomBytes(4).toString('hex')}`;

    // Nickname input + plain form post, exactly what a JS-off Tor Browser does.
    await page.fill('#nick-input', nick);
    await page.fill('#input', text);
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'load' }),
      page.click('#send'),
    ]);

    // page.content() works without page JavaScript.
    const html = await page.content();
    assert.ok(html.includes(text), 'posted message is rendered server-side');
    assert.ok(html.includes(nick), 'posted nickname is rendered');
    assert.equal(await page.locator('#fatal').count(), 0, 'no fatal overlay');
  } finally {
    await browser.close();
    await srv.stop();
  }
});
