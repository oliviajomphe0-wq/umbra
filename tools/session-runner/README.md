# Tor Session Runner

A lightweight test tool that simulates up to five simultaneous visitors against
**your own** Umbra instance, to observe how the lobby behaves under activity:
presence counts, the joined/active/idle/away/left lifecycle, message delivery,
and Tor-vs-app latency. It runs in Termux next to the server and Tor with
Node built-ins only (no browsers, no TUI libraries, one small file per concern).

## What it can and can't tell you

- **Can:** exercise the real HTTP protocol (cookie jar per session, nick,
  long-poll cursors, throttled `act=1`, `vis=0/1`, idempotent sends, leave
  beacon), cross-check that sessions agree on members/counts/messages, and
  measure latency/errors per mode (Tor vs direct).
- **Can't:** test the browser UI, CSS, FOUC splash, or the page's own
  visibility handling. Those need a real browser (see `npm run test:browser`).
  The runner *mimics* the client's visibility reporting; it does not execute it.

## Tor needs one extra torrc line (Termux)

The runner connects through your local Tor SOCKS proxy with a unique
username/password per session (`IsolateSOCKSAuth`), so sessions land on
separate circuits. The hidden service is unaffected. New installs via
`scripts/termux-setup.sh` already include it. Existing installs: append to
`~/.umbra/torrc` and restart Tor:

```
SocksPort 127.0.0.1:9050
IsolateSOCKSAuth 1
```

(The Docker `tor/torrc` keeps `SocksPort 0` — the runner targets the Termux
Tor on the same phone, or use `--direct`/`--both` against a reachable app.)

Targets are allowlisted: Tor mode only accepts the onion address from
`~/.umbra/tor/hostname` (or `UMBRA_ONION_ADDRESS`/`UMBRA_ONION_ADDRESS` env);
direct mode only accepts loopback (`--target http://127.0.0.1:3000` default).
Anything else is refused. Sessions are hard-capped at 5, and the runner never
calls `/mod/login`, `/drop`, or room-creation endpoints.

## Run it (Termux, from the repo root)

```bash
# Tor mode (your onion service, 5 personas, 10 minutes)
node tools/session-runner/run.mjs --sessions 5 --scenario mixed --duration 10m

# Direct mode (bypasses Tor — separates app problems from Tor problems)
node tools/session-runner/run.mjs --sessions 3 --scenario mixed --duration 60s --direct

# Both at once (--sessions is the total, split across modes)
node tools/session-runner/run.mjs --sessions 4 --scenario reconnect-chaos --duration 10m --both

# Ctrl+C any time: leave beacons are sent first, then the log is written.
```

Scenarios: `mixed` (chatty/lurker/idler/tab-hider/flaky/leaver), `join-storm`,
`slow-bleed` (leaves one by one), `reconnect-chaos` (everyone flaky).
Personas: **chatty** posts every 20–60 s with activity; **lurker** polls and
occasionally interacts; **idler** joins then goes quiet (idle → away rules
apply); **tab-hider** reports `vis=0`, stops polling after 5 hidden minutes,
then returns/resyncs; **flaky** injects delays and 30–90 s drops, resuming
with the same session; **leaver** beacons out and may rejoin. Use
`--persona lurker` to force one persona, `--time-scale 0.1` to compress
persona timers for quick smoke runs (network/protocol timing is unchanged).

Safety: per-session request budget (`--max-requests-per-min`, default 60)
with jittered backoff on 429/503; a session that fails 10 times in a row
stops; the run ends when the duration elapses or every session stops.

## Reading the report

Every 2 s the terminal redraws one line per session (persona, mode, observed
state, last poll latency, errors, messages seen). Every 10 s the runner
cross-checks snapshots. At the end it prints a `SUMMARY` line and writes
`./runner-logs/<timestamp>.json` (gitignored; never contains cookies, tokens
or passwords):

- `latenciesByMode` — p50 / p95 / max per mode; compare `tor` vs `direct` to
  separate Tor latency from app latency.
- `presenceDisagreements` — moments sessions disagreed on members or
  here/away counts, with timestamps and both views.
- `lifecycleMismatches` — where a session's observed state differed from the
  state the server thresholds predict, and the longest transition delay.
- `messageDelivery` — delivered vs expected message instances, rate, and the
  longest delay between first sight and last sight of any message.

## Tests

```bash
npm test   # includes unit tests (mock server, fake SOCKS proxy, checker)
           # and a 60s, 3-session --direct integration run
```
