# umbra

anonymous, ephemeral, end-to-end encrypted chatrooms. reachable **only** as a Tor v3 onion
service — there is no clearnet listener, no account system, and no database.

Everything lives in RAM. Restart the app and every room, message, handle and key is gone.

```
        Tor network
             │   v3 onion service + proof-of-work defenses
      ┌──────▼──────┐        umbra (internal, no egress)        ┌─────────────┐
      │     tor     │◄────────────────────────────────────────►│     app     │
      │  :9050 off  │      HiddenServicePort 80 → app:3000      │  :3000      │
      └──────┬──────┘                                           └─────────────┘
             │ egress bridge (Tor traffic only)
             ▼
        the internet
```

The `app` container publishes no ports and sits only on an `internal` Docker network, so it
cannot be reached from the host, the LAN, or the internet. `tor` is the only bridge, and it
only forwards the onion service (`HiddenServicePort 80 app:3000`).

Health checks live on a **separate port** (`3001`) bound to loopback inside the `app`
container. Tor does not forward it, so `/health` is unreachable through the onion service;
only the in-container Docker healthcheck (and `docker compose exec`) can reach it.

---

## Quick start

```bash
docker compose up -d --build
docker compose logs -f app
```

First boot takes a while: Tor has to bootstrap and publish the service. When it is ready the
app prints:

```
[umbra] onion service ready: http://<56-char-address>.onion
```

Open that address in Tor Browser. To read it again later:

```bash
docker compose exec tor cat /var/lib/tor/umbra/hostname
```

The address is also exposed in the UI sidebar **Circuit** card (shortened, click to copy the
full value).

### Requirements

- Docker Engine with Compose v2
- Tor Browser (or any client that can reach v3 onion services). Proof-of-work defenses are
  enabled, so clients should run Tor 0.4.8+ / a recent Tor Browser.

---

## Run on your phone

No Docker, no computer needed — just your phone. This was written for a complete beginner
with a Samsung Galaxy A71 (any recent Android phone works the same way). Do it in this order:

### 1. Install two apps

- **Termux** — install it from **F-Droid** (f-droid.org). Do *not* use the Google Play Store
  version; it is years out of date and broken. In F-Droid, search "Termux", install it, and
  also install **Termux:API** (search "Termux:API") — the keep-awake step below needs it.
- **Tor Browser** — install it from F-Droid or Google Play (publisher: Tor Project). This is
  the browser you will open your Umbra address in.

### 2. Type these 4 lines in Termux

Open Termux. You will see a black screen with white text and a `$` — that is normal. Tap the
screen, paste/type each line, and press **Enter** after each one:

```
pkg install -y git
git clone https://github.com/oliviajomphe0-wq/umbra.git
cd umbra
bash scripts/termux-setup.sh
```

(The repository is private. When GitHub asks for a password during clone, paste a
personal access token instead: on github.com go to Settings → Developer settings →
Personal access tokens → Tokens (classic), generate one with the `repo` box ticked,
and paste it as the password. Your normal GitHub password will not work.)

These install Git, download Umbra, then install Node.js, Tor and `age`, and set everything up.
The first run can take a few minutes — you will see lots of scrolling text and the battery may
get warm. That is normal. Wait until you see the words **`Done. Now start Umbra with:`** and a
fresh `$` prompt.

### 3. Start Umbra

```
bash scripts/termux-start.sh
```

Wait about a minute on the first run (Tor is connecting to the network). When it is ready,
the screen will show a boxed message like this — your address will be different:

```
============================================================
  YOUR UMBRA ADDRESS — keep this secret:

        http://abcdefghijkmnpqrstuvwxyz23456789abcdefghijkm.onion

  Open that address in Tor Browser on this phone.
  Press Ctrl+C here to stop Umbra.
============================================================
```

**Leave this screen open.** Umbra runs right here in Termux. If you close Termux or swipe it
away, Umbra stops. Pressing **Ctrl+C** (in Termux: volume-down + `C`, or swipe down and pick
"C" from the extra keys row) stops it on purpose.

### 4. Open your address in Tor Browser

1. Copy the `http://….onion` address shown in Termux (long-press to select it).
2. Open **Tor Browser**, let it connect, and paste the address into its address bar.
3. You should see the Umbra landing page. Tap **Enter the lobby** to chat publicly, or
   **Create private room**, copy the invite link (it ends in `#k=…`), and send that link to
   whoever you want to chat with. Nothing works in a normal browser — it must be Tor Browser.

### Keeping your phone awake

Android will try to put Termux to sleep and kill Umbra. Two things help:

- `termux-start.sh` already asks Termux to stay awake (`termux-wake-lock`) when it starts.
  It needs the **Termux:API** app installed (step 1) to work.
- Still set Termux to "Unrestricted" battery usage: **Settings → Apps → Termux → Battery →
  Unrestricted**. On Samsung phones also check **Settings → Battery → Background usage
  limits** and remove Termux from "Put unused apps to sleep" / sleeping apps.

Even with a wake lock, locking the phone screen for hours may pause things — Umbra is a
leave-it-running-in-Termux setup, not a background service. Restart it any time with
`bash scripts/termux-start.sh`; your `.onion` address stays the same because the Tor keys
live in `~/.umbra/tor/` on the phone. Wipe everything by deleting the `umbra` folder and
`~/.umbra`.

---

## Using it

- **Landing page** — opening the onion address serves `/`, a static front door with links to
  the spaces below. It sets no cookie and creates no session or presence entry; it works fully
  with JavaScript disabled. (`/welcome` redirects to `/`.)
- **Lobby** — the permanent public lobby lives at `/r/lobby`: no invite, no key, plaintext
  messages labeled **PUBLIC · not end-to-end encrypted** in the header. Opening any room
  first shows a **Choose your name** screen — the chat isn't shown and you aren't
  present, listed, or counted until a name is accepted. Lobby messages still expire
  after 24 hours.
- **Create private room** — every private room gets a random 12-character slug and is
  encrypted end-to-end: with JS enabled the browser generates a 32-byte room key in the URL
  fragment (`#k=…`), and the server **rejects plaintext in private rooms outright** (relay
  and form post alike) — there is no downgrade path. The lobby is the only plaintext space.
- **Invite** — the room header's *Copy invite* button copies the full link, key included.
  Anyone with the link can read and write. Anyone without the key sees ciphertext.
- **Identity** — no accounts. A random session token (HttpOnly `SameSite=Strict` cookie scoped
  to the room path, `sessionStorage` sid as fallback) owns your nickname, color, moderator
  state, mute and ban. Nothing is tied to a connection, so dropped requests change nothing.
- **Names** — you choose your name (2–20 characters, ASCII letters/numbers/dash/underscore,
  whitespace trimmed; no spaces or emoji), first come, first served. Uniqueness is per room,
  case-insensitive and skeleton-based (0→o, 1/i→l, dashes/underscores ignored), so
  look-alikes can't coexist; role names (`admin`, `administrator`, `owner`, `root`, `system`,
  `moderator`, `mod` and look-alikes) are reserved for everyone. Every rejection says only
  “That name is taken. Pick another.” A name stays yours while your session is present or
  away and is released when it leaves (after the leave grace) or is abandoned — then anyone
  may take it, and a returning session chooses again (its last name is suggested in this
  browser when still free). A stable random colour dot travels with the name, and past
  messages keep the name and colour they were sent with. You can change your name once per
  5 minutes (one muted “\<old\> is now \<new\>” line; the old name frees immediately). The
  same screen and rules apply with JavaScript off, via a plain form post.
- **Presence** — five states derived server-side from timestamps only: **just joined**
  (first 30 s, “new” tag), **active** (interacted in the last 2 min, tab visible),
  **idle** (polling but quiet for 2+ min, slightly dimmed), **away** (tab hidden or not
  polling for 60 s+, dimmed more) and **left** (beacon leave on pagehide, or 10 min of
  silence — removed from the list). Header counts joined+active+idle as “N here” plus
  “+M away”. The client reports interaction (throttled to one flag per 15 s) and tab
  visibility piggybacked on its polls; it can never set its own state. All thresholds are
  env-configurable (`UMBRA_JOINED_MS`, `UMBRA_ACTIVE_MS`, `UMBRA_AWAY_MS`, `UMBRA_GONE_MS`,
  `UMBRA_LEAVE_GRACE_MS`, `UMBRA_ABANDON_MS`). A session that is hidden/away with no real
  interaction for 15 minutes counts as **left** even if its polls keep arriving — polling
  alone never keeps a hidden, non-interacting tab alive. After 5 minutes hidden the client
  stops polling entirely and resyncs on return with the same session/nickname. Join/leave
  appear as small system lines, rate-limited to one per person per 30 s, never announced
  for a quick reconnect inside the grace period.
- **Transport** — plain HTTP long-polling (`GET /r/<slug>/poll` holds up to 25 s and returns
  the moment something changes). No WebSocket is used or required, so it behaves like a
  stateless HTTP chat over Tor.
- **Ephemerality** — messages expire 24 hours after they arrive; a sweeper runs every minute.
  The service keeps at most 500 messages per room and 200 rooms. Rooms with no sessions and
  no activity for 24 hours are evicted entirely.

Rooms joined from the sidebar are just the slug — no key — so they open locked. Paste the
invite link (or the `#k=…` value) into the unlock box to read and write.

### Spaces (landing-page cards)

The landing page's **Spaces** grid is driven by one config array, `server/spaces.js`. Each
entry has `id`, `title`, `description`, `href`, `status` (`live` or `soon`) and `order`.
Live entries render as clickable cards (a `method: "post"` entry renders a create form
instead, as Private rooms does); `soon` entries render as dashed, non-clickable cards.
Adding a future space means adding one object to that array — no template or route changes
unless the space itself needs a new route. By default only the live Lobby, Private rooms
and Dead drop cards are rendered; there are no placeholder cards.

Fonts are self-hosted Latin subsets (Inter and JetBrains Mono under `public/fonts/`) — the
landing page makes zero external requests and needs no JavaScript at all.

### Guide (retired) and the content engine

The Guide has been retired: there is no Guide card on the landing page and `/guide*`
returns 404. Its two articles are preserved, unserved, in `content/archive/guide/`.

What remains is the reusable content engine in `server/content.js`: strict Markdown
front-matter parsing and validation (`ContentError` naming file, field and reason),
collection loading, a reloadable content store (a failed load keeps the previous
content live and logs the error), and safe Markdown rendering (raw HTML disabled;
external/dangerous links and images in article text never become clickable or loaded
resources). Validate the archived articles any time with:

```bash
npm run check-content   # prints file, field and reason; exits non-zero on any problem
```

### Transmissions

**Transmissions** is a quiet numbers-station page at `/transmissions`: the latest
transmission, a `next: unknown` line, and an archive of the last 7 days. A transmission
is a codename, a timestamp, and blocks of 5-digit groups. Most are automatic noise;
some are written by the operator and hide a real sentence that only a visitor holding
the key can decode. There are no accounts and no visitor posts, so there is nothing to
moderate — and, like the rest of Umbra, no JavaScript, cookies, sessions, presence, or
external requests (the page is `noindex`).

- **Schedule and noise** are derived deterministically from a local secret seed
  (`~/.umbra/station-seed`, 32 random bytes created on first start, mode `0600`, never
  logged, shown, or committed): HMAC gives 1–3 transmission times per day at irregular
  hours and the noise digit groups for each. Everything is computed on request from the
  clock, so a restart changes nothing and the archive rebuilds itself. An existing seed
  file is never overwritten; an invalid one is left as-is and an ephemeral in-memory
  seed is used for that process instead.
- **Written transmissions** are plain-text files in `~/.umbra/transmissions/` —
  deliberately **outside the repo** — with front matter (`datetime`, `codename`,
  optional `note`) and the digit groups as the body. They are loaded with the same
  strict loader as the content engine: a broken file is skipped and logged with its
  file and reason (the app still boots), and an admin can reload them without a restart.
- **Authoring:** `scripts/new-transmission.sh` reads your sentence and key silently
  (`read -s` — nothing in shell history or process arguments), encodes them, writes the
  file, and prints the digit groups. The scheme is a one-time-pad-style digit addition
  keyed from an HMAC expansion of your key; a wrong key decodes to plausible gibberish
  with no error and no "wrong key" signal, so nobody can tell how close they are.
  **This is a puzzle for atmosphere, NOT strong security** — real secrets belong in
  Dead drop, not in a transmission.
- **Decoding:** every transmission has a decode box. It works without JavaScript:
  `POST /transmissions/:id/decode` takes the key in the request body (never a URL or
  fragment), pays a constant small delay, and stores/logs nothing. Attempts are
  rate-limited **globally** across the whole instance (every visitor looks like the
  same IP over Tor), so the limit triggers for everyone together.

### Dead drop (one-read notes)

`/drop` leaves a note that can be read **exactly once**. The browser generates a 256-bit key,
encrypts the note with AES-GCM (random IV), and posts only ciphertext + IV. The key stays in
the read link's fragment (`/d/<id>#k=…`); the server never sees it. Creating returns two
links: the **read link** (with key, single use) and a **receipt link** (no key, separate
128-bit secret; only its hash is stored) that later shows unread / read-with-time / expired.

The guarantee and its limits, precisely:

- `GET /d/<id>` only ever shows a neutral “Someone left you a note…” page with a button. It
  never consumes or reveals anything, so link previews, bots and prefetchers cannot burn a note.
- `POST /d/<id>/reveal` atomically returns the ciphertext and deletes it in one step; exactly
  one of any number of simultaneous reveals succeeds. Burned, expired and never-existed ids
  return the identical “This note was already read or has expired” response, so ids cannot be
  probed. Receipts are compared with `timingSafeEqual` against a stored hash.
- The server deletes the ciphertext on first reveal (or at expiry) and never writes drops to
  disk; a restart wipes everything. But the operator can always snapshot memory/ciphertext
  *before* the burn — one-read is a server-behaviour guarantee, not protection from a
  malicious operator. Likewise, **a leaked read link lets whoever opens it first read the
  note**; the receipt link is how you notice that (it flips to “read” with a timestamp).
- Limits: 5,000 characters, 8 KB ciphertext, expiry selectable up to 7 days
  (`UMBRA_DROP_MAX_TTL_S`, default chosen 24 h), 500 stored drops by default
  (`UMBRA_DROP_MAX`), global per-minute creation and failed-reveal caps with a small constant
  reveal delay (`UMBRA_DROP_CREATES_PER_MIN`, `UMBRA_DROP_REVEAL_FAILS_PER_MIN`,
  `UMBRA_DROP_DELAY_MS`; over-cap answers are a plain “busy, try later”). A sweeper deletes
  expired drops every minute. Moderators and admins cannot read notes (ciphertext only);
  diagnostics expose only aggregate counts (stored / created / burned in the last hour) via
  the loopback health payload — never ids or content.
- No-JS is **off by default**. With `UMBRA_DROP_NOJS=1`, the no-JS form stores a
  server-readable note and every drop page carries a persistent “NOT end-to-end encrypted:
  the server can read this note until it is read” warning. With the flag off, no-JS visitors
  are told to enable JavaScript and nothing is stored in plaintext. If `crypto.subtle` is
  unavailable, creation fails with a clear message and sends nothing.

### Moderation and admin (password login, no accounts)

There are two instance passwords and no accounts. **MOD** is the everyday moderator role;
**ADMIN** is reserved for the instance owner and sits above it. Neither password is ever
stored in plaintext — only scrypt hashes (per-hash salt, mode 600):

```bash
bash scripts/set-mod-password.sh     # >= 12 characters -> ~/.umbra/mod-password-hash
bash scripts/set-admin-password.sh   # >= 16 characters -> ~/.umbra/admin-password-hash
bash scripts/termux-start.sh         # restart Umbra
```

Both setters prompt silently twice and refuse a password equal to the other role's current
password (checked without ever putting the candidate in shell history or process arguments).
Overrides: `UMBRA_MOD_PASSWORD_FILE`, `UMBRA_ADMIN_PASSWORD_FILE`. With Docker, generate both
hash files on the host the same way and Compose mounts them read-only. A missing file disables
that login; changing a file revokes that role's live sessions immediately.

In the composer's bottom row there is one ghost **MOD** button (disabled as “mod not
configured” when neither file exists; the no-JS page links to `/mod`). Tapping it opens the
password dialog. The server checks the submitted password against **both** hashes on every
attempt (admin first, then mod) so response time never reveals which matched — or whether an
admin password exists — pads every attempt to a constant ~1 second, and returns only the
resulting role (`admin` or `mod`). Failure shows only “wrong password”. The button then shows
**MOD ON** (filled accent) for a moderator or **ADMIN ON** (filled gold) for an admin; tapping
either leaves that role. Rights last 12 hours, apply in every room, end on restart/leave/
password change, and a session holds exactly one role at a time. In private rooms both roles
still see only ciphertext.

Role semantics, enforced server-side (the client never decides its own role):

- Moderators: delete, clear, lock, notice and close rooms, and kick/mute/ban plain members.
- Admins: everything a moderator can do, plus kick, mute, ban and **remove mod** (revoke a
  role session on demand) moderators and other admins. A moderator cannot act on a moderator
  or an admin at all.
- Badges are server-stamped: admins show only the gold crown **ADMIN** badge (messages keep
  the badge they were sent with); moderators show **MODERATOR**. The names `moderator`,
  `admin`, `administrator`, `owner`, `root`, `system` and look-alikes cannot be chosen.

Brute force: both passwords share one global lockout — 5 failures per 10 minutes, then
exponential backoff (1, 2, 4 … minutes, up to 1 hour) with the constant ~1 s delay. Because a
stranger could trigger it to block the owner, someone with local shell access can reset it
deliberately with `bash scripts/clear-lockout.sh` (it touches `~/.umbra/mod-lockout-clear`,
which the server watches; override with `UMBRA_MOD_CLEAR_FILE`).

Every action is authorized by the session's verified role and applied to the target's session
token (bans are by session token, never IP). Clients learn results from their next poll. With
JavaScript off, the **/mod** page uses the same form and shows the same role, controls and
diagnostics (state, seconds since interaction/poll, visibility and reason — moderators and
admins only).

Reloads never create rooms and never change your identity: JS mode uses long-polling
exclusively (the auto-refresh meta tag exists only inside `<noscript>`), and the session
token survives reloads via the cookie. The client keeps the room key and last handle in
tab-scoped `sessionStorage`.

---

## Encryption

The server relays ciphertext and never sees the room key. Private rooms are
ciphertext-only — the relay and the form endpoint both reject plaintext there — while the
lobby is plaintext-only and rejects ciphertext. The two kinds cannot downgrade into
each other.

1. The secret is 32 random bytes, base64url-encoded, placed after `#` in the URL. Browsers do
   not send fragments to servers, and `Referrer-Policy: no-referrer` is set as a second guard.
2. In the browser:
   - key material = `HKDF-SHA256(secret, salt = room slug, info = "umbra/v1")`
   - messages = `AES-256-GCM`, random 12-byte IV, `additionalData = room slug`
   - plaintext payload = `{ "v": 1, "t": "<message>" }`
3. The wire envelope is `{ "k": "aes-gcm", "iv": "…", "ct": "…" }`. The server validates shape
   and length, stores it in RAM, and broadcasts it to the room.
4. Message text is capped at 2,000 characters in the client and on the fallback path. The
   ciphertext envelope is capped at 4,000 base64url characters server-side.

Keys are not stored in `localStorage` or anywhere on disk. In JS mode the tab also keeps a
copy in `sessionStorage` (room key, chosen name — tab-scoped only,
gone when the tab closes) so reloads don't drop your identity; the fragment remains the
portable copy. Losing both loses the room's history for you.

### JavaScript-off fallback (Tor Browser "Safest")

With JS disabled there is no WebCrypto, so the fallback is a server-rendered page with a plain
`POST` form and a 20-second meta refresh (`UMBRA_NOJS_REFRESH_S` to change it). That form can only post to the **lobby** — private
rooms reject plaintext server-side, so JS-off users get placeholders there and should use the
lobby or turn JS back on. **Lobby messages are unencrypted and visible to the server and to
every visitor.** The page renders a `<noscript>` warning saying exactly this; use Standard
mode when you want end-to-end encryption.

So there is no ambiguity about which mode you are in: private-room pages show a persistent
**UNENCRYPTED** marker in the header (and a per-message tag on any plaintext), while the
lobby shows one **PUBLIC · not end-to-end encrypted** header label and no per-message tags.
With JS enabled the private-room header marker disappears as soon as the room is
end-to-end encrypted (key present or ciphertext history).

The fallback keeps a stable handle across refreshes by carrying it in the refresh URL
(`?h=…&c=…`). Unsent drafts are cleared by each refresh. Moderators in no-JS mode use the
**/mod** page: posting the password there marks the session cookie (`umbra_sid`,
`SameSite=Strict`) as moderator server-side, so rights survive refreshes with the password
never in a URL.

---

## Privacy hardening

| Control | Implementation |
| --- | --- |
| No access logs | Fastify runs with `logger: false`, request logging disabled; socket errors are swallowed |
| No IP handling | The app never reads or stores client IPs; behind Tor they are proxy addresses anyway |
| Health endpoint isolation | `/health` runs on loopback port 3001 inside the `app` container only; Tor forwards just `80 -> app:3000`, so health is unreachable via the onion service (and `/health` on the public port returns 404) |
| Session cookie only | Session identity is a random HttpOnly `SameSite=Strict` cookie (`umbra_sid`, `Path=/`; a `sessionStorage` sid is the fallback when cookies are blocked). Moderator rights are a server-side flag on that session after password login — there is no moderator cookie or token. No content is ever stored client-side beyond the URL fragment and tab-scoped `sessionStorage` |
| No analytics / CDNs / external requests | Inter and JetBrains Mono are self-hosted woff2; all CSS/JS is local |
| No flash of unstyled content | Critical CSS is inlined in `<head>` (dark ground + splash) before the render-blocking stylesheet, a “connecting…” splash covers the viewport until the first poll succeeds (hidden instantly with JS off), and every initially-hidden element carries `hidden`. CSP allows inline *styles* only (`style-src 'self' 'unsafe-inline'`); scripts remain `'self'`-only |
| Strict headers | CSP `default-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Permissions-Policy`, COOP, `X-Frame-Options: DENY` |
| XSS | Rendered text uses `textContent` only, never `innerHTML`; server templates escape every interpolation |
| Rate limiting | Token bucket per session: 3 msg/s sustained, burst 6; max 2,000 chars per message; sends are idempotent per client id |
| Capacity limits | 500 messages per room, 200 rooms (further creation gets 503), rooms idle >24h evicted, 60 new rooms per minute, long-poll waiters capped |
| Moderation without accounts | Two instance passwords (MOD ≥12 chars, ADMIN owner-only ≥16 chars), each a scrypt hash file (`UMBRA_MOD_PASSWORD_FILE` / `UMBRA_ADMIN_PASSWORD_FILE`). `POST /mod/login` checks both hashes on every attempt (admin first), pads to a constant ~1 s, and returns only the role. Shared global lockout: 5 fails/10 min, exponential backoff to 1 h, clearable only from a local shell (`scripts/clear-lockout.sh`). A session holds exactly one role for 12 h; Leave, expiry, restart, or changing that role's password revokes it. Admins alone may act on/revoke moderators and admins. Badges are server-stamped; `moderator`/`admin`/`owner`/`root`/`system` look-alikes are reserved handles |
| Presence without connections | Five timestamp-derived states per session token: joined < 30 s, active = interacted < 2 min + visible, idle = polling but quiet 2 min+, away = hidden or no poll for 60 s+, gone after 10 min. Header: “N here” (joined+active+idle) plus “+M away”. Explicit `sendBeacon` leave on pagehide (20 s resume grace) so the counter drops when people actually leave; quick resumes announce nothing |
| Stateless transport | HTTP long-polling only (`UMBRA_POLL_MS`, 25 s hold): a dropped or failed request changes nothing; clients retry with jittered backoff; message ids are monotonic per room so nothing is lost or duplicated |
| Dead-drop hygiene | One-read notes are memory-only ciphertext (8 KB cap, ≤7 days, 500 stored), revealed by an atomic POST that destroys them; GET/preview requests burn nothing. Receipts are separate 128-bit secrets stored only as hashes and compared with `timingSafeEqual`; reveal failures share one generic response and a global per-minute cap with a constant delay. No cookies/sessions are created by any drop route; aggregate counts only in the loopback health payload |

---

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/` | landing page (front door; no cookie/session created) |
| `GET` | `/transmissions` | numbers-station page: latest transmission, `next: unknown`, last-7-days archive (no cookie/session created) |
| `GET` | `/transmissions/:id` | one transmission with its decode box |
| `POST` | `/transmissions/:id/decode` | decode a transmission with a key posted in the body (global rate limit, constant delay, nothing stored or logged) |
| `POST` | `/transmissions/reload` | admin-only reload of written transmissions from `~/.umbra/transmissions/` |
| `GET` | `/welcome` | redirect to `/` (legacy) |
| `GET` | `/r/:slug` | room page (JS client; server-rendered no-JS fallback) |
| `GET` | `/r/:slug/poll` | **long-poll** transport: `since=<message id>&v=<state version>&sid=<session>`; holds up to 25 s, returns on change |
| `POST` | `/r/:slug/send` | send a message (`{ cid, m }` JSON, or form fields for no-JS); idempotent per `cid` |
| `GET` | `/drop` | dead-drop create page (no-JS explanation when `UMBRA_DROP_NOJS` is off) |
| `POST` | `/drop` | store a ciphertext note; returns `{ id, receipt }` (receipt shown once) |
| `GET` | `/d/:id` | neutral reveal page — a GET never consumes or reveals the note |
| `POST` | `/d/:id/reveal` | atomically returns ciphertext and destroys it; identical generic error otherwise |
| `GET` | `/d/:id/status/:receipt` | creator receipt: unread / read (with time) / expired — never the note |
| `POST` | `/r/:slug/nick` | claim a name on first join, or change it later (once per 5 min); every rejection uses the same generic error |
| `GET` | `/mod?room=<slug>` | no-JS moderator page (password form + control forms) |
| `POST` | `/mod/login` | password login (body only; also `/r/:slug/mod/login`); checks admin then mod hash every attempt, constant ~1 s delay, shared lockout; returns `{ role }` |
| `POST` | `/mod/logout` | leave mod for this session (also `/r/:slug/mod/logout`) |
| `POST` | `/r/:slug/mod` | moderator actions (`{ action, ... }`, session-flag authorized); results arrive via poll |
| `POST` | `/rooms` | create room from a plain form |
| `POST` | `/api/rooms` | create room from JS (`{ "slug": "..." }`) |
| `GET` | `/api/circuit` | current onion address for the sidebar |
| `GET` | `:3001/health` | liveness **inside the app container only** (loopback port 3001; not forwarded by Tor, 404 on the public port) |

There is no WebSocket endpoint: the lobby and rooms work with no WebSocket support at all.

`/health` is not reachable through the onion service at all. It exists on loopback port 3001
inside the container for the Docker healthcheck and local `docker compose exec` checks:

```bash
docker compose exec app node -e "fetch('http://127.0.0.1:3001/health').then(r=>r.text()).then(console.log)"
```

---

## Backing up the onion keys

The service keys live in the named volume `umbra_tor-keys` at `/var/lib/tor/umbra/`. Lose that
volume and the `.onion` address is gone forever.

Backups use [`age`](https://age-encryption.org) in passphrase (scrypt) mode — no key files to
manage, authenticated encryption, and widely packaged:

```bash
sudo apt install age        # Debian/Ubuntu; macOS: brew install age
./scripts/backup-keys.sh
# or non-interactively: UMBRA_BACKUP_PASSPHRASE='long passphrase' ./scripts/backup-keys.sh my-backup.age
```

The script tars the key directory inside the `tor` container and encrypts it with
`age --encrypt --passphrase`, writing `umbra-keys-<timestamp>.tar.gz.age` and a `.sha256` next
to it. It prints the onion address and the restore command.

Notes on passphrases: `age` only reads passphrases from a terminal, never from stdin or the
environment. The scripts handle this for you — interactively they prompt (and confirm, and
enforce a minimum length), and with `UMBRA_BACKUP_PASSPHRASE` set they feed the passphrase
through a pty using the util-linux `script` command. If you let bare `age` prompt you, pick a
long passphrase and do **not** leave it empty (age would autogenerate one you'd have to save).

Keep the archive offline. Anyone with it can impersonate your service.

### Restoring

```bash
docker compose down                 # stops both containers; volumes are kept
./scripts/restore-keys.sh umbra-keys-20260101T000000Z.tar.gz.age
docker compose up -d
```

Manual restore is the same idea:

```bash
docker compose stop tor app
age --decrypt -o keys.tar.gz umbra-keys-20260101T000000Z.tar.gz.age   # prompts for the passphrase
docker compose run --rm -T --no-deps --entrypoint sh tor -c '
    tar -C /var/lib/tor -xzf - &&
    chown -R tor:tor /var/lib/tor/umbra &&
    chmod 700 /var/lib/tor/umbra' < keys.tar.gz
docker compose up -d
```

Do not run two instances with the same key at once. The network will talk to whichever
descriptor is newest, and clients will see a confusing service.

---

## Optional: vanity prefix (mkp224o)

A prefix like `umbra…` costs roughly 32<sup>n</sup> attempts for `n` characters; five or six
characters is already a long CPU search. This step is optional and not required for a working
service.

```bash
sudo apt install build-essential libsodium-dev autoconf automake libtool pkg-config
git clone https://github.com/cathugger/mkp224o.git
cd mkp224o
./autogen.sh
./configure
make -j"$(nproc)"

# search for keys starting with "umbra"
./mkp224o -d keys -n 1 umbra
```

`keys/` then contains a directory such as `umbra….onion/` with `hostname`,
`hs_ed25519_secret_key` and `hs_ed25519_public_key`. Install it into the volume:

```bash
docker compose stop tor
tar -C "keys/umbra<rest>.onion" -czf - . \
  | docker compose run --rm -T --no-deps --entrypoint sh tor -c '
      rm -rf /var/lib/tor/umbra/* &&
      tar -C /var/lib/tor/umbra -xzf - &&
      chown -R tor:tor /var/lib/tor/umbra &&
      chmod 700 /var/lib/tor/umbra'
docker compose up -d
```

Then back the new keys up. The old address is unreachable once the descriptor changes.

---

## Development (without Docker)

```bash
npm install
ONION_HOSTNAME_FILE=/tmp/fake-hostname npm start
# or: ONION_ADDRESS=exampleexampleexampleexampleexampleexampleexampleexample.onion npm start
```

Open <http://127.0.0.1:3000>. WebCrypto is available on localhost, so encryption works in
development. `ONION_HOSTNAME_FILE` defaults to `/var/lib/tor/umbra/hostname`; the server polls
it until it appears.

### Tests

```bash
npm test            # integration tests over real HTTP: health isolation, TTL expiry,
                    # rate limiting + idempotent sends, fragment-key isolation, room caps,
                    # moderator auth/forgery/privileges, nickname ownership, dropped
                    # requests, 5 clients with random failures (no lost/duplicated
                    # messages), fake-clock presence thresholds + beacon leave, idle stability
npm run test:backup # age backup/restore round-trip with a stubbed docker
                    # (needs: age, util-linux `script`)
npm run test:modpass # set-mod-password.sh under a pty (silent reads, 0600 scrypt file)
npm run test:adminpass # set-admin-password.sh + cross-password refusal + clear-lockout
```

The integration tests spawn the real server on ephemeral ports, so they exercise the actual
HTTP paths (long-poll, send, nick, mod) rather than reimplementations of them.

```bash
npm run test:browser # headless Firefox + Chromium: lobby renders and joins presence with
                     # storage blocked and crypto.subtle removed, the visible-error safety
                     # net, and the no-JavaScript path
                     # (needs once: npm i -D playwright && npx playwright install firefox chromium)
```

The suite also covers transport stability: dropped/aborted long-polls under Tor-like latency,
five clients with random failures never losing or duplicating messages, fake-clock presence
thresholds (active → away → gone) with beacon leaves and resume grace, and an idle run with
no presence flapping (5 minutes by default; set `UMBRA_IDLE_MS` to shorten it). The browser
suite adds a delayed-CSS/JS splash test and a 360 px mobile layout check (short PUBLIC pill,
44 px composer MOD button, beacon leave). Timings are tunable via `UMBRA_POLL_MS`,
`UMBRA_ACTIVE_MS`, `UMBRA_GONE_MS`, `UMBRA_LEAVE_GRACE_MS`, `UMBRA_ABANDON_MS`, `UMBRA_TTL_MS`,
`UMBRA_ROOM_IDLE_MS`, `UMBRA_MAX_ROOMS`, `UMBRA_NOJS_REFRESH_S` and `UMBRA_TEST_CLOCK`.

---

## Tor Session Runner (load/presence test tool)

`tools/session-runner/` simulates up to five simultaneous lobby visitors against your own
instance — one Tor client (local SOCKS 127.0.0.1:9050, per-session auth isolation) or
`--direct` against `http://127.0.0.1:3000`, or `--both`. It mirrors the real client exactly
(cookie jar, nick, long-poll cursors, throttled `act=1`, `vis` reports, idempotent sends,
leave beacon), never touches mod/drop/room-creation endpoints, and refuses any target that
isn't your onion address or loopback. Personas (chatty, lurker, idler, tab-hider, flaky,
leaver) and scenarios (mixed, join-storm, slow-bleed, reconnect-chaos) stress presence
transitions; a live 2-second view plus a JSON log (`./runner-logs/`, gitignored) report
latency percentiles per mode, error counts, presence disagreements, lifecycle mismatches
against the real thresholds, and message delivery/delay. Termux Tor needs
`SocksPort 127.0.0.1:9050` + `IsolateSOCKSAuth 1` in `~/.umbra/torrc` (new installs include
it; the hidden service is unaffected). Details and what it *can't* test (browser UI/CSS)
are in `tools/session-runner/README.md`.

```bash
node tools/session-runner/run.mjs --sessions 5 --scenario mixed --duration 10m
node tools/session-runner/run.mjs --sessions 3 --scenario mixed --duration 60s --direct
```

---

## Umbra Control (local dashboard)

`tools/control/` is a small supervisor + dashboard for running everything from taps instead
of commands. It binds **127.0.0.1 only** (`UMBRA_CONTROL_PORT`, default 3100), is never
forwarded through Tor (the torrc forwards only the app port, and the main app 404s every
control route), and protects itself with a scrypt dashboard password
(`~/.umbra/dashboard-password-hash`, set by `scripts/set-dashboard-password.sh`), an
HttpOnly `SameSite=Strict` 30-day session cookie, a Host allowlist, an Origin check on
every POST, a per-session CSRF token, and a global failed-login lockout with backoff. The
dashboard password must differ from both the mod and admin passwords. Children are spawned
with argument arrays from fixed allowlists only — no free-text input ever reaches a process —
and log views are redacted (tokens/password-like strings never displayed). The supervisor
never reads or touches the Tor secret key directory.

One-time setup (in Termux):

```bash
bash scripts/install-dashboard.sh   # sets the dashboard password, then autostarts on Termux open
```

Then open http://127.0.0.1:3100 (the installer also prints that line), log in, and pin it
with your browser's **Add to Home screen**. The dashboard starts when Termux opens
(`setsid nohup`, `termux-wake-lock`); `scripts/uninstall-dashboard.sh` removes the autostart
block (password/settings are kept). From the dashboard you can start/stop/restart Umbra
(app + Tor, with stale-PID cleanup, auto-restart capped at 3 per 10 minutes, and optional
auto-start), watch the onion address, uptime, lobby presence and Tor bootstrap status, run and live-control
session-runner tests (open/close individual sessions, per-session personas — always through Tor
to your own onion address), pick which log to read (App/Tor/Runner/Control, last 50 redacted lines;
app and Tor logs are `app.log`/`tor.log` in the data folder), and see consistency problems and run summaries.
Restart is deterministic (the old Tor is fully stopped and its ports/lock verified free before a new one
starts); if anything gets wedged, “Clean up and retry” stops leftovers, clears a stale Tor lock and starts
clean. Status updates arrive
over Server-Sent Events with polling fallback; losing the supervisor shows
“dashboard disconnected”.

Limits: Termux must be running (Android battery optimisation can kill it — allow
Unrestricted battery as in the phone setup above); restarting Umbra wipes rooms, unread
drops and moderator sessions; the runner tests the server and HTTP protocol, not the
browser UI.

---

## Threat model

This section is deliberately blunt. Umbra reduces some risks a lot and others barely at all;
knowing which is which matters more than the marketing version.

### What Umbra protects against

- **The server operator reading your messages (encrypted mode).** With JavaScript enabled and
  the room key in the link fragment, message bodies are AES-256-GCM ciphertext before they
  leave the browser. The server stores and relays ciphertext only, and by construction never
  receives the key (fragments are not sent in HTTP requests — covered by a test).
- **History at rest.** There is no database and no chat data on disk. Messages live in RAM for
  24 hours, then are swept; restarting the container destroys every room and message. A seized
  or imaged disk yields no conversation history (the onion keys in the `tor` volume are the
  exception — see below).
- **Casual network exposure.** The service has no clearnet address, publishes no host ports,
  and the app container has no egress route. Interacting with it requires Tor, which hides the
  server's network location from visitors and the visitor's address from the server.
- **Third-party tracking.** No analytics, no CDNs, no external fonts or requests: nothing
  phones home, and the only origin a client ever talks to is the onion service itself.
- **Opportunistic abuse.** Per-socket rate limiting, global room/socket caps, message-size
  limits and Tor's proof-of-work defenses bound the cheap ways to flood or exhaust it.

### What Umbra does **not** protect against

- **Traffic analysis and metadata.** The relay necessarily sees who joined which room and
  when, message timing and sizes, ciphertext lengths, handles/colors and presence counts.
  A global passive adversary — or anyone who can observe both ends — can correlate traffic
  despite Tor. Lengths alone leak a lot; padded/traffic-shaped messaging is out of scope.
- **A compromised server or host.** You are trusting the machine running this code. Someone
  who controls it can serve modified JavaScript that exfiltrates keys as users load the page
  (the client code is self-hosted *by that server*, so there is no independent supply chain to
  fall back on), dump process memory (which holds plaintext fallback messages), or watch
  ciphertext. Self-hosting removes third parties; it does not remove the operator.
- **The no-JS fallback.** In Tor Browser *Safest* mode there is no WebCrypto, so fallback
  messages are plaintext and fully visible to the server. The persistent UNENCRYPTED markers
  exist to make sure nobody mistakes that mode for the encrypted one — they do not fix it.
- **Endpoint compromise.** Malware, a shoulder-surfed screen, browser history/console, or
  anyone you forwarded the invite link to can read everything. The room key lives in URLs, so
  it ends up in browser history, bookmarks, chat logs and screenshots. Treat invite links as
  credentials.
- **Key compromise + recorded ciphertext = readable history.** There is no per-message forward
  secrecy: one room key opens every message encrypted under it. Anyone who recorded relay
  traffic and later obtains the key can decrypt that room's history (bounded by the 24h TTL
  only for what the *server* kept, not for what an observer recorded).
- **Impersonation.** There are no accounts, so there is nothing to authenticate against. In
  names are user-chosen and first-come-first-served, but they are not identities: anyone
  can take a currently-free name (including one used earlier), so nobody should trust
  “who someone is” from a name alone. Content, not identity, is the
  only signal — and anyone with the invite link is a full participant. The one exception is
  the MODERATOR badge: the server stamps it only after a verified password login, and the handle
  `moderator` itself is reserved so nobody can fake the look of it.
- **Session-token theft.** Your presence, nickname, mute and ban status hang off a bearer
  cookie (`umbra_sid`). Someone who can read that cookie (malware, a shared device, a copied
  browser profile) can act as you until it expires; there is no second factor. Clearing it
  gives you a fresh anonymous identity, which also means moderation bans are best-effort
  against anyone willing to reset their identity.
- **The admin password is the crown jewel.** It is the only credential that can act on
  moderators and admins, revoke sessions, and moderate every room. Use at least 16
  characters (a long passphrase), never reuse it anywhere, and never type it in chat — the
  login goes in the MOD dialog/`/mod` form only. If it leaks, run
  `scripts/set-admin-password.sh` right away: setting a new admin password revokes every
  live admin session. The mod password is nearly as sensitive (full moderation everywhere),
  so rotate it the same way if it leaks.
- **The moderator password is almost full control.** Anyone who learns it — shoulder-surfed,
  logged, reused from a breached site — can log in as moderator in every room: deleting
  history, locking people out, closing rooms. There is no per-person accountability to
  fall back on. Use a long, unique password (12+ characters is the enforced minimum; a
  passphrase is better), never reuse it anywhere else, and rotate it with
  `scripts/set-mod-password.sh` if it may have leaked — rotation revokes every live
  moderator session. Failed guesses are throttled instance-wide (5 per 10 minutes, then
  exponential lockout up to 1 hour, ~1 s constant delay), but that slows guessing; it does
  not save a weak password against patient offline-verification-free guessing over Tor.
- **Moderator sessions are bearer sessions.** A successful login flags the session cookie
  for 12 hours. Anyone who can read that cookie (malware, a shared device) is moderator
  until “Leave mod”, expiry, restart, or a password change. Treat a logged-in browser like
  the password itself.
- **The moderator sees the same ciphertext as everyone else.** Moderation changes nothing
  about confidentiality: a moderator without the room key (`#k=…`) cannot read encrypted
  messages — delete-by-id and clearing work precisely because they need no decryption. A
  moderator is trusted for *availability and room hygiene*, not for secrecy. The password
  is instance-wide, so one leak moderates every room: losing it loses moderation
  everywhere until you rotate it (which also kicks out every current moderator session).
- **The lobby is public plaintext.** Everyone who can reach the onion address can read it,
  and the server sees every message in the clear — the header says so, but treat anything
  posted there as published. Lobby nicknames are unauthenticated cosmetics: anyone can take
  a free nickname, and uniqueness only holds among present-or-away sessions, so a nickname
  proves nothing about who someone is (the server-stamped MODERATOR badge, backed by a
  verified password login, remains the only verified mark).
- **Dead-drop limits.** A read link is a bearer secret: whoever opens it first reads the
  note, and the receipt flipping to “read” is your only interception signal. The one-read
  guarantee binds an honest server — it deletes ciphertext on first reveal — but a malicious
  or compromised operator can copy ciphertext (or plaintext, in the opt-in no-JS mode) before
  the burn, and memory dumps defeat it entirely. Treat a drop as “one honest read”, not as
  proof of secrecy against the operator; for that, private rooms have the same limit stronger
  (ciphertext only) but no burn guarantee.
- **Room enumeration.** Room pages list live room slugs in the sidebar to any visitor
  (the landing page itself lists only the fixed Lobby/Private-rooms spaces). Slugs are
  12 random characters, so they are not trivially guessable, but "knowing the address" should
  not be treated as secrecy for a room's existence.
- **Availability attacks.** Caps and PoW defenses raise the cost of flooding; they do not
  prevent a determined attacker from exhausting sessions, rooms, or bandwidth, or from
  simply knocking the host offline. Long-polling trades a persistent socket for many held
  HTTP requests; the waiter caps bound that, but each held poll still occupies a connection.
- **Activity signals are visible to everyone.** To show active/idle/away accurately, the
  client reports (a) that you interacted — typing, tapping, scrolling, sending — throttled
  to one flag per 15 seconds, piggybacked on your normal polls, and (b) whether your tab is
  visible. The server derives your state from those timestamps, and other users see the
  resulting joined/active/idle/away labels and join/leave lines. So the room can tell when
  you start and stop interacting, and roughly when you hide the tab — though never *what*
  you type (private-room content stays ciphertext). If that bothers you, the no-JS page
  reports nothing beyond page loads and posts.
  The trade-off is deliberate: hide the tab for 15+ minutes without interacting and you
  are shown as having left (with one “left” line); coming back rejoins you, usually under
  the same nickname, announced only if the 30 s notice cap allows.
- **Polling metadata.** Long-poll request timing reveals activity to the service operator
  (and to anyone who can observe the connection): a request returning early means something
  happened in the room. This is the same class of leak as any relay, but HTTP polling makes
  request cadence more visible than a single long-lived stream.
- **Tor itself.** Protection inherits Tor's assumptions (notably against end-to-end
  correlation by a global observer) and Tor Browser's correctness. An outdated or
  malicious client undermines everything above it.
- **The onion keys and backups.** Whoever has `hs_ed25519_secret_key` — from the Docker volume
  or an `age` backup — *is* the service. Host compromise, a lost volume, or a leaked backup
  means impersonation or permanent loss of the address. Keep backups offline and encrypted.

### Assumptions

- You run a current Tor Browser in Standard (or Safer) mode for encrypted rooms.
- The host and Docker daemon are trusted and patched; the deployment is single-operator.
- Room keys are shared out-of-band over a channel you trust more than the room itself.
- This code has **not** had an independent security audit. It is small and readable on
  purpose, but treat that as a starting point for review, not a guarantee.

No analytics, no CDN, no fonts fetched from anyone else. That is the whole point.

---

MIT.
