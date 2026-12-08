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
3. You should see the dark Umbra page. Create a room, copy the invite link (it ends in
   `#k=…`), and send that link to whoever you want to chat with. Nothing works in a normal
   browser — it must be Tor Browser.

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

- **Lobby (the default)** — opening the onion address lands in the permanent public lobby
  (`/r/lobby`): no invite, no key, plaintext messages labeled **PUBLIC · not end-to-end
  encrypted** in the header. You pick a nickname (2–20 chars, letters/numbers/dash/underscore,
  unique in the room, `moderator`-like names reserved) with a Random button; it's kept in
  `sessionStorage` only. Lobby messages still expire after 24 hours.
- **Create private room** — every private room gets a random 12-character slug and is
  encrypted end-to-end: with JS enabled the browser generates a 32-byte room key in the URL
  fragment (`#k=…`), and the server **rejects plaintext in private rooms outright** (relay
  and form post alike) — there is no downgrade path. The lobby is the only plaintext space.
- **Invite** — the room header's *Copy invite* button copies the full link, key included.
  Anyone with the link can read and write. Anyone without the key sees ciphertext.
- **Identity** — no accounts. A random session token (HttpOnly `SameSite=Strict` cookie scoped
  to the room path, `sessionStorage` sid as fallback) owns your nickname, color, moderator
  state, mute and ban. Nothing is tied to a connection, so dropped requests change nothing.
- **Presence** — last-seen timestamps, refreshed by any poll or send: **active** (< 90 s),
  **idle** (< 6 h, shown dimmed), then **gone** (removed after 6 h, configurable). The header
  "N present" counts active + idle. There are no join/leave broadcasts.
- **Transport** — plain HTTP long-polling (`GET /r/<slug>/poll` holds up to 25 s and returns
  the moment something changes). No WebSocket is used or required, so it behaves like a
  stateless HTTP chat over Tor.
- **Ephemerality** — messages expire 24 hours after they arrive; a sweeper runs every minute.
  The service keeps at most 500 messages per room and 200 rooms. Rooms with no sessions and
  no activity for 24 hours are evicted entirely.

Rooms joined from the sidebar are just the slug — no key — so they open locked. Paste the
invite link (or the `#k=…` value) into the unlock box to read and write.

### Moderation (no accounts, no passwords)

Whoever creates a room becomes its moderator. The server generates a 32-byte moderator token
and shows it **exactly once**, in a private moderator link ending in `#mod=…`:

- With JavaScript on, creating a room lands you in it with both fragments
  (`#k=…&mod=…`) — bookmark that exact page. The room's *Copy invite* link deliberately
  leaves `#mod=` out, so sharing invites never shares moderation.
- With JavaScript off, creation shows a one-time page with the moderator link instead.

The fragment is never sent to the server in a URL; the browser presents the token in a
`POST /r/<slug>/mod` body and the server verifies it against the stored **sha256 hash** — the
plaintext token is never stored. If you lose the moderator link there is no recovery: the
room simply has no moderator until it expires. Anyone holding the link *is* the moderator,
so treat it like a password.

Moderators get a server-stamped **MODERATOR** badge (accent pill + shield) next to their
handle, in the member list and the header, plus a toolbar with:

- delete any message by id (users see “message removed by moderator”) — works on ciphertext,
- kick / mute / ban a member (bans are by session token, never IP),
- lock the room, clear all messages, close the room, set a pinned notice.

Every action is authorized by the token alone and applied to the target's session token;
client-supplied “role” fields are ignored, and the handle `moderator` (and look-alikes) can
never be chosen or assigned. Clients learn the result from their next poll. In the no-JS
fallback, paste the token into the optional moderator-token field to post with the badge;
the full toolbar needs the JS client.

Reloads never create rooms and never change your identity: JS mode uses long-polling
exclusively (the auto-refresh meta tag exists only inside `<noscript>`), and the session
token survives reloads via the cookie. The client keeps the moderator token, room key and
last handle in tab-scoped `sessionStorage`.

**Instance admin (optional, off by default).** Set `UMBRA_ADMIN_TOKEN_HASH` to the sha256 hex
of an operator-chosen token and that token moderates *every* room on the instance:

```bash
TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
echo "$TOKEN"   # save this safely — it is shown once
printf %s "$TOKEN" | sha256sum   # put this hex value in UMBRA_ADMIN_TOKEN_HASH
```

Append `&mod=$TOKEN` to any room link (including `/r/lobby#mod=$TOKEN`) to act as admin
there, with the MODERATOR badge. Unset = no instance admin — per-room moderator tokens
still work as before. This option exists and is tested (admin in lobby + private rooms).

On **Termux (phone)**, the start script reads the hash from a file, so no env juggling is
needed — once, in Termux:

```bash
TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
echo "$TOKEN"   # save this admin token safely — shown once
printf %s "$TOKEN" | sha256sum | cut -d' ' -f1 > ~/.umbra/admin-token-hash
bash scripts/termux-start.sh   # picks the file up automatically
```

With Docker, pass `-e UMBRA_ADMIN_TOKEN_HASH=…` (or set it in the compose environment) the
same way. Removing the file/env and restarting turns the instance admin off.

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
copy in `sessionStorage` (room key, moderator token, assigned handle — tab-scoped only,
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
(`?h=…&c=…`). Unsent drafts are cleared by each refresh. Moderators in no-JS mode paste the
token into the optional field when posting once; the server then sets a room-scoped,
HttpOnly session cookie (`Path=/r/<slug>`, 24h, `SameSite=Strict`) carrying a random session
id it recognizes from memory — the moderator token itself is never put in a URL or in the
cookie, and the cookie dies with the room. That cookie is the one deliberate exception to
“no cookies”: it is what keeps moderator rights across no-JS refreshes without ever exposing
the token.

---

## Privacy hardening

| Control | Implementation |
| --- | --- |
| No access logs | Fastify runs with `logger: false`, request logging disabled; socket errors are swallowed |
| No IP handling | The app never reads or stores client IPs; behind Tor they are proxy addresses anyway |
| Health endpoint isolation | `/health` runs on loopback port 3001 inside the `app` container only; Tor forwards just `80 -> app:3000`, so health is unreachable via the onion service (and `/health` on the public port returns 404) |
| No cookies / storage (two scoped exceptions) | Session identity is a random HttpOnly `SameSite=Strict` cookie scoped to the room path (`umbra_sid`; a `sessionStorage` sid is the fallback when cookies are blocked). The no-JS moderator session is the second (`umbra_mod`, random id, never the token). No content is ever stored client-side beyond the URL fragment and tab-scoped `sessionStorage` |
| No analytics / CDNs / external requests | Inter and JetBrains Mono are self-hosted woff2; all CSS/JS is local |
| Strict headers | CSP `default-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, `Permissions-Policy`, COOP, `X-Frame-Options: DENY` |
| XSS | Rendered text uses `textContent` only, never `innerHTML`; server templates escape every interpolation |
| Rate limiting | Token bucket per session: 3 msg/s sustained, burst 6; max 2,000 chars per message; sends are idempotent per client id |
| Capacity limits | 500 messages per room, 200 rooms (further creation gets 503), rooms idle >24h evicted, 60 new rooms per minute, long-poll waiters capped |
| Moderation without accounts | Per-room moderator token (32 random bytes) shown once as a `#mod=` fragment link; server stores only its sha256 hash, verifies it on `POST /mod`, and stamps the MODERATOR badge itself. Client-supplied roles are ignored; the handle `moderator` is reserved. Optional instance admin via `UMBRA_ADMIN_TOKEN_HASH` (unset = off) |
| Presence without connections | Last-seen per session token: active < 90 s, idle < 6 h (dimmed), gone after 6 h (configurable). Count = active + idle; no join/leave broadcasts to flap |
| Stateless transport | HTTP long-polling only (`UMBRA_POLL_MS`, 25 s hold): a dropped or failed request changes nothing; clients retry with jittered backoff; message ids are monotonic per room so nothing is lost or duplicated |

---

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/` | redirect to the public lobby (`/r/lobby`) |
| `GET` | `/welcome` | landing page + room directory |
| `GET` | `/r/:slug` | room page (JS client; server-rendered no-JS fallback) |
| `GET` | `/r/:slug/poll` | **long-poll** transport: `since=<message id>&v=<state version>&sid=<session>`; holds up to 25 s, returns on change |
| `POST` | `/r/:slug/send` | send a message (`{ cid, m }` JSON, or form fields for no-JS); idempotent per `cid` |
| `POST` | `/r/:slug/nick` | change the lobby nickname of *this* session |
| `POST` | `/r/:slug/mod` | moderator actions (`{ token, action, ... }`); results arrive via poll |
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
                    # messages), fake-clock 2h disappearance, idle stability
npm run test:backup # age backup/restore round-trip with a stubbed docker
                    # (needs: age, util-linux `script`)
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
five clients with random failures never losing or duplicating messages, a fake-clock 2-hour
disappearance returning with the same nickname, and an idle run with no presence flapping
(5 minutes by default; set `UMBRA_IDLE_MS` to shorten it). Timings are tunable via
`UMBRA_POLL_MS`, `UMBRA_ACTIVE_MS`, `UMBRA_GONE_MS`, `UMBRA_TTL_MS`, `UMBRA_ROOM_IDLE_MS`,
`UMBRA_MAX_ROOMS`, `UMBRA_NOJS_REFRESH_S` and `UMBRA_TEST_CLOCK`.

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
  encrypted mode the server assigns a handle per session, but handles prove nothing; in
  the plaintext fallback anyone can submit any handle at all. Content, not identity, is the
  only signal — and anyone with the invite link is a full participant. The one exception is
  the MODERATOR badge: the server stamps it only after verifying a token hash, and the handle
  `moderator` itself is reserved so nobody can fake the look of it.
- **Session-token theft.** Your presence, nickname, mute and ban status hang off a bearer
  cookie (`umbra_sid`). Someone who can read that cookie (malware, a shared device, a copied
  browser profile) can act as you until it expires; there is no second factor. Clearing it
  gives you a fresh anonymous identity, which also means moderation bans are best-effort
  against anyone willing to reset their identity.
- **Moderator token loss (and theft).** Moderation rights are a bearer secret with no reset:
  lose the `#mod=…` link and that room has no moderator until it expires (there is no
  “forgot password” flow to abuse). Conversely, anyone who obtains the link — browser
  history, a screenshot, a forwarded URL — holds full moderator power for the room's lifetime:
  deleting history, locking people out, closing the room. Treat moderator links with the same
  care as room keys, and never include them in invites meant for members. In JS mode the
  token also sits in tab-scoped `sessionStorage` (readable by any script running in the
  page — another reason a compromised page is fatal), and in no-JS mode a room-scoped
  HttpOnly session cookie keeps you moderator across refreshes; that cookie's random id is
  itself a bearer secret for the room's moderator rights until it expires with the room.
- **The moderator sees the same ciphertext as everyone else.** Moderation changes nothing
  about confidentiality: a moderator without the room key (`#k=…`) cannot read encrypted
  messages — delete-by-id and clearing work precisely because they need no decryption. A
  moderator is trusted for *availability and room hygiene*, not for secrecy; if the creator’s
  bookmarked link contains both fragments, that one link is both keys, and losing it loses
  both. (The optional instance-admin token is broader still: one leak moderates every room.)
- **The lobby is public plaintext.** Everyone who can reach the onion address can read it,
  and the server sees every message in the clear — the header says so, but treat anything
  posted there as published. Lobby nicknames are unauthenticated cosmetics: anyone can take
  a free nickname, and uniqueness only holds among currently-present users, so a nickname
  proves nothing about who someone is (the server-stamped MODERATOR badge, backed by a token
  hash, remains the only verified mark).
- **Room enumeration.** The landing page lists live room slugs to any visitor. Slugs are
  12 random characters, so they are not trivially guessable, but "knowing the address" should
  not be treated as secrecy for a room's existence.
- **Availability attacks.** Caps and PoW defenses raise the cost of flooding; they do not
  prevent a determined attacker from exhausting sessions, rooms, or bandwidth, or from
  simply knocking the host offline. Long-polling trades a persistent socket for many held
  HTTP requests; the waiter caps bound that, but each held poll still occupies a connection.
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

No cookies, no analytics, no CDN, no fonts fetched from anyone else. That is the whole point.

---

MIT.
