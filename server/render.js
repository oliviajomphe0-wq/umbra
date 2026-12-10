const ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

import { SPACES } from './spaces.js';

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

function validOnionAddress(address) {
  return typeof address === 'string' && /^[a-z2-7]{56}\.onion$/.test(address.trim());
}

function shortOnion(address) {
  if (!address) return 'establishing\u2026';
  const name = address.replace(/\.onion$/, '');
  if (name.length <= 18) return address;
  return `${name.slice(0, 6)}\u2026${name.slice(-10)}.onion`;
}

function fmtUtc(ts) {
  const d = new Date(ts);
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

// Server-stamped moderator badge. Only ever emitted when the server itself
// verified the connection/post (message.mod === true) — never from client
// input.
export function adminBadgeHtml() {
  return `<span class="badge badge-admin"><svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true"><path d="M2 11h12l1-6-3.5 2.5L8 3 4.5 7.5 1 5z"/></svg>ADMIN</span>`;
}

export function modBadgeHtml() {
  return `<span class="badge-mod" title="Verified moderator"><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 2.5 20 5.8v6.1c0 4.8-3.2 8.1-8 9.6-4.8-1.5-8-4.8-8-9.6V5.8L12 2.5z"/></svg>MODERATOR</span>`;
}

function memberChipHtml(member) {
  const badge = member.role === 'admin' ? ` ${adminBadgeHtml()}` : member.mod ? ` ${modBadgeHtml()}` : '';
  const st = member.state;
  const tag =
    st === 'joined'
      ? ' <span class="state-tag is-new-tag" title="just joined">new</span>'
      : st === 'idle'
        ? ' <span class="state-tag" title="here but quiet \u2014 no interaction for 2+ minutes">idle</span>'
        : st === 'away'
          ? ' <span class="state-tag away-tag" title="away \u2014 tab hidden or quiet for a minute or more">away</span>'
          : '';
  const cls = `member-chip${member.mod ? ' is-mod' : ''}${st === 'away' ? ' is-away' : ''}${st === 'idle' ? ' is-idle' : ''}${st === 'joined' ? ' is-joined' : ''}`;
  const title =
    st === 'away'
      ? ' title="away \u2014 tab hidden or quiet for a minute or more"'
      : st === 'idle'
        ? ' title="idle \u2014 here but no interaction for 2+ minutes"'
        : st === 'joined'
          ? ' title="just joined"'
          : '';
  return `<span class="${cls}"${title}><span class="avatar dot-${Number(member.color) || 0}" aria-hidden="true"></span><span class="member-handle">${esc(member.handle)}</span>${tag}${badge}</span>`;
}

// Critical CSS lives in <head> before the stylesheet: the page must never
// flash unstyled markup (or a white background) while /styles.css is still
// travelling over Tor. The external sheet stays render-blocking after it.
const CRITICAL_CSS = `
:root{--ground:#0b0b0f;--sidebar:#0e0e13;--surface:#12121a;--border:#1d1d26;--text:#e7e5f0;--muted:#8e8ca0;--accent:#a78bfa;--sans:system-ui,-apple-system,'Segoe UI',sans-serif;--mono:ui-monospace,'SFMono-Regular',Menlo,monospace}
html{background:#0b0b0f;color-scheme:dark}
body{margin:0;background:#0b0b0f;color:#e7e5f0;font-family:var(--sans)}
[hidden]{display:none!important}
dialog:not([open]){display:none}
.splash{position:fixed;inset:0;z-index:999;background:#0b0b0f;color:#8e8ca0;display:flex;align-items:center;justify-content:center;gap:10px;font-family:var(--mono);font-size:12px;letter-spacing:.08em}
.splash-dot{width:7px;height:7px;border-radius:50%;background:#a78bfa}
`;

export function shieldSvg() {
  return '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 2.5 20 5.8v6.1c0 4.8-3.2 8.1-8 9.6-4.8-1.5-8-4.8-8-9.6V5.8L12 2.5z"/></svg>';
}

export function markSvg() {
  return `<svg class="mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
  <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" stroke-opacity="0.22" stroke-width="1.2"/>
  <circle cx="12" cy="12" r="6.2" fill="none" stroke="currentColor" stroke-opacity="0.5" stroke-width="1.2"/>
  <circle cx="12" cy="12" r="2.4" fill="currentColor"/>
</svg>`;
}

function sidebarRoom(room, active) {
  const cls = room.slug === active ? 'room-link is-active' : 'room-link';
  return `<a class="${cls}" href="/r/${esc(room.slug)}" title="#${esc(room.slug)}">
  <span class="room-hash">#</span><span class="room-slug">${esc(room.slug)}</span>
  <span class="room-count">${room.count}</span>
</a>`;
}

function sidebar({ onion, rooms, active }) {
  const roomList = rooms.length
    ? rooms.map((r) => sidebarRoom(r, active)).join('\n')
    : '<p class="rooms-empty">no rooms yet.</p>';

  return `<aside class="sidebar" id="sidebar">
  <a class="brand" href="/" aria-label="umbra home">
    ${markSvg()}
    <span class="brand-name">umbra</span>
  </a>

  <div class="side-label">Rooms</div>
  <nav class="rooms" aria-label="Rooms">
    ${roomList}
  </nav>

  <form class="new-room" method="post" action="/rooms" data-new-room>
    <button class="new-room-btn" type="submit">
      <span class="plus">+</span> new private room
    </button>
  </form>

  <div class="side-foot">
    <div class="circuit">
      <div class="circuit-label">Circuit</div>
      <button class="onion" id="onion" type="button" data-onion="${esc(onion || '')}" title="copy onion address">
        <span class="onion-text" id="onion-text">${esc(shortOnion(onion))}</span>
        <span class="onion-copy" aria-hidden="true">copy</span>
      </button>
      <div class="circuit-hint">tor v3 \u00b7 click to copy</div>
    </div>
    <div class="side-meta">
      <span class="status-dot" aria-hidden="true"></span>
      no logs \u00b7 memory only
    </div>
  </div>
</aside>`;
}

export function layout({
  title,
  onion,
  rooms,
  active = null,
  body,
  bodyClass = '',
  dataRoom = '',
  dataKind = '',
  dataModConfigured = '',
  head = '',
  bare = false,
}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<meta name="referrer" content="no-referrer">
<title>${esc(title)}</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>${CRITICAL_CSS}</style>
<link rel="stylesheet" href="/styles.css">
<noscript><style>#splash{display:none!important}</style></noscript>
${head}
</head>
<body class="${esc(bodyClass)}" data-room="${esc(dataRoom)}" data-kind="${esc(dataKind)}" data-mod-configured="${esc(dataModConfigured)}">
${bare ? '' : `<div class="splash" id="splash" role="status"><span class="splash-dot" aria-hidden="true"></span><span>connecting\u2026</span></div>
<button class="menu-btn" id="menu-btn" type="button" aria-label="Toggle sidebar" aria-controls="sidebar" aria-expanded="false">
  <span></span><span></span>
</button>
<div class="scrim" id="scrim" aria-hidden="true"></div>
${sidebar({ onion, rooms, active })}`}
${body}
${bare ? '' : '<script src="/app.js" defer></script>'}
</body>
</html>`;
}

function heroRingsSvg() {
  return `<svg class="hero-rings" viewBox="0 0 520 520" aria-hidden="true" focusable="false">
  <circle cx="260" cy="260" r="244" fill="none" stroke="#a78bfa" stroke-opacity="0.10" stroke-width="1"/>
  <circle cx="260" cy="260" r="196" fill="none" stroke="#a78bfa" stroke-opacity="0.16" stroke-width="1"/>
  <circle cx="260" cy="260" r="148" fill="none" stroke="#a78bfa" stroke-opacity="0.22" stroke-width="1"/>
  <circle cx="260" cy="260" r="100" fill="none" stroke="#a78bfa" stroke-opacity="0.30" stroke-width="1"/>
  <circle cx="260" cy="260" r="52" fill="none" stroke="#a78bfa" stroke-opacity="0.40" stroke-width="1"/>
  <circle cx="260" cy="260" r="5" fill="#a78bfa" fill-opacity="0.55"/>
</svg>`;
}

export function spaceCardHtml(space) {
  const live = space.status === 'live';
  const statusLabel = live ? 'Live' : 'Soon';
  const inner = `<span class="space-status ${live ? 'is-live' : 'is-soon'}"><span class="space-status-dot" aria-hidden="true"></span>${statusLabel}</span>
      <h3>${esc(space.title)}</h3>
      <p>${esc(space.description)}</p>`;

  if (!live) {
    return `<article class="space-card is-soon" aria-label="${esc(space.title)} coming soon">${inner}</article>`;
  }

  if (space.method === 'post') {
    return `<form class="space-card" method="post" action="${esc(space.href)}">${inner}<span class="space-cta"><button class="btn btn-ghost btn-sm space-submit" type="submit">Create a room</button></span></form>`;
  }

  return `<a class="space-card" href="${esc(space.href)}">${inner}<span class="space-cta">Open space <span aria-hidden="true">&rarr;</span></span></a>`;
}

export function landingPage({ onion, spaces = SPACES } = {}) {
  const onionAddress = validOnionAddress(onion) ? onion.trim() : null;
  const orderedSpaces = [...spaces]
    .filter((space) => space && space.id && space.title)
    .sort((a, b) => (a.order ?? 999) - (b.order ?? 999) || String(a.title).localeCompare(String(b.title)));
  const cards = orderedSpaces.map(spaceCardHtml).join('\n');

  const body = `<div class="front">
  <header class="site-header">
    <nav class="site-nav" aria-label="Primary">
      <a class="site-logo" href="/" aria-label="Umbra home">${markSvg()}<span>umbra</span></a>
      <a class="btn btn-ghost site-enter" href="/r/lobby">Enter lobby</a>
    </nav>
  </header>

  <main class="site-main">
    <section class="hero" aria-labelledby="front-title">
      ${heroRingsSvg()}
      <div class="hero-copy">
        <p class="status-pill"><span class="status-dot-live" aria-hidden="true"></span>onion service online</p>
        <h1 class="front-title" id="front-title">Your private space on Tor.</h1>
        <p class="front-lede">No accounts and no profiles \u2014 just a shared lobby for quick conversation, and private rooms encrypted in your browser with a key carried in the invite link.</p>
        <div class="front-actions">
          <a class="btn btn-primary btn-hero" href="/r/lobby">Enter the lobby</a>
          <form method="post" action="/rooms" data-new-room><button class="btn btn-ghost btn-hero" type="submit">Create private room</button></form>
        </div>
        <p class="front-note">The lobby is public plaintext. Private rooms never send plaintext to the server.</p>
      </div>
    </section>

    <section class="front-section" aria-labelledby="spaces-title">
      <p class="eyebrow"><span class="eyebrow-dot" aria-hidden="true"></span>Spaces</p>
      <h2 id="spaces-title">Choose a space</h2>
      <p class="section-lede">Start public, or make a room only people with the invite can read.</p>
      <div class="spaces-grid">
${cards}
      </div>
    </section>

    <section class="front-section" aria-labelledby="principles-title">
      <h2 id="principles-title">Quiet by design</h2>
      <ul class="principles">
        <li>
          <h3>No accounts</h3>
          <p>No profiles, passwords, or email. A random session token exists only for this visit.</p>
        </li>
        <li>
          <h3>No logs</h3>
          <p>No access logs and no stored chat history. Chat state is kept in memory only.</p>
        </li>
        <li>
          <h3>Messages vanish</h3>
          <p>Messages expire within 24 hours. Restarting Umbra erases rooms and messages.</p>
        </li>
      </ul>
    </section>
  </main>

  <footer class="site-footer"><div class="site-footer-inner">
    ${onionAddress ? `<p class="site-onion-wrap"><span class="footer-label">Onion address</span><code class="site-onion mono">http://${esc(onionAddress)}</code></p>` : ''}
    <p class="site-footer-note">Best experienced in Tor Browser</p>
  </div></footer>
</div>`;

  return layout({
    title: 'umbra \u2014 your private space on Tor',
    onion,
    rooms: [],
    body,
    bodyClass: 'page-front',
    bare: true,
  });
}

function messageHtml(m, isLobby = false) {
  if (m.kind === 'system') {
    return `<article class="msg is-system" data-id="${esc(m.id)}"><p class="sys-line">${esc(m.text)}</p></article>`;
  }
  if (m.kind === 'removed') {
    return `<article class="msg is-removed" data-id="${esc(m.id)}">
  <span class="avatar dot-${Number(m.color) || 0}" aria-hidden="true"></span>
  <div class="msg-main">
    <div class="msg-meta">
      <span class="handle">${esc(m.handle)}</span>
      <time class="msg-time" data-ts="${Number(m.ts)}" datetime="${new Date(Number(m.ts)).toISOString()}">${fmtUtc(m.ts)} UTC</time>
    </div>
    <p class="msg-text removed-text">message removed by moderator</p>
  </div>
</article>`;
  }

  const locked = m.kind === 'enc';
  const text = locked
    ? '<p class="msg-text locked-text">encrypted message \u2014 open the invite link with its key</p>'
    : `<p class="msg-text">${esc(m.text)}</p>`;
  // Plaintext (no-JS fallback) messages are visible to the server; say so on
  // every single one, not just in a banner you can scroll past. In the lobby
  // the whole room is public plaintext, labeled once in the header instead.
  const plainTag = locked || isLobby ? '' : ' <span class="plain-tag" title="This message was not encrypted">UNENCRYPTED</span>';
  // Badge is added here, server-side, only from the server-stamped flag.
  const modBadge = m.role === 'admin' ? ` ${adminBadgeHtml()}` : m.mod === true ? ` ${modBadgeHtml()}` : '';
  return `<article class="msg" data-id="${esc(m.id)}">
  <span class="avatar dot-${Number(m.color) || 0}" aria-hidden="true"></span>
  <div class="msg-main">
    <div class="msg-meta">
      <span class="handle">${esc(m.handle)}</span>${modBadge}${plainTag}
      <time class="msg-time" data-ts="${Number(m.ts)}" datetime="${new Date(Number(m.ts)).toISOString()}">${fmtUtc(m.ts)} UTC</time>
    </div>
    ${text}
  </div>
</article>`;
}

export function roomPage({ onion, rooms, room, handle, color, present, away = 0, members = [], notice = '', locked = false, kind = 'private', refreshSeconds = 20, isMod = false, role = null, modConfigured = false, nameError = false }) {
  const isLobby = kind === 'lobby';
  const recent = room.messages.slice(-80);
  // Persistent UNENCRYPTED marker in the header.
  // - Server-rendered visible by default: with JS off it stays, which is the
  //   point (the fallback form posts plaintext).
  // - Hidden immediately when the room already holds ciphertext, and the
  //   client hides it as soon as it derives a key / sees encrypted history.
  const hasEncrypted = room.messages.some((m) => m.kind === 'enc');
  // Lobby: one clear PUBLIC label in the header (no per-message tags).
  // Private: the UNENCRYPTED warning pill for plaintext/no-JS contexts.
  const plainPill = isLobby
    ? '<span class="pill pill-warn" id="public-pill" title="Everyone on this onion service can read these messages">PUBLIC \u00b7 <span class="pill-long">not end-to-end encrypted</span><span class="pill-short">unencrypted</span></span>'
    : `<span class="pill pill-warn" id="unencrypted-pill" title="Messages here are visible to the server"${hasEncrypted ? ' hidden' : ''}>UNENCRYPTED</span>`;
  const lockedPill = locked
    ? '<span class="pill pill-locked" id="locked-pill" title="Only the moderator can post">LOCKED</span>'
    : '';
  const membersHtml = members.length
    ? members.map(memberChipHtml).join('')
    : '<span class="members-empty">no one present yet</span>';
  const noticeHtml = notice
    ? `<div class="notice" id="notice">${esc(notice)}</div>`
    : '<div class="notice" id="notice" hidden></div>';
  const messageList = recent.length
    ? recent.map((m) => messageHtml(m, isLobby)).join('\n')
    : '<div class="empty-room" id="empty-room"><span class="empty-mark"></span><p>this room is quiet.<br><span>say the first thing.</span></p></div>';

  const body = `<main class="room">
  <header class="room-head">
    <div class="room-id">
      <a class="room-brand" href="/" aria-label="Umbra home">${markSvg()}<span class="room-brand-name">umbra</span></a>
      <span class="room-hash">#</span>
      <h1 class="room-title">${esc(room.slug)}</h1>
      <span class="pill live"><span class="pill-dot"></span><span id="presence">${present}</span>&nbsp;here</span>
      <span class="pill away-count" id="presence-away"${away > 0 ? '' : ' hidden'}>+${away} away</span>
      ${plainPill}
      ${lockedPill}
      <span id="mod-badge-slot"${isMod ? '' : ' hidden'}>${role === 'admin' ? adminBadgeHtml() : modBadgeHtml()}</span>
      <span class="pill mono">24h ttl</span>
    </div>
    <div class="room-actions">
      <span class="conn" id="conn"><span class="conn-dot"></span><span id="conn-text">connecting</span></span>
      ${isLobby ? '' : '<button class="btn btn-ghost btn-sm" id="copy-invite" type="button"><span class="copy-long">Copy invite</span><span class="copy-short">Invite</span></button>'}
    </div>
  </header>

  <dialog class="mod-dialog" id="mod-dialog" aria-labelledby="mod-dialog-title">
    <form id="mod-login-form" method="post" action="/r/${esc(room.slug)}/mod/login">
      <h2 class="mod-dialog-title" id="mod-dialog-title">Moderator login</h2>
      <p class="mod-error" id="mod-error" hidden></p>
      <label class="mod-field">Password
        <input class="input mono" id="mod-password" name="password" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required>
      </label>
      <div class="mod-dialog-actions">
        <button class="btn btn-ghost btn-sm" id="mod-cancel" type="button">Cancel</button>
        <button class="btn btn-primary btn-sm" id="mod-unlock" type="submit">Unlock</button>
      </div>
    </form>
  </dialog>

  <div class="banner" id="banner" hidden></div>

  ${noticeHtml}

  <div class="members" id="members-bar">
    <span class="members-label">Present</span>
    <span class="members-list" id="members">${membersHtml}</span>
    <span class="members-legend" title="new = just joined. Bright = active (interacted in the last 2 minutes). Slightly dimmed = idle (here, but quiet). More dimmed = away (tab hidden or quiet for a minute+).">new \u00b7 bright = active \u00b7 dimmed = idle/away</span>
  </div>


  <div class="mod-tools" id="mod-tools"${isMod ? '' : ' hidden'}>
    <span class="mod-tools-title">Moderator</span>
    <button class="btn btn-ghost btn-sm" id="mod-lock" type="button">Lock room</button>
    <button class="btn btn-ghost btn-sm" id="mod-clear" type="button">Clear messages</button>
    <button class="btn btn-ghost btn-sm btn-danger" id="mod-close" type="button">Close room</button>
    <form class="mod-notice-form" id="mod-notice-form">
      <input class="input mod-notice-input" id="mod-notice-input" type="text" maxlength="500" autocomplete="off" spellcheck="false" placeholder="pinned notice (blank clears)">
      <button class="btn btn-ghost btn-sm" type="submit">Set notice</button>
    </form>
    <span class="mod-tools-hint">per-message delete + member actions appear inline for you only</span>
  </div>

  <noscript>
    ${isLobby
      ? `<div class="noscript-warn">JavaScript is off. This is the public lobby: posts are plaintext (the header says so). this page reloads every ${Number(refreshSeconds) || 20} seconds (clearing an unsent draft). Moderators: use the MOD link above to log in; your session stays moderator until you leave mod or 12 hours pass.</div>`
      : '<div class="noscript-warn">JavaScript is off. Private rooms only accept encrypted messages, which need JavaScript \u2014 this form cannot post here. The public lobby (/r/lobby) is plaintext and works without JavaScript. Encrypted history stays locked here. Moderators can still review controls on the MOD page linked above.</div>'}
  </noscript>

  <div class="messages" id="messages" aria-live="polite">
    <div class="messages-inner" id="messages-inner">
      ${messageList}
    </div>
  </div>

  <form class="nick-change" id="nick-change-form" method="post" action="/r/${esc(room.slug)}/nick">
    <input class="input nick-input mono" id="nick-input" name="nick" type="text" maxlength="20" autocomplete="off" spellcheck="false" placeholder="New name" aria-label="New name">
    <button class="btn btn-ghost btn-sm" type="submit">Change name</button>
  </form>
  <p class="nick-error" id="nick-change-error"${nameError ? '' : ' hidden'}>That name is taken. Pick another.</p>

  <div class="composer-wrap">
    ${isLobby ? '' : `<div class="unlock" id="unlock" hidden>
      <div class="unlock-copy">
        <strong>This room is encrypted.</strong>
        <span>Paste the full invite link or the key that came after <code>#k=</code>.</span>
      </div>
      <div class="unlock-row">
        <input class="input mono" id="unlock-input" type="text" autocomplete="off" spellcheck="false" placeholder="https://\u2026.onion/r/${esc(room.slug)}#k=\u2026">
        <button class="btn btn-primary btn-sm" id="unlock-btn" type="button">Unlock</button>
      </div>
    </div>`}

    <form class="composer" id="composer" method="post" action="/r/${esc(room.slug)}/send">
      <input type="hidden" name="handle" value="${esc(handle)}">
      <input type="hidden" name="color" value="${Number(color) || 0}">
      <textarea id="input" name="text" rows="1" maxlength="2000" placeholder="say something\u2026" autocomplete="off" spellcheck="false" required></textarea>
      <div class="composer-bar">
        <span class="you" id="you"><span class="avatar dot-${Number(color) || 0}" aria-hidden="true"></span><span id="you-handle">${esc(handle)}</span></span>
        <span class="composer-right">
          <span class="charcount" id="charcount">0 / 2000</span>
          ${role === 'admin'
            ? `<button class="mod-btn is-on is-admin" id="mod-btn" type="button" aria-label="Leave moderator mode">${shieldSvg()}<span class="mod-btn-label">ADMIN ON</span></button>`
            : isMod
            ? `<button class="mod-btn is-on" id="mod-btn" type="button" aria-label="Leave moderator mode">${shieldSvg()}<span class="mod-btn-label">MOD ON</span></button>`
            : modConfigured
              ? `<button class="mod-btn" id="mod-btn" type="button" aria-label="Moderator login">${shieldSvg()}<span class="mod-btn-label">MOD</span></button>`
              : `<button class="mod-btn" id="mod-btn" type="button" aria-label="Moderator login not configured" disabled>${shieldSvg()}<span class="mod-btn-label">mod not configured</span></button>`}
          <noscript><a class="mod-btn mod-btn-link" href="/mod?room=${esc(room.slug)}" aria-label="Moderator login">${shieldSvg()}<span>MOD</span></a></noscript>
          <button class="btn btn-primary btn-sm" id="send" type="submit">Send</button>
        </span>
      </div>
    </form>
    <p class="composer-note" id="composer-note">${isLobby ? 'public lobby \u00b7 not end-to-end encrypted \u00b7 messages expire in 24 hours' : 'messages expire in 24 hours \u00b7 keep the invite link if you want the key'}</p>
  </div>
</main>`;

  return layout({
    title: `#${room.slug} \u00b7 umbra`,
    onion,
    rooms,
    active: room.slug,
    body,
    bodyClass: 'page-room',
    dataRoom: room.slug,
    dataKind: kind,
    dataModConfigured: modConfigured ? '1' : '0',
    // The refresh lives inside <noscript> in <head>: browsers with JS on
    // never schedule it (removing a <meta refresh> element via JS does not
    // reliably cancel it in Firefox/Tor Browser), so JS mode is pure
    // WebSocket with no page reloads. With JS off it reloads this same
    // room, carrying the handle along (?h=&c=) — never creating a room.
    head: `<noscript><meta http-equiv="refresh" content="${Number(refreshSeconds) || 20};url=/r/${esc(room.slug)}?h=${encodeURIComponent(handle)}&amp;c=${Number(color) || 0}" id="nojs-refresh"></noscript>`,
  });
}

// No-JS moderator page (/mod?room=<slug>): password login, and — for a
// moderator session — the same controls as forms. Password handling happens
// only in the POST body; nothing secret ever lands in a URL.
export function modPage({ onion, rooms, room, configured, isMod, role = null, error = '', members = [] }) {
  const viewerRole = role || (isMod ? 'mod' : null);
  const slug = room.slug;
  const errorHtml = error ? `<p class="mod-error" id="mod-error">${esc(error)}</p>` : '';

  let section;
  if (!configured) {
    section = `<p class="mod-error">mod not configured</p>
    <p class="lede">No moderator password is set on this instance yet. The operator can set one with <code>scripts/set-mod-password.sh</code> and restart Umbra.</p>`;
  } else if (!viewerRole) {
    section = `${errorHtml}
    <form class="mod-page-form" method="post" action="/r/${esc(slug)}/mod/login">
      <label class="mod-field">Password
        <input class="input mono" id="mod-password" name="password" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" required>
      </label>
      <button class="btn btn-primary btn-sm" type="submit">Unlock</button>
    </form>
    <p class="hero-note">entering the password marks this browser session as moderator for 12 hours, in every room. your normal browsing does not need it.</p>`;
  } else {
    const memberRows = members.length
      ? members.map((member) => {
          const target = member.sid
            ? `<input type="hidden" name="sid" value="${esc(member.sid)}">`
            : `<input type="hidden" name="handle" value="${esc(member.handle)}">`;
          const muteAction = member.muted ? 'unmute' : 'mute';
          const muteLabel = member.muted ? 'Unmute' : 'Mute';
          const targetRole = member.role || (member.mod ? 'mod' : null);
          const canAct = viewerRole === 'admin' || !targetRole;
          const memberActs = canAct
            ? `<form method="post" action="/r/${esc(slug)}/mod">${target}<input type="hidden" name="action" value="kick"><button class="btn btn-ghost btn-sm" type="submit">Kick</button></form>
              <form method="post" action="/r/${esc(slug)}/mod">${target}<input type="hidden" name="action" value="${muteAction}"><button class="btn btn-ghost btn-sm" type="submit">${muteLabel}</button></form>
              <form method="post" action="/r/${esc(slug)}/mod">${target}<input type="hidden" name="action" value="ban"><button class="btn btn-ghost btn-sm btn-danger" type="submit">Ban</button></form>`
            : '';
          const revokeAct = viewerRole === 'admin' && targetRole
            ? `<form method="post" action="/r/${esc(slug)}/mod">${target}<input type="hidden" name="action" value="revoke"><button class="btn btn-ghost btn-sm" type="submit">Remove mod</button></form>`
            : '';
          return `<div class="mod-row">
            <span class="member-handle">${esc(member.handle)}</span>
            <span class="mod-role-label">${esc(targetRole || 'member')}</span>
            <span class="mod-row-actions">${memberActs}${revokeAct}</span>
          </div>`;
        }).join('\n')
      : '<p class="hero-note">no one recognized in this room yet</p>';

    const diagRows = members.length
      ? members.map((member) => {
          const vis = member.visible === false ? 'hidden' : member.visible === true ? 'visible' : 'unknown';
          return `<div class="mod-row mod-diag-row">
            <span class="member-handle">${esc(member.handle)}</span>
            <span class="mod-msg-preview">${esc(member.role || (member.mod ? 'mod' : 'member'))} \u00b7 ${esc(member.state || '')} \u00b7 interaction ${esc(member.sinceInteractionSec ?? '?')}s ago \u00b7 poll ${esc(member.sincePollSec ?? '?')}s ago \u00b7 ${vis} \u00b7 ${esc(member.reason || '')}</span>
          </div>`;
        }).join('\n')
      : '<p class="hero-note">no diagnostics yet</p>';

    const messageRows = room.messages.slice(-80).map((m) => {
      const preview = m.kind === 'enc' ? 'encrypted message' : m.kind === 'removed' ? 'message removed by moderator' : esc(m.text || '');
      return `<div class="mod-row">
        <span class="member-handle">${esc(m.handle)}</span>
        <span class="mod-msg-preview">${preview}</span>
        <form method="post" action="/r/${esc(slug)}/mod"><input type="hidden" name="action" value="delete"><input type="hidden" name="id" value="${esc(m.id)}"><button class="btn btn-ghost btn-sm" type="submit">Delete</button></form>
      </div>`;
    }).join('\n');

    section = `${errorHtml}
    <div class="mod-state-line">You are ${viewerRole === 'admin' ? 'admin' : 'moderator'} in <code>#${esc(slug)}</code>. ${viewerRole === 'admin' ? adminBadgeHtml() : modBadgeHtml()}
      <form method="post" action="/r/${esc(slug)}/mod/logout"><button class="btn btn-ghost btn-sm" type="submit">Leave mod</button></form>
    </div>
    <form class="mod-page-form" method="post" action="/r/${esc(slug)}/mod">
      <input type="hidden" name="action" value="notice">
      <input class="input mono" name="text" maxlength="500" autocomplete="off" spellcheck="false" value="${esc(room.notice || '')}" placeholder="pinned notice (blank clears)">
      <button class="btn btn-ghost btn-sm" type="submit">Set notice</button>
    </form>
    <div class="mod-page-actions">
      <form method="post" action="/r/${esc(slug)}/mod"><input type="hidden" name="action" value="lock"><input type="hidden" name="locked" value="${room.locked ? 'false' : 'true'}"><button class="btn btn-ghost btn-sm" type="submit">${room.locked ? 'Unlock room' : 'Lock room'}</button></form>
      <form method="post" action="/r/${esc(slug)}/mod"><input type="hidden" name="action" value="clear"><button class="btn btn-ghost btn-sm" type="submit">Clear messages</button></form>
      ${room.kind === 'lobby' ? '<span class="hero-note">the lobby cannot be closed</span>' : `<form method="post" action="/r/${esc(slug)}/mod"><input type="hidden" name="action" value="close"><button class="btn btn-ghost btn-sm btn-danger" type="submit">Close room</button></form>`}
    </div>
    <h3 class="mod-page-heading">Members</h3>
    ${memberRows}
    <h3 class="mod-page-heading">Diagnostics</h3>
    ${diagRows}
    <h3 class="mod-page-heading">Messages</h3>
    ${messageRows || '<p class="hero-note">no messages yet</p>'}`;
  }

  const body = `<main class="landing">
  <div class="landing-inner mod-page">
    <div class="eyebrow"><span class="eyebrow-dot"></span>moderator</div>
    <h1 class="hero-title">mod<span class="accent">.</span></h1>
    <p class="lede">Room <code>#${esc(slug)}</code>. ${viewerRole ? `Your session has ${viewerRole === 'admin' ? 'admin' : 'moderator'} rights here and in every room.` : 'Enter the instance moderator password to moderate. There are no accounts \u2014 the password is the only credential.'}</p>
    ${section}
    <div class="hero-actions">
      <a class="btn btn-ghost btn-lg" href="/r/${esc(slug)}">Back to the room</a>
    </div>
  </div>
</main>`;

  return layout({
    title: 'moderator \u00b7 umbra',
    onion,
    rooms,
    active: slug,
    body,
    bodyClass: 'page-landing',
  });
}

function dropHeader() {
  return `<header class="site-header">
    <nav class="site-nav" aria-label="Primary">
      <a class="site-logo" href="/" aria-label="Umbra home">${markSvg()}<span>umbra</span></a>
      <a class="btn btn-ghost site-enter" href="/r/lobby">Enter lobby</a>
    </nav>
  </header>`;
}

function dropFooter() {
  return `<footer class="site-footer"><div class="site-footer-inner"><p class="site-footer-note">Best experienced in Tor Browser</p></div></footer>`;
}

function dropWarning(enabled) {
  return enabled
    ? '<p class="drop-warn" role="note">NOT end-to-end encrypted: the server can read this note until it is read.</p>'
    : '';
}

function dropHead(onion) {
  void onion;
  return '<meta name="robots" content="noindex"><script src="/drop.js" defer></script>';
}

function ttlLabel(seconds) {
  if (seconds === 3600) return '1 hour';
  if (seconds === 86400) return '24 hours';
  if (seconds === 604800) return '7 days';
  if (seconds % 86400 === 0) return `${seconds / 86400} days`;
  if (seconds % 3600 === 0) return `${seconds / 3600} hours`;
  return `${seconds} seconds`;
}

function ttlOptions(maxTtlSec, selected) {
  const values = [3600, 86400, 604800].filter((v) => v <= maxTtlSec);
  if (!values.length) values.push(maxTtlSec);
  return values
    .map((v) => `<option value="${v}"${v === selected ? ' selected' : ''}>${ttlLabel(v)}</option>`)
    .join('');
}

export function dropCreatePage({ onion, nojsEnabled = false, maxTtlSec = 604800, defaultTtlSec = 86400, error = '' }) {
  const disabled = nojsEnabled ? '' : ' disabled';
  const controlsOff = nojsEnabled ? '' : ' disabled';
  const body = `<div class="front">${dropHeader()}
  <main class="site-main drop-main">
    <p class="eyebrow"><span class="eyebrow-dot" aria-hidden="true"></span>Dead drop</p>
    <h1 class="drop-title">Leave a note that burns once read.</h1>
    <p class="front-lede">Write it here, send the read link to one person, and it is destroyed the moment they open it. Restarting Umbra wipes every drop.</p>
    ${dropWarning(nojsEnabled)}
    <noscript><p class="drop-warn" role="note">${nojsEnabled ? 'JavaScript is off: this form stores the note readable by the server (see the warning above).' : 'Enable JavaScript to create an encrypted dead drop. Without JavaScript, drops are disabled on this instance.'}</p></noscript>

    <form class="drop-form" id="drop-form" method="post" action="/drop">
      <label class="drop-label" for="drop-text">Note</label>
      <textarea class="drop-textarea" id="drop-text" name="text" rows="8" maxlength="5000" placeholder="Write the note\u2026" autocomplete="off" spellcheck="false" required${disabled}></textarea>
      <div class="drop-meta">
        <span class="charcount" id="drop-count">0 / 5000</span>
        <label class="drop-ttl-label">Expires after
          <select class="drop-select" id="drop-ttl" name="ttlSec"${controlsOff}>
            ${ttlOptions(maxTtlSec, defaultTtlSec)}
          </select>
        </label>
      </div>
      <p class="mod-error" id="drop-error"${error ? '' : ' hidden'}>${esc(error)}</p>
      <button class="btn btn-primary btn-hero drop-submit" id="create-drop" type="submit"${disabled}>Create drop</button>
    </form>

    <section class="drop-result" id="drop-result" hidden aria-live="polite">
      <h2>Drop created</h2>
      <p>Send the <strong>read link</strong> to one person. It can be used exactly once. The <strong>receipt link</strong> has no key and only tells you when it was opened \u2014 that is how you notice interception.</p>
      <label class="drop-link-label">Read link (once only)<span class="drop-link-row"><input class="input mono" id="read-link" type="text" readonly autocomplete="off"><button class="btn btn-ghost btn-sm" type="button" data-copy-target="read-link">Copy</button></span></label>
      <label class="drop-link-label">Receipt link<span class="drop-link-row"><input class="input mono" id="receipt-link" type="text" readonly autocomplete="off"><button class="btn btn-ghost btn-sm" type="button" data-copy-target="receipt-link">Copy</button></span></label>
    </section>
  </main>
  ${dropFooter()}
</div>`;

  return layout({
    title: 'dead drop \u00b7 umbra',
    onion,
    rooms: [],
    body,
    bodyClass: 'page-front',
    bare: true,
    head: dropHead(onion),
  });
}

export function dropCreatedPage({ onion, id, receipt, nojsEnabled = false }) {
  const readLink = `/d/${esc(id)}`;
  const receiptLink = `/d/${esc(id)}/status/${esc(receipt)}`;
  const body = `<div class="front">${dropHeader()}
  <main class="site-main drop-main">
    <p class="eyebrow"><span class="eyebrow-dot" aria-hidden="true"></span>Dead drop</p>
    <h1 class="drop-title">Drop created.</h1>
    ${dropWarning(nojsEnabled)}
    <p class="front-lede">Send the read link to one person. It can be used exactly once. The receipt link has no key and only tells you when it was opened.</p>
    <div class="drop-result-static">
      <label class="drop-link-label">Read link (once only)<span class="drop-link-row"><input class="input mono" type="text" readonly value="http://${esc(onion || '')}${readLink}"></span></label>
      <label class="drop-link-label">Receipt link<span class="drop-link-row"><input class="input mono" type="text" readonly value="http://${esc(onion || '')}${receiptLink}"></span></label>
    </div>
    <p class="front-actions"><a class="btn btn-ghost" href="/drop">Leave another drop</a></p>
  </main>
  ${dropFooter()}
</div>`;

  return layout({
    title: 'drop created \u00b7 umbra',
    onion,
    rooms: [],
    body,
    bodyClass: 'page-front',
    bare: true,
    head: dropHead(onion),
  });
}

export function dropRevealPage({ onion, id, exists = false, nojsEnabled = false, revealedText = null, error = '' }) {
  const generic = 'This note was already read or has expired';
  let section;
  if (revealedText !== null) {
    section = `<p class="drop-destroyed">This note is now destroyed.</p>
    <label class="drop-label" for="revealed-text">Note</label>
    <textarea class="drop-textarea" id="revealed-text" rows="10" readonly>${esc(revealedText)}</textarea>
    <p class="front-actions"><button class="btn btn-ghost" id="copy-revealed" type="button" data-copy-target="revealed-text">Copy</button></p>
    <p class="drop-note" id="drop-cleared" hidden>Kept hidden for a minute \u2014 the note was cleared from this page.</p>`;
  } else if (exists) {
    section = `<p class="mod-error" id="drop-error"${error ? '' : ' hidden'}>${esc(error)}</p>
    <form id="reveal-form" method="post" action="/d/${esc(id)}/reveal">
      <button class="btn btn-primary btn-hero" id="reveal-btn" type="submit">Reveal and destroy</button>
    </form>
    <section class="drop-result" id="drop-result" hidden aria-live="polite">
      <p class="drop-destroyed" id="drop-destroyed">This note is now destroyed.</p>
      <label class="drop-label" for="revealed-text">Note</label>
      <textarea class="drop-textarea" id="revealed-text" rows="10" readonly></textarea>
      <p class="front-actions"><button class="btn btn-ghost" id="copy-revealed" type="button" data-copy-target="revealed-text">Copy</button></p>
      <p class="drop-note" id="drop-cleared" hidden>Kept hidden for a minute \u2014 the note was cleared from this page.</p>
    </section>`;
  } else {
    section = `<p class="mod-error" id="drop-error">${esc(error && error !== generic ? error : generic)}</p>`;
  }

  const body = `<div class="front">${dropHeader()}
  <main class="site-main drop-main">
    <p class="eyebrow"><span class="eyebrow-dot" aria-hidden="true"></span>Dead drop</p>
    <h1 class="drop-title">Someone left you a note.</h1>
    <p class="front-lede">Someone left you a note. It will be destroyed after you read it.</p>
    ${dropWarning(nojsEnabled)}
    ${section}
  </main>
  ${dropFooter()}
</div>`;

  return layout({
    title: 'dead drop \u00b7 umbra',
    onion,
    rooms: [],
    body,
    bodyClass: 'page-front',
    bare: true,
    head: dropHead(onion),
  });
}

export function dropStatusPage({ onion, state = 'missing', readAt = null, nojsEnabled = false }) {
  const generic = 'This note was already read or has expired';
  let line;
  if (state === 'unread') line = 'unread';
  else if (state === 'read') line = `read${readAt ? ` at ${new Date(readAt).toISOString()}` : ''}`;
  else if (state === 'expired') line = 'expired';
  else line = generic;

  const body = `<div class="front">${dropHeader()}
  <main class="site-main drop-main">
    <p class="eyebrow"><span class="eyebrow-dot" aria-hidden="true"></span>Dead drop receipt</p>
    <h1 class="drop-title">Receipt</h1>
    ${dropWarning(nojsEnabled)}
    <p class="drop-status mono" id="drop-status">${esc(line)}</p>
    <p class="front-lede">This page never shows the note itself.</p>
  </main>
  ${dropFooter()}
</div>`;

  return layout({
    title: 'drop receipt \u00b7 umbra',
    onion,
    rooms: [],
    body,
    bodyClass: 'page-front',
    bare: true,
    head: dropHead(onion),
  });
}

export function notFoundPage({ onion, rooms }) {
  const body = `<main class="landing">
  <div class="landing-inner">
    <div class="eyebrow"><span class="eyebrow-dot"></span>404</div>
    <h1 class="hero-title">this room<br><span class="accent">forgot.</span></h1>
    <p class="lede">The room never existed, or it expired, or the service restarted and wiped it. That is the whole idea.</p>
    <div class="hero-actions">
      <form method="post" action="/rooms" data-new-room>
        <button class="btn btn-primary btn-lg" type="submit">Create private room</button>
      </form>
      <a class="btn btn-ghost btn-lg" href="/">Back home</a>
    </div>
  </div>
</main>`;

  return layout({
    title: 'not found \u00b7 umbra',
    onion,
    rooms,
    body,
    bodyClass: 'page-landing',
  });
}

export function errorPage({ onion, rooms, status, message = '' }) {
  const lede = message
    ? esc(message)
    : 'The request could not be completed. Nothing was logged, because nothing is ever logged.';
  const body = `<main class="landing">
  <div class="landing-inner">
    <div class="eyebrow"><span class="eyebrow-dot"></span>${esc(status)}</div>
    <h1 class="hero-title">something<br><span class="accent">flickered.</span></h1>
    <p class="lede">${lede}</p>
    <div class="hero-actions">
      <a class="btn btn-ghost btn-lg" href="/r/lobby">Back to the lobby</a>
      <a class="btn btn-ghost btn-lg" href="/">Home</a>
    </div>
  </div>
</main>`;

  return layout({
    title: `${status} \u00b7 umbra`,
    onion,
    rooms,
    body,
    bodyClass: 'page-landing',
  });
}


// Neutral bare page shell (no sidebar, splash, or scripts), retained
// for upcoming spaces. Server-rendered only; creating one makes no
// session or presence entry.
export function simplePage({ onion, title, body, head = '' }) {
  return layout({
    title: `${title} \u00b7 umbra`,
    onion,
    rooms: [],
    body: `<div class="front">${dropHeader()}<main class="site-main content-main">${body}</main>${dropFooter()}</div>`,
    bodyClass: 'page-front',
    bare: true,
    head,
  });
}

// ---------------------------------------------------------------------------
// Transmissions: numbers-station page. Server-rendered only; the decode
// form posts the key in the body (never a URL) and nothing is stored.
// ---------------------------------------------------------------------------

function transmissionItemHtml(item, decodedText) {
  const groups = item.groups
    .map((g) => `<span class="tx-group">${esc(g)}</span>`)
    .join(' ');
  const note = item.note ? `<p class="tx-note">${esc(item.note)}</p>` : '';
  const decoded =
    decodedText === null || decodedText === undefined
      ? ''
      : `<div class="tx-decoded"><h3>Decoded</h3><pre>${esc(decodedText || '· · ·')}</pre></div>`;
  return `<article class="tx-item">
    <p class="tx-head"><strong class="tx-codename">${esc(item.codename)}</strong> <time datetime="${esc(new Date(item.timestamp).toISOString())}">${esc(item.formatted)}</time> <span class="tx-relative">${esc(item.relative)}</span></p>
    ${note}
    <p class="tx-groups" aria-label="Digit groups">${groups}</p>
    <form class="tx-decode" method="post" action="/transmissions/${esc(item.id)}/decode">
      <label for="tx-key-${esc(item.id)}">Key</label>
      <span class="tx-decode-row"><input class="input" id="tx-key-${esc(item.id)}" name="key" type="password" autocomplete="off"><button class="btn btn-ghost btn-sm" type="submit">Decode</button></span>
    </form>
    ${decoded}
  </article>`;
}

export function transmissionsPage({
  onion,
  latest = null,
  archive = [],
  selected = null,
  decoded = null,
  rateLimited = false,
  isAdmin = false,
}) {
  const rateNote = rateLimited
    ? '<p class="guide-error" role="note">Slow down &mdash; too many decode attempts. Wait a moment and try again.</p>'
    : '';
  const selectedSection =
    selected && (!latest || selected.id !== latest.id)
      ? `<section aria-labelledby="tx-selected-title"><h2 id="tx-selected-title">Transmission</h2>${transmissionItemHtml(selected, decoded)}</section>`
      : '';
  const latestSection = latest
    ? `<section aria-labelledby="tx-latest-title"><h2 id="tx-latest-title">Latest transmission</h2>${transmissionItemHtml(latest, selected && selected.id === latest.id ? decoded : null)}</section>`
    : '<p>No transmission is available yet.</p>';
  const shown = new Set([latest?.id, selected?.id].filter(Boolean));
  const rest = archive.filter((item) => !shown.has(item.id));
  const archiveHtml = rest.length
    ? rest.map((item) => transmissionItemHtml(item, null)).join('\n')
    : '<p class="tx-empty">Nothing else in the last 7 days.</p>';
  const body = `<div class="transmission-rings" aria-hidden="true"></div>
    <p class="eyebrow"><span class="eyebrow-dot"></span>Transmissions</p>
    <h1 class="tx-title">Transmissions</h1>
    <p class="tx-lede">Numbers, noise, and the occasional message.</p>
    ${rateNote}
    ${selectedSection}
    ${latestSection}
    <p class="tx-next">next: unknown</p>
    <section aria-labelledby="tx-archive-title">
      <h2 id="tx-archive-title">Archive &mdash; last 7 days</h2>
      ${archiveHtml}
    </section>
    ${isAdmin ? '<form class="tx-reload" method="post" action="/transmissions/reload"><button class="btn btn-ghost btn-sm" type="submit">Reload written transmissions</button></form>' : ''}`;
  return simplePage({
    onion,
    title: 'Transmissions',
    body,
    head: '<meta name="robots" content="noindex">',
  });
}

// Name screen: shown before joining any room, until a name is accepted.
// The chat is not rendered here at all. Works as a plain form with no
// JavaScript; /name.js only enhances it (Random fills the field without
// submitting, Join posts JSON and preserves any invite-link fragment).
export function nameScreenPage({ onion, rooms, room, suggested = '', error = '' }) {
  const body = `<main class="name-screen">
    <p class="eyebrow"><span class="eyebrow-dot"></span>Choose your name</p>
    <h1 class="name-title">Who's joining?</h1>
    <p class="name-lede">Pick a name for this room. 2–20 characters: letters, numbers, dash and underscore. First come, first served — no account, no password.</p>
    <form id="name-form" method="post" action="/r/${esc(room.slug)}/nick">
      <label for="name-input">Your name</label>
      <input class="input mono" id="name-input" name="nick" type="text" maxlength="20" value="${esc(suggested)}" autocomplete="off" spellcheck="false" placeholder="e.g. quiet-moth">
      <p class="nick-error" id="name-error"${error ? '' : ' hidden'}>${esc(error)}</p>
      <div class="name-actions">
        <a class="btn btn-ghost btn-sm" id="name-random" href="/r/${esc(room.slug)}?random=1">Random</a>
        <button class="btn btn-primary btn-sm" type="submit">Join</button>
      </div>
    </form>
    <p class="name-note"><a href="/">Back to the front door</a></p>
  </main>`;
  return layout({
    title: 'Choose your name · umbra',
    onion,
    rooms,
    body,
    bodyClass: 'page-front',
    bare: true,
    head: '<meta name="robots" content="noindex"><script src="/name.js" defer></script>',
  });
}
