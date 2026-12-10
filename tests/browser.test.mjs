// Headless browser tests: the lobby must render and join presence with
// storage disabled and WebCrypto (crypto.subtle) unavailable, plus the no-JS
// path and the visible-error safety net.
//
// Run:  npm run test:browser   (needs: npx playwright install firefox chromium)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as netServer } from 'node:net';
import { randomBytes, scryptSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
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
      ONION_ADDRESS: `${'a'.repeat(56)}.onion`,
      ...extraEnv,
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
    healthPort,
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

function writeModPasswordFile(password) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'umbra-mod-browser-'));
  const file = path.join(dir, 'mod-password-hash');
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 });
  writeFileSync(file, `scrypt$16384$8$1$${salt.toString('base64')}$${hash.toString('base64')}\n`, { mode: 0o600 });
  return file;
}

let joinCounter = 0;
// Open a room and, if the name screen is shown, claim an explicit name
// (as a real visitor would) before returning the joined page.
async function joinRoom(page, base, slug = 'lobby', name = null) {
  await page.goto(`${base}/r/${slug}`, { waitUntil: 'domcontentloaded' });
  if (await page.locator('#name-form').count()) {
    joinCounter += 1;
    const chosen = name || `browser${joinCounter}`;
    await page.fill('#name-input', chosen);
    await Promise.all([
      page.waitForSelector('#you-handle', { timeout: 10_000 }),
      page.locator('#name-form button[type="submit"]').click(),
    ]);
    return chosen;
  }
  return page.locator('#you-handle').innerText().catch(() => null);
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

      await joinRoom(page, srv.base, 'lobby');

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
        const nick = document.getElementById('you-handle')?.textContent || '';
        const chips = [...document.querySelectorAll('#members .member-handle')].map((n) => n.textContent);
        return nick && chips.includes(nick) && Number(document.getElementById('presence')?.textContent) >= 1;
      }, null, { timeout: 10_000 });
      const self = await page.evaluate(() => ({
        nick: document.getElementById('you-handle').textContent,
        chips: [...document.querySelectorAll('#members .member-handle')].map((n) => n.textContent),
        present: Number(document.getElementById('presence').textContent),
        gateHidden: document.getElementById('name-form') === null,
      }));
      assert.ok(self.chips.includes(self.nick), 'new joiner must appear in its own member list');
      assert.ok(self.present >= 1);
      assert.equal(self.gateHidden, true, 'chosen nickname is confirmed (no name screen after joining)');
      assert.deepEqual(errors, [], 'no uncaught page errors');

      // A second user joins: same browser but a separate context (separate
      // cookie jar = separate session). Two tabs in one context would share
      // a session, and presence must stay 1 in that case.
      const sameSessionTab = await context.newPage();
      await joinRoom(sameSessionTab, srv.base, 'lobby');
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
      await joinRoom(page2, srv.base, 'lobby');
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
    await joinRoom(page, srv.base, 'lobby');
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
    await joinRoom(page2, srv.base, 'lobby');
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
    const nick = `nojs${randomBytes(3).toString('hex')}`;
    const text = `hello from noscript ${randomBytes(4).toString('hex')}`;

    // Name screen first: plain form post joins (exactly what a JS-off
    // Tor Browser does), then the server-rendered room appears.
    await page.fill('#name-input', nick);
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'load' }),
      page.click('#name-form button[type="submit"]'),
    ]);

    // Server-rendered and clearly labeled.
    assert.match(await page.textContent('#public-pill'), /PUBLIC/);
    assert.ok(await page.isVisible('.noscript-warn'), 'no-JS warning is shown');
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

test('MOD dialog: wrong password, right password, Leave mod (lobby + private)', { skip: engineSkip('chromium') }, async () => {
  const password = 'browser-mod-password-42';
  const srv = await startServer({
    UMBRA_MOD_PASSWORD_FILE: writeModPasswordFile(password),
    UMBRA_MOD_DELAY_MS: '25',
  });
  const browser = await playwright.chromium.launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await joinRoom(page, srv.base, 'lobby');
    await page.waitForFunction(() => document.getElementById('mod-btn')?.textContent.trim() === 'MOD');

    await page.click('#mod-btn');
    await page.waitForFunction(() => document.getElementById('mod-dialog')?.open === true);

    await page.fill('#mod-password', 'wrong-password-42');
    await page.click('#mod-unlock');
    await page.waitForFunction(
      () => document.getElementById('mod-error')?.textContent.trim() === 'wrong password',
    );

    await page.fill('#mod-password', password);
    await page.click('#mod-unlock');
    await page.waitForFunction(
      () => document.getElementById('mod-btn')?.textContent.trim() === 'MOD ON' &&
        document.getElementById('mod-tools')?.hidden === false,
    );

    // Per-message moderator control appears on my own message.
    await page.fill('#input', 'moderator me');
    await page.click('#send');
    await page.waitForSelector('.msg-delete', { timeout: 10_000 });

    // Same browser/session in a private room: already moderator there too.
    const slug = 'browsermod12';
    const created = await fetch(`${srv.base}/api/rooms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug }),
    });
    assert.equal(created.status, 201);
    await joinRoom(page, srv.base, slug);
    await page.waitForFunction(
      () => document.getElementById('mod-btn')?.textContent.trim() === 'MOD ON',
      null,
      { timeout: 10_000 },
    );

    // Leave mod drops the badge and toolbar.
    await page.click('#mod-btn');
    await page.waitForFunction(
      () => document.getElementById('mod-btn')?.textContent.trim() === 'MOD' &&
        document.getElementById('mod-tools')?.hidden === true &&
        document.getElementById('mod-badge-slot')?.hidden === true,
      null,
      { timeout: 10_000 },
    );
  } finally {
    await browser.close();
    await srv.stop();
  }
});

test('delayed CSS/JS shows only the connecting splash (no FOUC)', { skip: engineSkip('chromium') }, async () => {
  const srv = await startServer();
  const browser = await playwright.chromium.launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const delay = (ms) => new Promise((r) => setTimeout(r, ms));
    // Join first (the name screen has no splash); then delay the room's
    // assets on reload so the connecting splash is what paints first.
    await joinRoom(page, srv.base, 'lobby');
    await context.route('**/styles.css', async (route) => { await delay(3000); await route.continue(); });
    await context.route('**/app.js', async (route) => { await delay(3000); await route.continue(); });

    await page.goto(`${srv.base}/r/lobby`, { waitUntil: 'commit' });
    await page.waitForSelector('#splash', { state: 'visible', timeout: 10_000 });

    const during = await page.evaluate(() => {
      const splash = document.getElementById('splash');
      const rect = splash.getBoundingClientRect();
      const center = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
      return {
        splashText: splash.textContent.trim(),
        covers: rect.width >= window.innerWidth * 0.95 && rect.height >= window.innerHeight * 0.95,
        centerIsSplash: !!center?.closest('#splash'),
        bodyBg: getComputedStyle(document.body).backgroundColor,
        hiddenDialog: document.getElementById('mod-dialog')?.checkVisibility() === false,
      };
    });
    assert.equal(during.splashText, 'connecting\u2026');
    assert.equal(during.covers, true, 'splash covers the viewport while assets load');
    assert.equal(during.centerIsSplash, true, 'nothing stray is visible/paintable above the splash');
    assert.equal(during.bodyBg, 'rgb(11, 11, 15)', 'critical CSS paints the dark ground immediately');
    assert.equal(during.hiddenDialog, true, 'closed dialog is not visible unstyled');

    // Once assets arrive the app takes over and the splash goes away.
    await page.waitForSelector('#splash', { state: 'detached', timeout: 15_000 });
    await page.waitForSelector('#public-pill', { state: 'visible', timeout: 15_000 });
    assert.equal(await page.locator('#splash').count(), 0, 'splash removed once ready');
  } finally {
    await browser.close();
    await srv.stop();
  }
});

test('mobile width: short PUBLIC pill, MOD button in composer (44px), beacon leave', { skip: engineSkip('chromium') }, async () => {
  const password = 'browser-mod-password-42';
  const srv = await startServer({
    UMBRA_MOD_PASSWORD_FILE: writeModPasswordFile(password),
    UMBRA_MOD_DELAY_MS: '25',
  });
  const browser = await playwright.chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 360, height: 640 } });
    const page = await context.newPage();
    await joinRoom(page, srv.base, 'lobby');
    await page.waitForSelector('#mod-btn', { state: 'visible', timeout: 10_000 });

    const layout = await page.evaluate(() => {
      const head = document.querySelector('.room-head');
      const pill = document.getElementById('public-pill');
      const long = pill?.querySelector('.pill-long');
      const short = pill?.querySelector('.pill-short');
      const modBtn = document.getElementById('mod-btn');
      const count = document.getElementById('charcount');
      const send = document.getElementById('send');
      const r = (el) => (el ? el.getBoundingClientRect() : null);
      const modRect = r(modBtn);
      return {
        headOverflow: head.scrollWidth > head.clientWidth + 1,
        pillText: pill?.innerText.trim().replace(/\s+/g, ' '),
        longVisible: long ? getComputedStyle(long).display !== 'none' : null,
        shortVisible: short ? getComputedStyle(short).display !== 'none' : null,
        modInHeader: !!document.querySelector('.room-head #mod-btn'),
        modInComposer: !!document.querySelector('.composer #mod-btn'),
        modHeight: modRect?.height,
        modBetween: modRect && r(count) && r(send)
          ? modRect.left >= r(count).right - 1 && modRect.right <= r(send).left + 1
          : false,
      };
    });
    assert.equal(layout.headOverflow, false, 'header must not overflow at 360px');
    assert.equal(layout.pillText, 'PUBLIC \u00b7 unencrypted');
    assert.equal(layout.longVisible, false);
    assert.equal(layout.shortVisible, true);
    assert.equal(layout.modInHeader, false, 'MOD no longer lives in the header');
    assert.equal(layout.modInComposer, true);
    assert.ok(layout.modHeight >= 44, `MOD button is a 44px touch target (got ${layout.modHeight})`);
    assert.equal(layout.modBetween, true, 'MOD sits between the counter and Send');

    // Beacon leave: hiding the tab drops this user from a second client's view.
    const observer = await browser.newContext({ viewport: { width: 360, height: 640 } });
    const observerPage = await observer.newPage();
    await joinRoom(observerPage, srv.base, 'lobby');
    await page.waitForFunction(
      () => Number(document.getElementById('presence')?.textContent) >= 2,
      null,
      { timeout: 10_000 },
    );

    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await observerPage.waitForFunction(
      () => Number(document.getElementById('presence')?.textContent) === 1,
      null,
      { timeout: 10_000 },
    );
  } finally {
    await browser.close();
    await srv.stop();
  }
});

test('tab hidden for 5+ minutes stops polling; returning resyncs same session', { skip: engineSkip('chromium') }, async () => {
  const srv = await startServer();
  const browser = await playwright.chromium.launch();
  try {
    const context = await browser.newContext();
    await context.addInitScript(() => {
      window.__UMBRA_HIDDEN_STOP_MS = 1200; // compress the 5-minute rule for the test
    });
    const page = await context.newPage();
    let pollRequests = 0;
    page.on('request', (req) => {
      if (req.url().includes('/poll')) pollRequests += 1;
    });

    await joinRoom(page, srv.base, 'lobby');
    await page.waitForFunction(
      () => Number(document.getElementById('presence')?.textContent) >= 1,
      null,
      { timeout: 10_000 },
    );
    const nickBefore = await page.textContent('#you-handle');

    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(2200); // past the (compressed) stop threshold
    const stoppedAt = pollRequests;
    await page.waitForTimeout(1800);
    assert.equal(pollRequests, stoppedAt, 'no polls at all while hidden past the threshold');

    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForFunction(
      () => Number(document.getElementById('presence')?.textContent) >= 1 &&
        document.getElementById('conn-text')?.textContent === 'connected',
      null,
      { timeout: 10_000 },
    );
    assert.ok(pollRequests > stoppedAt, 'polling resumes on return');
    assert.equal(await page.textContent('#you-handle'), nickBefore, 'same nickname after resync');
  } finally {
    await browser.close();
    await srv.stop();
  }
});

test('landing page at 360px: no-JS, no overflow, no session, CTAs work', { skip: engineSkip('chromium') }, async () => {
  const srv = await startServer();
  const browser = await playwright.chromium.launch();
  try {
    const context = await browser.newContext({
      javaScriptEnabled: false,
      viewport: { width: 360, height: 640 },
    });
    const page = await context.newPage();
    const requests = [];
    page.on('request', (req) => requests.push(req.url()));

    await page.goto(`${srv.base}/`, { waitUntil: 'load' });

    assert.equal(await page.locator('#splash').count(), 0, 'no JS splash on the front door');
    assert.match(await page.textContent('h1'), /Your private space on Tor\./);
    assert.match(await page.textContent('.status-pill'), /onion service online/);
    assert.ok(await page.isVisible('.site-header'), 'header renders without JS');

    const layout = await page.evaluate(() => {
      const enter = document.querySelector('.site-header .site-enter');
      const heroEnter = document.querySelector('.front-actions a[href="/r/lobby"]');
      const create = document.querySelector('.front-actions form button[type="submit"]');
      const rect = (el) => (el ? el.getBoundingClientRect() : null);
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        headerEnterHeight: rect(enter)?.height,
        heroEnterHeight: rect(heroEnter)?.height,
        createHeight: rect(create)?.height,
        cards: document.querySelectorAll('.space-card').length,
        liveCards: document.querySelectorAll('.space-card:not(.is-soon)').length,
      };
    });
    assert.equal(layout.overflow, false, 'no horizontal overflow at 360px');
    assert.ok(layout.headerEnterHeight >= 44, 'header Enter lobby is a 44px target');
    assert.ok(layout.heroEnterHeight >= 44, 'hero Enter the lobby is a 44px target');
    assert.ok(layout.createHeight >= 44, 'Create private room is a 44px target');
    assert.equal(layout.cards, 4, 'default config renders the four live spaces (incl. Transmissions)');
    assert.equal(layout.liveCards, 4);

    // Zero cross-origin requests, no polling, and no cookies from just visiting.
    const origin = new URL(srv.base).origin;
    assert.ok(requests.length > 0, 'page assets were requested');
    assert.ok(requests.every((u) => new URL(u).origin === origin), `all requests same-origin: ${requests}`);
    assert.ok(!requests.some((u) => u.includes('/poll')), 'landing never polls');
    assert.deepEqual(await context.cookies(), [], 'visiting / sets no cookies');

    // The no-JS Create private room form posts to the existing creation flow.
    await Promise.all([
      page.waitForURL(/\/r\/[a-z0-9]{12}$/, { waitUntil: 'load' }),
      page.click('.front-actions form button[type="submit"]'),
    ]);
    assert.match(page.url(), /\/r\/[a-z0-9]{12}$/);
  } finally {
    await browser.close();
    await srv.stop();
  }
});

test('ADMIN dialog: admin button state, crown badge, leave (lobby + private)', { skip: engineSkip('chromium') }, async () => {
  const adminPassword = 'owner-admin-password-123';
  const srv = await startServer({
    UMBRA_MOD_PASSWORD_FILE: writeModPasswordFile('browser-mod-password-42'),
    UMBRA_ADMIN_PASSWORD_FILE: writeModPasswordFile(adminPassword),
    UMBRA_MOD_DELAY_MS: '25',
  });
  const browser = await playwright.chromium.launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await joinRoom(page, srv.base, 'lobby');
    await page.waitForFunction(() => document.getElementById('mod-btn')?.textContent.trim() === 'MOD');

    await page.click('#mod-btn');
    await page.waitForFunction(() => document.getElementById('mod-dialog')?.open === true);
    await page.fill('#mod-password', adminPassword);
    await page.click('#mod-unlock');
    await page.waitForFunction(
      () => document.getElementById('mod-btn')?.textContent.trim() === 'ADMIN ON' &&
        document.getElementById('mod-btn')?.classList.contains('is-admin') &&
        document.getElementById('mod-tools')?.hidden === false,
      null,
      { timeout: 10_000 },
    );

    await page.fill('#input', 'admin words');
    await page.click('#send');
    await page.waitForFunction(
      () => [...document.querySelectorAll('.msg')].some(
        (el) => el.textContent.includes('admin words') && el.querySelector('.badge-admin'),
      ),
      null,
      { timeout: 10_000 },
    );
    const article = await page.evaluate(() => {
      const el = [...document.querySelectorAll('.msg')].find((n) => n.textContent.includes('admin words'));
      return { hasAdmin: !!el.querySelector('.badge-admin'), hasMod: !!el.querySelector('.badge-mod'), text: el.textContent };
    });
    assert.equal(article.hasAdmin, true, 'admin message carries the ADMIN badge');
    assert.equal(article.hasMod, false, 'admin does not also carry the MODERATOR badge');

    const slug = 'adminroom123';
    await fetch(`${srv.base}/api/rooms`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug }),
    });
    await joinRoom(page, srv.base, slug);
    await page.waitForFunction(
      () => document.getElementById('mod-btn')?.textContent.trim() === 'ADMIN ON',
      null,
      { timeout: 10_000 },
    );

    await page.click('#mod-btn');
    await page.waitForFunction(
      () => document.getElementById('mod-btn')?.textContent.trim() === 'MOD' &&
        document.getElementById('mod-tools')?.hidden === true &&
        document.getElementById('mod-badge-slot')?.hidden === true,
      null,
      { timeout: 10_000 },
    );
  } finally {
    await browser.close();
    await srv.stop();
  }
});

test('dead drop full flow in Chromium at 360px: create, reveal once, burned, receipt', { skip: engineSkip('chromium') }, async () => {
  const srv = await startServer({ UMBRA_DROP_DELAY_MS: '20' });
  const browser = await playwright.chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 360, height: 640 } });
    const page = await context.newPage();
    const note = `burn-after-reading ${randomBytes(4).toString('hex')}`;

    await page.goto(`${srv.base}/drop`, { waitUntil: 'domcontentloaded' });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true, 'create page fits 360px');
    await page.fill('#drop-text', note);
    assert.match(await page.textContent('#drop-count'), /^0 \/ 5000$|^\d+ \/ 5000$/);
    await page.click('#create-drop');
    await page.waitForFunction(() => document.getElementById('drop-result')?.hidden === false, null, { timeout: 10_000 });

    const readLink = await page.inputValue('#read-link');
    const receiptLink = await page.inputValue('#receipt-link');
    assert.match(readLink, /\/d\/[A-Za-z0-9_-]{22}#k=[A-Za-z0-9_-]{43}$/);
    assert.match(receiptLink, /\/d\/[A-Za-z0-9_-]{22}\/status\/[A-Za-z0-9_-]{22}$/);
    assert.ok(!receiptLink.includes('#k='), 'receipt link carries no key');

    // Receiver: neutral page first; reloading (preview/prefetch) must not burn it.
    const receiver = await context.newPage();
    await receiver.goto(readLink, { waitUntil: 'domcontentloaded' });
    assert.match(await receiver.textContent('body'), /Someone left you a note\. It will be destroyed after you read it\./);
    assert.ok(!(await receiver.textContent('body')).includes(note), 'note is not visible before reveal');
    await receiver.reload({ waitUntil: 'domcontentloaded' });
    assert.ok(await receiver.isVisible('#reveal-btn'), 'reload did not consume the drop');

    await receiver.click('#reveal-btn');
    await receiver.waitForFunction(
      () => document.getElementById('revealed-text')?.value?.length > 0,
      null,
      { timeout: 10_000 },
    );
    assert.equal(await receiver.inputValue('#revealed-text'), note);
    assert.match(await receiver.textContent('body'), /This note is now destroyed\./);

    // The same read link is now burned for everyone.
    const late = await context.newPage();
    await late.goto(readLink, { waitUntil: 'domcontentloaded' });
    assert.match(await late.textContent('body'), /This note was already read or has expired/);
    assert.equal(await late.locator('#reveal-btn').count(), 0);

    // Receipt reports read + time, and never the note.
    await late.goto(receiptLink, { waitUntil: 'domcontentloaded' });
    const receiptText = await late.textContent('#drop-status');
    assert.match(receiptText, /read at \d{4}-\d{2}-\d{2}T/);
    assert.ok(!receiptText.includes(note));
  } finally {
    await browser.close();
    await srv.stop();
  }
});

test('dead drop create without WebCrypto fails clearly and sends nothing', { skip: engineSkip('chromium') }, async () => {
  const srv = await startServer({ UMBRA_DROP_DELAY_MS: '0' });
  const browser = await playwright.chromium.launch();
  try {
    const context = await browser.newContext();
    await context.addInitScript(HOSTILE_ENV);
    const page = await context.newPage();
    let posts = 0;
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/drop')) posts += 1;
    });
    await page.goto(`${srv.base}/drop`, { waitUntil: 'domcontentloaded' });
    await page.fill('#drop-text', 'must never be sent');
    await page.click('#create-drop');
    await page.waitForFunction(
      () => /WebCrypto is unavailable/.test(document.getElementById('drop-error')?.textContent || ''),
      null,
      { timeout: 10_000 },
    );
    assert.equal(posts, 0, 'no plaintext fallback request was made');
    const health = await (await fetch(`http://127.0.0.1:${srv.healthPort}/health`)).json();
    assert.equal(health.drops.stored, 0);
  } finally {
    await browser.close();
    await srv.stop();
  }
});


test('transmissions at 360px with JavaScript disabled: no overflow, no external requests, reduced motion honoured', { skip: engineSkip('chromium') }, async () => {
  const srv = await startServer();
  const browser = await playwright.chromium.launch();
  try {
    const context = await browser.newContext({
      viewport: { width: 360, height: 640 },
      javaScriptEnabled: false,
    });
    const page = await context.newPage();
    const external = [];
    page.on('request', (req) => {
      const url = new URL(req.url());
      if (url.host !== new URL(srv.base).host) external.push(req.url());
    });

    await page.goto(`${srv.base}/transmissions`, { waitUntil: 'domcontentloaded' });
    assert.match(await page.locator('body').innerText(), /next: unknown/);
    let overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    );
    assert.equal(overflow, false, 'transmissions page must not overflow at 360px');

    const action = await page.locator('form[action^="/transmissions/"]').first().getAttribute('action');
    assert.ok(action && action.endsWith('/decode'), 'a decode box is present');
    await page.goto(`${srv.base}${action.replace(/\/decode$/, '')}`, { waitUntil: 'domcontentloaded' });
    overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    );
    assert.equal(overflow, false, 'single transmission page must not overflow at 360px');
    assert.deepEqual(external, [], 'transmissions pages make zero external requests');

    const calm = await browser.newContext({
      viewport: { width: 360, height: 640 },
      javaScriptEnabled: false,
      reducedMotion: 'reduce',
    });
    const calmPage = await calm.newPage();
    await calmPage.goto(`${srv.base}/transmissions`, { waitUntil: 'domcontentloaded' });
    const animationName = await calmPage.evaluate(() =>
      getComputedStyle(document.querySelector('.transmission-rings')).animationName,
    );
    assert.equal(animationName, 'none', 'ring drift is disabled under prefers-reduced-motion');
  } finally {
    await browser.close();
    await srv.stop();
  }
});

test('name screen entry flow at 360px: random fills only, join, taken, change name', { skip: engineSkip('chromium') }, async () => {
  const srv = await startServer();
  const browser = await playwright.chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 360, height: 640 } });
    const page = await context.newPage();
    await page.goto(`${srv.base}/r/lobby`, { waitUntil: 'domcontentloaded' });

    assert.ok(await page.locator('#name-form').isVisible(), 'name screen shown before joining');
    assert.equal(await page.locator('#messages').count(), 0, 'chat is not shown before joining');
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    );
    assert.equal(overflow, false, 'name screen must not overflow at 360px');

    // Random only fills the field; it never joins.
    await page.click('#name-random');
    const suggested = await page.inputValue('#name-input');
    assert.match(suggested, /^[a-z]+-[a-z]+$/, 'random fills a candidate name');
    assert.ok(await page.locator('#name-form').isVisible(), 'still on the name screen after Random');

    await page.fill('#name-input', 'FlowTester');
    await Promise.all([
      page.waitForSelector('#you-handle', { timeout: 10_000 }),
      page.locator('#name-form button[type="submit"]').click(),
    ]);
    assert.equal(await page.textContent('#you-handle'), 'FlowTester');

    // A second visitor choosing the same name gets only the generic error.
    const context2 = await browser.newContext({ viewport: { width: 360, height: 640 } });
    const page2 = await context2.newPage();
    await page2.goto(`${srv.base}/r/lobby`, { waitUntil: 'domcontentloaded' });
    await page2.fill('#name-input', 'flowtester');
    await page2.locator('#name-form button[type="submit"]').click();
    await page2.waitForFunction(
      () => document.getElementById('name-error')?.hidden === false &&
        document.getElementById('name-error')?.textContent.includes('That name is taken. Pick another.'),
      null,
      { timeout: 10_000 },
    );

    // Change name from the composer control.
    await page.fill('#nick-input', 'FlowRenamed');
    await page.locator('#nick-change-form button[type="submit"]').click();
    await page.waitForFunction(
      () => document.getElementById('you-handle')?.textContent === 'FlowRenamed',
      null,
      { timeout: 10_000 },
    );
  } finally {
    await browser.close();
    await srv.stop();
  }
});
