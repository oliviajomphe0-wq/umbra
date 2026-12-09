(() => {
  'use strict';

  // -------------------------------------------------------------------------
  // fatal-error safety net: a client-side crash must never leave a blank page
  // -------------------------------------------------------------------------
  function shortReason(value) {
    let text = '';
    if (value instanceof Error) text = value.message || value.name || 'script error';
    else if (typeof value === 'string') text = value;
    else if (value && typeof value.message === 'string') text = value.message;
    else if (value && typeof value.name === 'string') text = value.name;
    else text = 'unknown error';
    return (
      text
        .split('\n')[0]
        // No URLs (they can carry onion addresses) and no long tokens/keys.
        .replace(/\b(?:https?|wss?):\/\/\S+/gi, '[link]')
        .replace(/[A-Za-z0-9_-]{43,}/g, '[redacted]')
        .trim()
        .slice(0, 90) || 'unknown error'
    );
  }

  function showFatal(value) {
    document.getElementById('splash')?.remove();
    const reason = shortReason(value);
    try {
      const mount =
        document.getElementById('fatal') || document.createElement('div');
      mount.id = 'fatal';
      mount.className = 'fatal';
      mount.setAttribute('role', 'alert');
      const strong = document.createElement('strong');
      strong.textContent = `Umbra couldn't start: ${reason}`;
      const hint = document.createElement('span');
      hint.textContent =
        'Reload the page. If it keeps happening, use a fresh Tor circuit or a different browser.';
      mount.replaceChildren(strong, hint);
      (document.body || document.documentElement).appendChild(mount);
    } catch {
      /* nothing else we can do */
    }
  }

  window.addEventListener('error', (event) => {
    // Resource load failures (fonts, images) have no message/error: a missing
    // font must never blank or block the page, so they are ignored.
    if (event && event.error) showFatal(event.error);
    else if (event && typeof event.message === 'string' && event.message) showFatal(event.message);
  });
  window.addEventListener('unhandledrejection', (event) => {
    showFatal(event && event.reason ? event.reason : 'unhandled rejection');
  });

  // -------------------------------------------------------------------------
  // environment guards: storage and crypto may be unavailable (private mode,
  // blocked storage, insecure context). The lobby needs neither.
  // -------------------------------------------------------------------------
  function usableStorage(kind) {
    try {
      const storage = window[kind];
      if (!storage) return null;
      const probe = '__umbra_probe__';
      storage.setItem(probe, '1');
      storage.removeItem(probe);
      return storage;
    } catch {
      return null; // accessing or writing storage can throw SecurityError
    }
  }
  const sessionStore = usableStorage('sessionStorage');

  function randomBytes(n) {
    const out = new Uint8Array(n);
    try {
      if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
        window.crypto.getRandomValues(out);
        return out;
      }
    } catch {
      /* fall through */
    }
    for (let i = 0; i < n; i += 1) out[i] = Math.floor(Math.random() * 256);
    return out;
  }

  function hasWebCrypto() {
    try {
      return !!(window.crypto && window.crypto.subtle && window.isSecureContext !== false);
    } catch {
      return false;
    }
  }

  try {
  const te = new TextEncoder();
  const td = new TextDecoder();

  // -------------------------------------------------------------------------
  // small utilities
  // -------------------------------------------------------------------------
  const $ = (id) => document.getElementById(id);

  function b64u(bytes) {
    let raw = '';
    for (const b of bytes) raw += String.fromCharCode(b);
    return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function unb64u(text) {
    const normalized = String(text).replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
    const raw = atob(padded);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
  }

  const SLUG_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

  function randomSlug() {
    let out = '';
    while (out.length < 12) {
      const bytes = randomBytes(16);
      for (const byte of bytes) {
        if (byte < 248) out += SLUG_ALPHABET[byte % SLUG_ALPHABET.length];
        if (out.length === 12) break;
      }
    }
    return out;
  }

  function shortOnion(address) {
    const name = address.replace(/\.onion$/, '');
    if (name.length <= 18) return address;
    return `${name.slice(0, 6)}\u2026${name.slice(-10)}.onion`;
  }

  function fmtTime(ts) {
    const d = new Date(ts);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  }

  let toastTimer = 0;
  function toast(text) {
    let el = document.querySelector('.toast');
    if (!el) {
      el = document.createElement('div');
      el.className = 'toast';
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.classList.add('is-shown');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('is-shown'), 2600);
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      /* fall through */
    }
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.className = 'copy-sink';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  // -------------------------------------------------------------------------
  // JS-disabled fallback: kill the meta refresh as soon as JS runs
  // -------------------------------------------------------------------------
  document.getElementById('nojs-refresh')?.remove();

  for (const time of document.querySelectorAll('.msg-time[data-ts]')) {
    const ts = Number(time.dataset.ts);
    if (Number.isFinite(ts)) time.textContent = fmtTime(ts);
  }

  // -------------------------------------------------------------------------
  // mobile sidebar (drawer below 768px)
  // -------------------------------------------------------------------------
  const menuBtn = $('menu-btn');
  function setSidebar(open) {
    document.body.classList.toggle('sidebar-open', open);
    if (menuBtn) menuBtn.setAttribute('aria-expanded', String(open));
  }
  if (menuBtn) {
    menuBtn.addEventListener('click', () => {
      setSidebar(!document.body.classList.contains('sidebar-open'));
    });

    $('scrim')?.addEventListener('click', () => setSidebar(false));

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && document.body.classList.contains('sidebar-open')) {
        setSidebar(false);
      }
    });

    // Tapping a room inside the drawer closes it (navigation follows).
    $('sidebar')?.addEventListener('click', (event) => {
      if (event.target.closest('a.room-link')) setSidebar(false);
    });

    document.addEventListener('click', (event) => {
      if (!document.body.classList.contains('sidebar-open')) return;
      const sidebar = $('sidebar');
      if (sidebar && sidebar.contains(event.target)) return;
      if (menuBtn.contains(event.target)) return;
      setSidebar(false);
    });
  }

  // -------------------------------------------------------------------------
  // circuit card
  // -------------------------------------------------------------------------
  (function initCircuit() {
    const button = $('onion');
    const label = $('onion-text');
    if (!button || !label) return;

    let address = button.dataset.onion || '';
    if (address) label.textContent = shortOnion(address);

    if (!address) {
      fetch('/api/circuit', { cache: 'no-store' })
        .then((res) => res.json())
        .then((data) => {
          if (data && data.address) {
            address = data.address;
            button.dataset.onion = address;
            label.textContent = shortOnion(address);
          }
        })
        .catch(() => {});
    }

    button.addEventListener('click', async () => {
      if (!address) {
        toast('circuit still bootstrapping');
        return;
      }
      const ok = await copyText(address);
      toast(ok ? 'onion address copied' : address);
    });
  })();

  // -------------------------------------------------------------------------
  // create room (encrypted key stays in the fragment)
  // -------------------------------------------------------------------------
  for (const form of document.querySelectorAll('form[data-new-room]')) {
    form.addEventListener('submit', async (event) => {
      if (event.submitter && event.submitter.disabled) {
        event.preventDefault();
        return;
      }
      if (!hasWebCrypto()) return; // no encryption possible: plain form creates an unkeyed room

      event.preventDefault();
      const button = form.querySelector('button');
      const original = button ? button.textContent : '';
      if (button) {
        button.disabled = true;
        button.textContent = 'creating\u2026';
      }

      try {
        let slug = null;
        for (let attempt = 0; attempt < 4 && !slug; attempt += 1) {
          const candidate = randomSlug();
          const res = await fetch('/api/rooms', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ slug: candidate }),
          });
          if (res.status === 201) {
            slug = candidate;
          } else if (res.status !== 409) throw new Error('create failed');
        }
        if (!slug) throw new Error('no slug');

        const secret = b64u(randomBytes(32));
        // The room key lives only in the fragment, never sent to the server.
        const fragment = `#k=${secret}`;
        location.href = `/r/${slug}${fragment}`;
      } catch {
        if (button) {
          button.disabled = false;
          button.textContent = original;
        }
        // Rooms are created only by this explicit action — never retry by
        // auto-submitting the plain form (that could silently create a
        // second, unencrypted room if the API call actually went through).
        toast('could not create a room \u2014 check the connection and tap again');
      }
    });
  }

  // -------------------------------------------------------------------------
  // room
  // -------------------------------------------------------------------------
  const slug = document.body.dataset.room;
  if (!slug) return;

  const messagesEl = $('messages');
  const inner = $('messages-inner');
  const form = $('composer');
  const input = $('input');
  const sendBtn = $('send');
  const charcount = $('charcount');
  const presenceEl = $('presence');
  const connEl = $('conn');
  const connText = $('conn-text');
  const unlockBox = $('unlock');
  const unlockInput = $('unlock-input');
  const unlockBtn = $('unlock-btn');
  const banner = $('banner');
  const youEl = $('you-handle');
  const inviteBtn = $('copy-invite');
  const plainPill = $('unencrypted-pill');
  const membersEl = $('members');
  const noticeEl = $('notice');
  const modTools = $('mod-tools');
  const modBadgeSlot = $('mod-badge-slot');
  const modLockBtn = $('mod-lock');
  const isLobby = document.body.dataset.kind === 'lobby';
  const nickGate = $('nick-gate');
  const nickGateInput = $('nick-gate-input');
  const nickErrorEl = $('nick-error');
  const nickInput = $('nick-input');

  const state = {
    key: null,
    mode: 'plain', // plain | enc | locked
    handle: '',
    messages: [],
    seen: new Set(),
    missingKey: false,
    retry: 0,
    closed: false,
    // long-poll cursor: last message id rendered, last state version seen
    cursor: 0,
    version: -1,
    cleared: 0,
    pollAbort: null,
    pollTimer: 0,
    // moderation (all server-verified; defaults are the unprivileged state)
    modConfigured: document.body.dataset.modConfigured === '1',
    role: null,
    isMod: false,
    sid: null,
    locked: false,
    muted: false,
    members: [],
    modMembers: [],
    // tab persistence (sessionStorage mirror of the fragment secrets)
    roomKey: null,
    savedColor: null,
    nickPending: false,
    hiddenStopped: false,
  };

  let renderChain = Promise.resolve();

  function setConn(kind, label) {
    if (!connEl) return;
    connEl.classList.toggle('is-live', kind === 'live');
    connEl.classList.toggle('is-down', kind === 'down');
    if (connText) connText.textContent = label;
  }

  function setBanner(text) {
    if (!banner) return;
    banner.textContent = text;
    banner.hidden = !text;
  }

  // Header UNENCRYPTED pill: visible in plaintext mode and with JS off
  // (server-rendered), hidden once this room is end-to-end encrypted
  // (we hold a key, are writing ciphertext, or history is ciphertext).
  function updateEncryptionMarker() {
    if (!plainPill) return;
    const encrypted =
      state.mode === 'enc' ||
      !!state.key ||
      state.messages.some((m) => m && m.kind === 'enc');
    plainPill.hidden = encrypted;
  }

  // --- persistence (tab-scoped) ---------------------------------------------
  function loadStoredSession() {
    if (!sessionStore) return null;
    try {
      const raw = sessionStore.getItem(`umbra:session:${slug}`);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  function saveStoredSession() {
    if (!sessionStore) return; // blocked storage: identity just won't persist
    try {
      sessionStore.setItem(
        `umbra:session:${slug}`,
        JSON.stringify({
          key: state.roomKey || undefined,
          handle: state.handle || undefined,
          color: Number.isInteger(state.savedColor) ? state.savedColor : undefined,
          sid: state.sid || undefined,
        }),
      );
    } catch {
      /* quota or race: storage is best-effort, the fragment still works */
    }
  }

  // --- room flags -----------------------------------------------------------
  function setNotice(text) {
    if (!noticeEl) return;
    noticeEl.textContent = text || '';
    noticeEl.hidden = !text;
  }

  function setLockedPill(locked) {
    const existing = document.getElementById('locked-pill');
    if (locked && !existing) {
      const pill = document.createElement('span');
      pill.className = 'pill pill-locked';
      pill.id = 'locked-pill';
      pill.title = 'Only the moderator can post';
      pill.textContent = 'LOCKED';
      if (plainPill) plainPill.after(pill);
    } else if (!locked && existing) {
      existing.remove();
    }
  }

  function updateComposerState() {
    const modeLocked = state.mode === 'locked';
    const roomLocked = state.locked && !state.isMod;
    const nickPending = isLobby && state.nickPending;
    const disabled = modeLocked || roomLocked || state.muted || nickPending;
    if (input) {
      input.disabled = disabled;
      input.placeholder = modeLocked
        ? 'unlock the room to write'
        : nickPending
          ? 'pick a nickname to join'
          : state.muted
            ? 'you are muted by the moderator'
            : roomLocked
              ? 'room locked by moderator'
              : 'say something\u2026';
    }
    if (sendBtn) sendBtn.disabled = disabled;
  }

  // --- moderator badge / UI ---------------------------------------------------
  function createModBadge() {
    const badge = document.createElement('span');
    badge.className = 'badge-mod';
    badge.title = 'Verified moderator';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute(
      'd',
      'M12 2.5 20 5.8v6.1c0 4.8-3.2 8.1-8 9.6-4.8-1.5-8-4.8-8-9.6V5.8L12 2.5z',
    );
    svg.appendChild(path);
    badge.append(svg, document.createTextNode('MODERATOR'));
    return badge;
  }

  function createAdminBadge() {
    const badge = document.createElement('span');
    badge.className = 'badge badge-admin';
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('fill', 'currentColor');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M2 11h12l1-6-3.5 2.5L8 3 4.5 7.5 1 5z');
    svg.appendChild(path);
    badge.append(svg, document.createTextNode('ADMIN'));
    return badge;
  }

  function addDeleteButton(article) {
    if (!article || article.querySelector('.msg-delete')) return;
    const meta = article.querySelector('.msg-meta');
    if (!meta) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'msg-delete';
    button.dataset.id = article.dataset.id || '';
    button.textContent = 'delete';
    meta.appendChild(button);
  }

  function updateModButton() {
    const btn = $('mod-btn');
    if (!btn) return;
    const label = btn.querySelector('.mod-btn-label');
    btn.classList.toggle('is-on', state.role === 'mod');
    btn.classList.toggle('is-admin', state.role === 'admin');
    if (state.role === 'admin') {
      if (label) label.textContent = 'ADMIN ON';
      btn.setAttribute('aria-label', 'Leave moderator mode');
      btn.disabled = false;
    } else if (state.isMod) {
      if (label) label.textContent = 'MOD ON';
      btn.setAttribute('aria-label', 'Leave moderator mode');
      btn.disabled = false;
    } else if (!state.modConfigured) {
      if (label) label.textContent = 'mod not configured';
      btn.setAttribute('aria-label', 'Moderator login not configured');
      btn.disabled = true;
    } else {
      if (label) label.textContent = 'MOD';
      btn.setAttribute('aria-label', 'Moderator login');
      btn.disabled = false;
    }
  }

  function refreshModUi() {
    updateModButton();
    if (modTools) modTools.hidden = !state.isMod;
    if (modBadgeSlot) {
      modBadgeSlot.hidden = !state.isMod;
      const wantAdmin = state.role === 'admin';
      if (wantAdmin && !modBadgeSlot.querySelector('.badge-admin')) {
        modBadgeSlot.replaceChildren(createAdminBadge());
      } else if (!wantAdmin && !modBadgeSlot.querySelector('.badge-mod')) {
        modBadgeSlot.replaceChildren(createModBadge());
      }
    }
    if (modLockBtn) modLockBtn.textContent = state.locked ? 'Unlock room' : 'Lock room';
    if (state.isMod && inner) {
      for (const article of inner.querySelectorAll('.msg[data-id]')) {
        if (!article.classList.contains('is-removed')) addDeleteButton(article);
      }
    }
    updateComposerState();
  }

  // --- lobby nickname gate --------------------------------------------------
  function nickErrorText(error) {
    return (
      {
        taken: 'that nickname is already in use in the lobby',
        reserved: 'that nickname is reserved',
        invalid: '2\u201320 characters: letters, numbers, dash, underscore',
      }[error] || 'nickname rejected'
    );
  }

  function showNickGate(error) {
    if (!nickGate) return;
    nickGate.hidden = false;
    if (nickErrorEl) {
      nickErrorEl.hidden = !error;
      nickErrorEl.textContent = error ? nickErrorText(error) : '';
    }
    if (nickGateInput && !nickGateInput.value) nickGateInput.value = state.handle || '';
  }

  function hideNickGate() {
    if (nickGate) nickGate.hidden = true;
  }

  // --- crypto (only needed by private rooms) ---------------------------------
  function keyFromHash() {
    const match = /[#&](?:k|key)=([A-Za-z0-9_-]+)/.exec(location.hash);
    return match ? match[1] : null;
  }

  async function deriveKey(secret) {
    if (!hasWebCrypto()) throw new Error('WebCrypto unavailable');
    const raw = unb64u(secret);
    if (raw.length !== 32) throw new Error('bad key length');
    const base = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: te.encode(slug),
        info: te.encode('umbra/v1'),
      },
      base,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  }

  async function encryptMessage(key, text) {
    if (!hasWebCrypto()) throw new Error('WebCrypto unavailable');
    const iv = randomBytes(12);
    const payload = te.encode(JSON.stringify({ v: 1, t: text }));
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: te.encode(slug) },
      key,
      payload,
    );
    return { k: 'aes-gcm', iv: b64u(iv), ct: b64u(new Uint8Array(ct)) };
  }

  async function decryptMessage(key, message) {
    if (!hasWebCrypto()) throw new Error('WebCrypto unavailable');
    const iv = unb64u(message.iv);
    const ct = unb64u(message.ct);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: te.encode(slug) },
      key,
      ct,
    );
    const payload = JSON.parse(td.decode(plain));
    return typeof payload.t === 'string' ? payload.t : '';
  }

  // --- rendering -----------------------------------------------------------
  function fmtBody(text) {
    const p = document.createElement('p');
    p.className = 'msg-text';
    p.textContent = text;
    return p;
  }

  function removeEmpty() {
    $('empty-room')?.remove();
  }

  async function appendMessage(message) {
    removeEmpty();

    if (message.kind === 'system') {
      const sys = document.createElement('article');
      sys.className = 'msg is-system';
      sys.dataset.id = message.id;
      const line = document.createElement('p');
      line.className = 'sys-line';
      line.textContent = String(message.text || '');
      sys.append(line);
      inner.append(sys);
      return;
    }

    const article = document.createElement('article');
    article.className = message.kind === 'removed' ? 'msg is-removed' : 'msg';
    article.dataset.id = message.id;

    const avatar = document.createElement('span');
    avatar.className = `avatar dot-${Number(message.color) || 0}`;
    avatar.setAttribute('aria-hidden', 'true');

    const main = document.createElement('div');
    main.className = 'msg-main';

    const meta = document.createElement('div');
    meta.className = 'msg-meta';

    const handle = document.createElement('span');
    handle.className = 'handle';
    handle.textContent = String(message.handle || 'unknown');

    const time = document.createElement('time');
    time.className = 'msg-time';
    time.setAttribute('datetime', new Date(message.ts).toISOString());
    time.textContent = fmtTime(message.ts);

    const metaParts = [handle];
    // Badge reflects the server-stamped flag only — never anything the
    // sending client claimed.
    if (message.mod === true && message.kind !== 'removed') {
      metaParts.push(message.role === 'admin' ? createAdminBadge() : createModBadge());
    }
    if (message.kind !== 'enc' && message.kind !== 'removed' && !isLobby) {
      // Mirror the server-rendered tag: plaintext is visible to the relay.
      const tag = document.createElement('span');
      tag.className = 'plain-tag';
      tag.title = 'This message was not encrypted';
      tag.textContent = 'UNENCRYPTED';
      metaParts.push(tag);
    }
    metaParts.push(time);
    meta.append(...metaParts);
    main.append(meta);

    if (message.kind === 'removed') {
      const removed = document.createElement('p');
      removed.className = 'msg-text removed-text';
      removed.textContent = 'message removed by moderator';
      main.append(removed);
    } else if (message.kind === 'enc') {
      if (!state.key) {
        const locked = document.createElement('p');
        locked.className = 'msg-text locked-text';
        locked.textContent = 'encrypted message \u2014 unlock this room to read it';
        main.append(locked);
      } else {
        try {
          const body = await decryptMessage(state.key, message);
          main.append(fmtBody(body));
        } catch {
          const failed = document.createElement('p');
          failed.className = 'msg-text locked-text';
          failed.textContent = 'cannot decrypt with this key';
          main.append(failed);
          lockRoom('the key in this link does not open the room \u2014 paste the right one to read it');
        }
      }
    } else {
      main.append(fmtBody(String(message.text || '')));
    }

    article.append(avatar, main);
    if (state.isMod && message.kind !== 'removed' && message.kind !== 'system') addDeleteButton(article);
    inner.append(article);
  }

  // A moderator removed a message we already had: swap it for a tombstone
  // in place (textContent only).
  function markRemoved(id) {
    const index = state.messages.findIndex((m) => m && m.id === id);
    if (index >= 0) {
      state.messages[index] = {
        id,
        kind: 'removed',
        handle: state.messages[index].handle,
        color: state.messages[index].color,
        ts: state.messages[index].ts,
      };
    }
    const article = inner ? inner.querySelector(`.msg[data-id="${CSS.escape(String(id))}"]`) : null;
    if (!article) return;
    article.classList.add('is-removed');
    article.querySelector('.msg-delete')?.remove();
    const old = article.querySelector('.msg-text');
    const removed = document.createElement('p');
    removed.className = 'msg-text removed-text';
    removed.textContent = 'message removed by moderator';
    if (old) old.replaceWith(removed);
    else article.querySelector('.msg-main')?.append(removed);
  }

  function renderHistory(list) {
    renderChain = renderChain
      .then(async () => {
        renderChain = Promise.resolve();
        inner.replaceChildren();
        state.seen.clear();
        state.messages = list.slice();
        for (const message of state.messages) {
          if (!message || state.seen.has(message.id)) continue;
          state.seen.add(message.id);
          await appendMessage(message);
        }
        scrollToBottom();
      })
      .catch(() => {});
    return renderChain;
  }

  function queueAppend(message) {
    if (!message || message.id == null || state.seen.has(message.id)) return;
    state.seen.add(message.id);
    state.messages.push(message);
    updateEncryptionMarker();
    if (state.messages.length > 800) state.messages.splice(0, state.messages.length - 800);

    const stick = nearBottom() || message.handle === state.handle;
    renderChain = renderChain
      .then(() => appendMessage(message))
      .then(() => {
        if (stick) scrollToBottom();
      })
      .catch(() => {});
  }

  function nearBottom() {
    return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 100;
  }

  function scrollToBottom() {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  // --- presence / identity -------------------------------------------------
  function setPresence(here, away) {
    if (presenceEl && Number.isFinite(Number(here))) presenceEl.textContent = String(Number(here));
    const awayEl = $('presence-away');
    if (awayEl) {
      const n = Number(away) || 0;
      awayEl.hidden = n <= 0;
      awayEl.textContent = `+${n} away`;
    }
  }

  function setHandle(handle, color) {
    state.handle = handle;
    state.savedColor = Number.isInteger(Number(color)) ? Number(color) : 0;
    saveStoredSession();
    if (nickInput) nickInput.value = handle;
    if (youEl) youEl.textContent = handle;
    if ($('you')) {
      const dot = $('you').querySelector('.avatar');
      if (dot) dot.className = `avatar dot-${Number(color) || 0}`;
    }
  }

  function renderMembers() {
    if (!membersEl) return;
    membersEl.replaceChildren();
    if (!state.members.length) {
      const empty = document.createElement('span');
      empty.className = 'members-empty';
      empty.textContent = 'no one present yet';
      membersEl.append(empty);
      return;
    }

    for (const member of state.members) {
      const chip = document.createElement('span');
      const isAway = member.state === 'away';
      const isIdle = member.state === 'idle';
      const isJoined = member.state === 'joined';
      chip.className = `${member.mod ? 'member-chip is-mod' : 'member-chip'}${isAway ? ' is-away' : ''}${isIdle ? ' is-idle' : ''}${isJoined ? ' is-joined' : ''}`;
      if (isAway) chip.title = 'away \u2014 tab hidden or quiet for a minute or more';
      else if (isIdle) chip.title = 'idle \u2014 here but no interaction for 2+ minutes';
      else if (isJoined) chip.title = 'just joined';

      const dot = document.createElement('span');
      dot.className = `avatar dot-${Number(member.color) || 0}`;
      dot.setAttribute('aria-hidden', 'true');

      const name = document.createElement('span');
      name.className = 'member-handle';
      name.textContent = String(member.handle || 'unknown');

      chip.append(dot, name);
      const stateTagText = isJoined ? 'new' : isIdle ? 'idle' : isAway ? 'away' : '';
      if (stateTagText) {
        const tag = document.createElement('span');
        tag.className = isJoined ? 'state-tag is-new-tag' : isAway ? 'state-tag away-tag' : 'state-tag';
        tag.title = chip.title;
        tag.textContent = stateTagText;
        chip.append(tag);
      }
      if (member.role === 'admin') chip.append(createAdminBadge());
      else if (member.mod) chip.append(createModBadge());

      if (state.isMod && member.handle !== state.handle) {
        const detail = state.modMembers.find((m) => m.handle === member.handle);
        const targetRole = detail?.role || (detail?.mod || member.mod ? 'mod' : null);
        if (detail) {
          const vis = detail.visible === false ? 'hidden' : detail.visible === true ? 'visible' : 'unknown';
          const bits = [`role: ${detail.role || (detail.mod ? 'mod' : 'member')}`];
          if (detail.reason) bits.push(detail.reason);
          bits.push(`interaction ${detail.sinceInteractionSec ?? '?'}s ago`);
          bits.push(`poll ${detail.sincePollSec ?? '?'}s ago`);
          bits.push(`tab ${vis}`);
          chip.title = bits.join(' \u00b7 ');
        }
        // Moderators act on plain members only; admins act on anyone and may
        // also revoke a role holder ("remove mod").
        const canAct = state.role === 'admin' || !targetRole;
        if (canAct) {
          const actions = [
            ['kick', 'kick', false],
            ['mute', detail && detail.muted ? 'unmute' : 'mute', false],
            ['ban', 'ban', true],
          ];
          for (const [action, label, danger] of actions) {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = danger ? 'member-action is-danger' : 'member-action';
            button.textContent = label;
            button.dataset.action = action;
            if (detail && detail.sid) button.dataset.sid = detail.sid;
            button.dataset.handle = String(member.handle || '');
            chip.append(button);
          }
          if (state.role === 'admin' && targetRole) {
            const revoke = document.createElement('button');
            revoke.type = 'button';
            revoke.className = 'member-action';
            revoke.textContent = 'remove mod';
            revoke.dataset.action = 'revoke';
            if (detail && detail.sid) revoke.dataset.sid = detail.sid;
            revoke.dataset.handle = String(member.handle || '');
            chip.append(revoke);
          }
        }
      }

      membersEl.append(chip);
    }
  }

  // --- locked mode ---------------------------------------------------------
  function lockRoom(message) {
    state.mode = 'locked';
    if (message) setBanner(message);
    if (unlockBox) unlockBox.hidden = false;
    if (input) {
      input.disabled = true;
      input.placeholder = 'unlock the room to write';
    }
    if (sendBtn) sendBtn.disabled = true;
    updateEncryptionMarker();
    updateComposerState();
  }

  function unlockRoom() {
    state.mode = state.key ? 'enc' : 'plain';
    if (unlockBox) unlockBox.hidden = true;
    if (input) {
      input.disabled = false;
      input.placeholder = 'say something\u2026';
    }
    if (sendBtn) sendBtn.disabled = false;
    setBanner('');
    updateEncryptionMarker();
    updateComposerState();
  }

  if (unlockBtn && unlockInput) {
    unlockBtn.addEventListener('click', async () => {
      let secret = unlockInput.value.trim();
      const match = /[#&](?:k|key)=([A-Za-z0-9_-]+)/.exec(secret);
      if (match) secret = match[1];
      if (!secret) {
        toast('paste an invite link or key');
        return;
      }

      let key;
      try {
        key = await deriveKey(secret);
      } catch {
        toast('that does not look like an umbra key');
        return;
      }

      const encrypted = state.messages.find((m) => m.kind === 'enc');
      if (encrypted) {
        try {
          await decryptMessage(key, encrypted);
        } catch {
          toast('wrong key for this room');
          return;
        }
      }

      state.key = key;
      state.mode = 'enc';
      state.roomKey = secret;
      saveStoredSession();
      try {
        const fragment = `#k=${secret}`;
        history.replaceState(null, '', fragment);
      } catch {
        /* ignore */
      }
      unlockRoom();
      await renderHistory(state.messages.slice());
      scrollToBottom();
      toast('room unlocked');
    });

    unlockInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        unlockBtn.click();
      }
    });
  }

  // --- HTTP transport: long-polling, no WebSocket ---------------------------
  // Interaction is reported as a throttled flag (at most once per 15s),
  // piggybacked on the next poll together with tab visibility. The server
  // derives the state; the client never sets it.
  let pendingActivity = false;
  let lastActivityMark = 0;
  function markActivity() {
    const t = Date.now();
    if (t - lastActivityMark >= 15_000) {
      pendingActivity = true;
      lastActivityMark = t;
    }
  }
  for (const ev of ['pointerdown', 'keydown', 'touchstart', 'wheel', 'input']) {
    window.addEventListener(ev, markActivity, { passive: true });
  }
  window.addEventListener('scroll', markActivity, { passive: true });

  function pollUrl(withActivity) {
    const parts = [`since=${encodeURIComponent(String(state.cursor))}`, `v=${encodeURIComponent(String(state.version))}`];
    if (state.sid) parts.push(`sid=${encodeURIComponent(state.sid)}`);
    if (state.handle) parts.push(`${isLobby ? 'nick' : 'h'}=${encodeURIComponent(state.handle)}`);
    if (Number.isInteger(state.savedColor)) parts.push(`c=${state.savedColor}`);
    parts.push(`vis=${document.visibilityState === 'hidden' ? '0' : '1'}`);
    if (withActivity) parts.push('act=1');
    return `/r/${slug}/poll?${parts.join('&')}`;
  }

  function schedulePoll(delayMs) {
    clearTimeout(state.pollTimer);
    if (state.hiddenStopped) return; // hidden tab: no background network at all
    state.pollTimer = setTimeout(pollOnce, delayMs);
  }

  async function pollOnce() {
    if (state.closed || state.hiddenStopped) return;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    state.pollAbort = controller;
    // Longer than the server's 25s hold: catches a hung request.
    const watchdog = setTimeout(() => {
      try {
        controller?.abort();
      } catch {
        /* ignore */
      }
    }, 35_000);

    const sentActivity = pendingActivity;
    pendingActivity = false;
    try {
      const res = await fetch(pollUrl(sentActivity), {
        cache: 'no-store',
        credentials: 'same-origin',
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (res.status === 403) {
        state.closed = true;
        setConn('down', 'removed');
        setBanner('you are banned from this room');
        return;
      }
      if (!res.ok) throw new Error(`poll ${res.status}`);
      const data = await res.json();
      applyPoll(data);
      document.getElementById('splash')?.remove();
      state.retry = 0;
      setConn('live', 'connected');
      schedulePoll(0); // long-poll returned: go again immediately
    } catch {
      if (sentActivity) pendingActivity = true;
      // A failed request changes nothing: identity and presence live on the
      // server, keyed by the session token.
      setConn('down', 'retrying');
      state.retry = Math.min(state.retry + 1, 6);
      const base = Math.min(1000 * 2 ** (state.retry - 1), 15000);
      schedulePoll(Math.round(base * (0.5 + Math.random() * 0.5)));
    } finally {
      clearTimeout(watchdog);
      state.pollAbort = null;
    }
  }

  function applyPoll(data) {
    if (!data || typeof data !== 'object') return;
    if (typeof data.sid === 'string') {
      state.sid = data.sid;
      saveStoredSession();
    }

    if (Number.isFinite(Number(data.v))) state.version = Number(data.v);

    if (Number.isFinite(Number(data.cleared)) && Number(data.cleared) > state.cleared) {
      state.cleared = Number(data.cleared);
      state.messages = [];
      state.seen.clear();
      state.cursor = 0;
      if (inner) inner.replaceChildren();
    }

    for (const id of data.removed || []) markRemoved(id);

    if (Array.isArray(data.messages)) {
      for (const message of data.messages) {
        if (!message || message.id == null) continue;
        if (Number(message.id) > state.cursor) state.cursor = Number(message.id);
        if (message.kind === 'removed') markRemoved(message.id);
        else queueAppend(message);
      }
    }

    if (typeof data.modConfigured === 'boolean') state.modConfigured = data.modConfigured;
    if (data.you && typeof data.you === 'object') {
      if (data.you.handle) setHandle(data.you.handle, data.you.color);
      state.role = data.you.role || (data.you.mod === true ? 'mod' : null);
      state.isMod = state.role !== null;
      state.muted = data.you.muted === true;
      if (state.isMod && !state.nickPending) hideNickGate();
      refreshModUi();
    }

    if (data.presence && typeof data.presence === 'object') {
      const membersHere = Array.isArray(data.presence.members)
        ? data.presence.members.filter((m) => m.state !== 'away').length
        : data.presence.n;
      const membersAway = Array.isArray(data.presence.members)
        ? data.presence.members.filter((m) => m.state === 'away').length
        : data.presence.away;
      setPresence(
        Number.isFinite(Number(data.presence.here)) ? data.presence.here : membersHere,
        Number.isFinite(Number(data.presence.away)) ? data.presence.away : membersAway,
      );
      if (Array.isArray(data.presence.members)) {
        state.members = data.presence.members;
        renderMembers();
      }
    }
    if (Array.isArray(data.modMembers)) state.modMembers = data.modMembers;

    state.locked = data.locked === true;
    setLockedPill(state.locked);
    setNotice(typeof data.notice === 'string' ? data.notice : '');
    updateComposerState();
  }

  // POST helper shared by send / nick / moderator actions.
  async function postJson(path, payload) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(payload),
    });
    let data = {};
    try {
      data = await res.json();
    } catch {
      /* empty body */
    }
    return { status: res.status, data };
  }

  function newCid() {
    return b64u(randomBytes(12));
  }

  async function sendEncrypted(text) {
    if (!state.key) {
      lockRoom('this room is encrypted \u2014 paste the key from the invite link to write');
      return;
    }
    let envelope;
    try {
      envelope = await encryptMessage(state.key, text);
    } catch {
      toast(hasWebCrypto() ? 'encryption failed' : 'encryption unavailable \u2014 this browser blocks WebCrypto');
      return;
    }
    const { status, data } = await postJson(`/r/${slug}/send`, { cid: newCid(), m: envelope });
    if (status !== 200) {
      toast(data.error || 'message not sent');
      return;
    }
    input.value = '';
    resizeInput();
    updateCount();
    schedulePoll(0);
  }

  async function sendPlain(text) {
    const { status, data } = await postJson(`/r/${slug}/send`, { cid: newCid(), m: { p: text } });
    if (status !== 200) {
      toast(data.error || 'message not sent');
      return false;
    }
    input.value = '';
    resizeInput();
    updateCount();
    schedulePoll(0);
    return true;
  }

  async function postNick(nick) {
    const { data } = await postJson(`/r/${slug}/nick`, { nick });
    if (data && data.ok) {
      state.nickPending = false;
      hideNickGate();
      setHandle(data.handle, data.color);
      updateComposerState();
    } else {
      state.nickPending = true;
      showNickGate(data && data.error);
      updateComposerState();
    }
    schedulePoll(0);
  }

  function sendMod(payload) {
    postJson(`/r/${slug}/mod`, { ...payload })
      .then(({ data }) => {
        if (!data || !data.ok) toast(data?.error || 'moderator action failed');
        schedulePoll(0);
      })
      .catch(() => toast('moderator action failed'));
  }

  // --- MOD button + password dialog -----------------------------------------
  const modBtn = $('mod-btn');
  const modDialog = $('mod-dialog');
  const modLoginForm = $('mod-login-form');
  const modPassword = $('mod-password');
  const modError = $('mod-error');

  function showModError(text) {
    if (!modError) return;
    modError.hidden = !text;
    modError.textContent = text || '';
  }

  function closeModDialog() {
    try {
      modDialog?.close();
    } catch {
      /* ignore */
    }
    if (modPassword) modPassword.value = '';
    showModError('');
  }

  modBtn?.addEventListener('click', async () => {
    if (state.isMod) {
      const { data } = await postJson('/mod/logout', { room: slug, sid: state.sid || undefined });
      if (data && data.ok) {
        state.role = null;
        state.isMod = false;
        refreshModUi();
      }
      schedulePoll(0);
      return;
    }
    if (modPassword) modPassword.value = '';
    showModError('');
    if (modDialog) {
      if (typeof modDialog.showModal === 'function' && !modDialog.open) modDialog.showModal();
      else modDialog.setAttribute('open', '');
      modPassword?.focus();
    }
  });

  $('mod-cancel')?.addEventListener('click', closeModDialog);
  modDialog?.addEventListener('close', () => {
    if (modPassword) modPassword.value = '';
    showModError('');
  });

  modLoginForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const password = modPassword ? modPassword.value : '';
    if (modPassword) modPassword.value = '';
    const { status, data } = await postJson('/mod/login', {
      password,
      room: slug,
      sid: state.sid || undefined,
      handle: state.handle || undefined,
    });
    if (status === 200 && data && data.ok) {
      state.role = data.role || 'mod';
      state.isMod = true;
      closeModDialog();
      refreshModUi();
      schedulePoll(0);
      return;
    }
    showModError(
      data && data.error === 'too many attempts, try later'
        ? 'too many attempts, try later'
        : 'wrong password',
    );
  });

  // --- composer ------------------------------------------------------------
  function resizeInput() {
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  }

  function updateCount() {
    if (!input || !charcount) return;
    const n = input.value.length;
    charcount.textContent = `${n} / 2000`;
    charcount.classList.toggle('is-near', n > 1800);
  }

  if (form && input) {
    input.addEventListener('input', () => {
      updateCount();
      resizeInput();
    });

    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
      event.preventDefault();
      form.requestSubmit ? form.requestSubmit(sendBtn) : form.dispatchEvent(new Event('submit', { cancelable: true }));
    });

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (state.mode === 'locked') {
        if (unlockBox) unlockBox.hidden = false;
        return;
      }

      const text = input.value.trim();
      if (!text) return;

      if (state.mode === 'enc') {
        sendEncrypted(text);
        return;
      }
      sendPlain(text);
    });

    updateCount();
    resizeInput();
    setTimeout(() => input.focus({ preventScroll: true }), 80);
  }

  // --- moderator toolbar + inline actions -----------------------------------
  modLockBtn?.addEventListener('click', () => {
    sendMod({ action: 'lock', locked: !state.locked });
  });

  $('mod-clear')?.addEventListener('click', () => {
    if (window.confirm('Delete all messages in this room?')) sendMod({ action: 'clear' });
  });

  $('mod-close')?.addEventListener('click', () => {
    if (window.confirm('Close this room for everyone? This cannot be undone.')) {
      sendMod({ action: 'close' });
    }
  });

  $('mod-notice-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const noticeInput = $('mod-notice-input');
    sendMod({ action: 'notice', text: noticeInput ? noticeInput.value : '' });
  });

  inner?.addEventListener('click', (event) => {
    const button = event.target.closest ? event.target.closest('.msg-delete') : null;
    if (!button) return;
    sendMod({ action: 'delete', id: button.dataset.id || '' });
  });

  membersEl?.addEventListener('click', (event) => {
    const button = event.target.closest ? event.target.closest('button[data-action]') : null;
    if (!button) return;
    const typeByAction = { kick: 'kick', ban: 'ban', mute: 'mute', revoke: 'revoke' };
    const action = typeByAction[button.dataset.action];
    if (!action) return;
    const payload = { action };
    if (button.dataset.sid) payload.sid = button.dataset.sid;
    if (button.dataset.handle) payload.handle = button.dataset.handle;
    sendMod(payload);
  });

  // --- lobby nickname gate controls -----------------------------------------
  $('nick-gate-join')?.addEventListener('click', () => {
    postNick(nickGateInput ? nickGateInput.value.trim() : '');
  });
  $('nick-gate-random')?.addEventListener('click', () => postNick(''));
  nickGateInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      postNick(nickGateInput.value.trim());
    }
  });
  $('nick-random')?.addEventListener('click', () => postNick(''));
  nickInput?.addEventListener('change', () => {
    const value = nickInput.value.trim();
    if (value && value !== state.handle) postNick(value);
  });

  // --- invite links --------------------------------------------------------
  if (inviteBtn) {
    inviteBtn.addEventListener('click', async () => {
      // The room key is part of an invite; nothing else secret travels in it.
      const roomKey = keyFromHash();
      const fragment = roomKey ? `#k=${roomKey}` : '';
      const link = `${location.origin}/r/${slug}${fragment}`;
      const ok = await copyText(link);
      if (!ok) {
        toast(link);
        return;
      }
      toast(roomKey && state.key ? 'invite link copied' : 'link copied \u2014 no key in this link');
    });
  }

  // --- boot ----------------------------------------------------------------
  (async () => {
    // Fragment wins; otherwise restore this tab's earlier session (survives
    // reloads, dies with the tab).
    const stored = loadStoredSession();
    state.roomKey = keyFromHash() || (stored && stored.key) || null;
    if (stored && typeof stored.handle === 'string') {
      state.handle = stored.handle;
      state.savedColor = Number.isInteger(stored.color) ? stored.color : null;
    }
    if (stored && typeof stored.sid === 'string') state.sid = stored.sid;
    // Session id belongs to the CLIENT: generated once per tab and kept in
    // sessionStorage (memory fallback if storage is blocked). The server
    // issues its own HttpOnly cookie; this is only the fallback.
    if (!state.sid) state.sid = b64u(randomBytes(18));
    saveStoredSession();

    // The lobby is plaintext-only: never derive/send ciphertext there.
    const secret = isLobby ? null : state.roomKey;
    if (secret) {
      if (!hasWebCrypto()) {
        state.key = null;
        state.mode = 'plain';
        lockRoom(
          'this private room needs WebCrypto for end-to-end encryption, and this browser blocks it \u2014 enable JavaScript/secure context, or use the public lobby',
        );
      } else {
        try {
          state.key = await deriveKey(secret);
          state.mode = 'enc';
        } catch {
          state.key = null;
          state.mode = 'plain';
          setBanner('the key in this link is malformed \u2014 messages may not decrypt');
        }
      }
    }

    scrollToBottom();
    updateEncryptionMarker();
    setConn('', 'connecting');
    pollOnce();
  })();

  window.addEventListener('online', () => {
    state.retry = 0;
    schedulePoll(0);
  });

  // Explicit leave: beacon on hide/unload so presence drops immediately.
  // Resuming within the server grace (20s) cancels it via the next poll.
  function sendLeaveBeacon() {
    if (state.closed || !state.sid) return;
    try {
      const body = new Blob([JSON.stringify({ sid: state.sid })], { type: 'application/json' });
      navigator.sendBeacon(`/r/${slug}/leave`, body);
    } catch {
      try {
        navigator.sendBeacon(`/r/${slug}/leave?sid=${encodeURIComponent(state.sid)}`);
      } catch {
        /* beacon unsupported: last-seen thresholds still apply */
      }
    }
  }

  window.addEventListener('pagehide', sendLeaveBeacon);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      // Away, not gone: report vis=0 on the next poll promptly. The beacon
      // leave is reserved for pagehide/unload.
      if (hiddenSince == null) hiddenSince = Date.now();
      schedulePoll(0);
    } else if (document.visibilityState === 'visible') {
      hiddenSince = null;
      const wasStopped = state.hiddenStopped;
      state.hiddenStopped = false;
      state.retry = 0;
      if (wasStopped) {
        // Resync from scratch (same session + nickname), silently.
        state.cursor = 0;
        state.version = -1;
      }
      schedulePoll(0);
    }
  });

  // A tab hidden for 5 minutes stops polling entirely: no background
  // requests, no phantom presence. Returning resumes with a full resync.
  const HIDDEN_STOP_MS =
    Number(window.__UMBRA_HIDDEN_STOP_MS) > 0 ? Number(window.__UMBRA_HIDDEN_STOP_MS) : 5 * 60 * 1000;
  let hiddenSince = document.visibilityState === 'hidden' ? Date.now() : null;
  setInterval(() => {
    if (document.visibilityState !== 'hidden') {
      hiddenSince = null;
      return;
    }
    if (hiddenSince == null) hiddenSince = Date.now();
    if (!state.hiddenStopped && Date.now() - hiddenSince >= HIDDEN_STOP_MS) {
      state.hiddenStopped = true;
      try {
        state.pollAbort?.abort();
      } catch {
        /* ignore */
      }
      clearTimeout(state.pollTimer);
      setConn('down', 'away');
    }
  }, 500);

  } catch (err) {
    // Any synchronous startup failure becomes a visible message, never a
    // blank page.
    showFatal(err);
  }
})();
