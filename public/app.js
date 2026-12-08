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
  // One-time moderator link page (form creation with JS off): copy button.
  for (const button of document.querySelectorAll('[data-copy-target]')) {
    button.addEventListener('click', async () => {
      const target = document.getElementById(button.dataset.copyTarget);
      const text = target ? target.textContent.trim() : '';
      if (!text) return;
      const ok = await copyText(text);
      toast(ok ? 'moderator link copied \u2014 bookmark it somewhere private' : text);
    });
  }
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
        let modToken = null;
        for (let attempt = 0; attempt < 4 && !slug; attempt += 1) {
          const candidate = randomSlug();
          const res = await fetch('/api/rooms', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ slug: candidate }),
          });
          if (res.status === 201) {
            slug = candidate;
            try {
              const data = await res.json();
              if (data && typeof data.modToken === 'string') modToken = data.modToken;
            } catch {
              /* token-less fallback: room still works, just unmoderated */
            }
          } else if (res.status !== 409) throw new Error('create failed');
        }
        if (!slug) throw new Error('no slug');

        const secret = b64u(randomBytes(32));
        // Both secrets live only in the fragment. #mod=… makes YOU the
        // moderator of this room; bookmark this exact page. The plain
        // invite link (Copy invite) deliberately excludes it.
        const fragment = modToken ? `#k=${secret}&mod=${modToken}` : `#k=${secret}`;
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
    ws: null,
    retry: 0,
    closed: false,
    historyLoaded: false,
    connectTimer: 0,
    // moderation (all server-verified; defaults are the unprivileged state)
    modToken: null,
    isMod: false,
    sid: null,
    locked: false,
    muted: false,
    members: [],
    modMembers: [],
    // reload persistence (sessionStorage mirror of the fragment secrets)
    roomKey: null,
    savedColor: null,
    nickPending: false,
    presenceVersion: -1,
    replaced: false,
    lastHeard: 0,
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

  // --- moderation helpers ---------------------------------------------------
  function modTokenFromHash() {
    const match = /[#&]mod=([A-Za-z0-9_-]+)/.exec(location.hash);
    return match ? match[1] : null;
  }

  function fillModField() {
    const field = $('modtoken-hidden');
    if (field && state.modToken) field.value = state.modToken;
  }

  // Reload persistence, tab-scoped only (sessionStorage): the moderator
  // token, room key, assigned handle/color and session id survive reloads
  // and reconnects in this tab, but are gone when the tab closes. They are
  // never sent anywhere except: the mod token in the WS auth message, and
  // handle/color/sid as WS query params (no secrets in any URL).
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
          mod: state.modToken || undefined,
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

  function refreshModUi() {
    if (modTools) modTools.hidden = !state.isMod;
    if (modBadgeSlot) modBadgeSlot.hidden = !state.isMod;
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

  function sendSetNick(nick) {
    if (!sendOnSocket({ type: 'set-nick', nick })) {
      toast('reconnecting \u2014 nickname not saved yet');
    }
  }

  // --- crypto --------------------------------------------------------------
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
      metaParts.push(createModBadge());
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
    if (state.isMod && message.kind !== 'removed') addDeleteButton(article);
    inner.append(article);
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
        state.historyLoaded = true;
        scrollToBottom();
      })
      .catch(() => {});
    return renderChain;
  }

  function queueAppend(message) {
    if (!message || !message.id || state.seen.has(message.id)) return;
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
  function setPresence(n) {
    if (presenceEl && Number.isFinite(Number(n))) presenceEl.textContent = String(Number(n));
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
      chip.className = member.mod ? 'member-chip is-mod' : 'member-chip';

      const dot = document.createElement('span');
      dot.className = `avatar dot-${Number(member.color) || 0}`;
      dot.setAttribute('aria-hidden', 'true');

      const name = document.createElement('span');
      name.className = 'member-handle';
      name.textContent = String(member.handle || 'unknown');

      chip.append(dot, name);
      if (member.mod) chip.append(createModBadge());

      if (state.isMod && member.handle !== state.handle) {
        const detail = state.modMembers.find((m) => m.handle === member.handle);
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
      // A pasted moderator link also upgrades this tab to moderator.
      const pastedMod = /[#&]mod=([A-Za-z0-9_-]+)/.exec(secret);
      if (pastedMod) {
        state.modToken = pastedMod[1];
        fillModField();
        saveStoredSession();
        if (wsOpen()) sendOnSocket({ type: 'auth-mod', token: state.modToken });
      }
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
        const fragment = state.modToken ? `#k=${secret}&mod=${state.modToken}` : `#k=${secret}`;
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

  // --- websocket -----------------------------------------------------------
  function wsOpen() {
    try {
      return !!state.ws && state.ws.readyState === WebSocket.OPEN;
    } catch {
      return false;
    }
  }

  function sendOnSocket(payload) {
    if (!wsOpen()) return false;
    try {
      state.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function connect() {
    if (state.closed) return;
    clearTimeout(state.connectTimer);
    setConn('', 'connecting');

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    // Reconnecting with our server-issued session id keeps bans enforceable
    // (a banned sid is turned away) without ever involving an IP address.
    const sidQs = state.sid ? `&sid=${encodeURIComponent(state.sid)}` : '';
    // Presenting our assigned handle keeps the same identity across
    // reloads/reconnects; the server honors it only if still free.
    // Neither param carries a secret — the mod token travels only in the
    // WS auth message body. In the lobby we present our stored nickname
    // the same way (?nick=) and the server reports nickStatus back.
    const handleQs = isLobby
      ? state.handle
        ? `&nick=${encodeURIComponent(state.handle)}&c=${Number(state.savedColor) || 0}`
        : ''
      : state.handle
        ? `&h=${encodeURIComponent(state.handle)}&c=${Number(state.savedColor) || 0}`
        : '';
    if (typeof WebSocket === 'undefined') {
      // No WebSocket at all: the server-rendered form still works (lobby /
      // no-JS), so say what's happening instead of failing silently.
      setConn('down', 'no websocket \u2014 using form fallback');
      return;
    }

    let socket;
    try {
      socket = new WebSocket(
        `${proto}//${location.host}/ws?room=${encodeURIComponent(slug)}${sidQs}${handleQs}`,
      );
    } catch {
      // Constructor can throw (e.g. CSP blocking the connection). Show it
      // and retry with backoff rather than blanking.
      setConn('down', 'reconnecting');
      state.retry = Math.min(state.retry + 1, 6);
      state.connectTimer = setTimeout(connect, Math.min(1000 * 2 ** (state.retry - 1), 15000));
      return;
    }
    state.ws = socket;

    // A handshake that hangs (slow Tor circuit, dropped connection) must
    // not sit silent on "connecting": surface it and retry via close.
    const openTimer = setTimeout(() => {
      if (state.ws === socket && socket.readyState === WebSocket.CONNECTING) {
        setConn('down', 'reconnecting');
        try {
          socket.close();
        } catch {
          /* ignore */
        }
      }
    }, 20_000);

    socket.addEventListener('open', () => {
      clearTimeout(openTimer);
      state.retry = 0;
      state.lastHeard = Date.now();
      setConn('live', 'connected');
      // Verify moderator rights server-side; the token goes nowhere else.
      if (state.modToken) {
        sendOnSocket({ type: 'auth-mod', token: state.modToken });
      }
    });

    socket.addEventListener('message', (event) => {
      state.lastHeard = Date.now();
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!payload || typeof payload !== 'object') return;

      if (payload.type === 'replaced') {
        // Another tab took over this session id.
        state.replaced = true;
        setConn('down', 'opened elsewhere');
        setBanner('this room is now open in another tab \u2014 this tab is disconnected');
        return;
      }

      if (payload.type === 'welcome') {
        if (payload.handle) setHandle(payload.handle, payload.color);
        if (isLobby && payload.nickStatus) {
          if (
            payload.nickStatus === 'ok' ||
            payload.nickStatus === 'random' ||
            payload.nickStatus === 'resumed'
          ) {
            // 'random' = server assigned us a nickname on first join,
            // 'resumed' = a reconnect kept our own nickname. Both are our
            // joined identity (already in everyone's presence list, stored
            // by setHandle) — auto-confirm them; the gate is only for
            // rejected nicknames.
            state.nickPending = false;
            hideNickGate();
          } else {
            state.nickPending = true;
            showNickGate(payload.nickStatus);
            updateComposerState();
          }
        }
        if (Number.isFinite(Number(payload.presenceVersion))) {
          state.presenceVersion = Number(payload.presenceVersion);
        }
        if (payload.sid) {
          state.sid = payload.sid;
          saveStoredSession();
        }
        state.locked = payload.locked === true;
        setLockedPill(state.locked);
        setNotice(typeof payload.notice === 'string' ? payload.notice : '');
        if (Array.isArray(payload.members)) {
          state.members = payload.members;
          renderMembers();
        }
        setPresence(payload.presence);
        if (Array.isArray(payload.messages)) {
          if (!state.historyLoaded) {
            const encrypted = payload.messages.some((m) => m.kind === 'enc');
            if (encrypted && !state.key) {
              state.missingKey = true;
              renderHistory(payload.messages).then(() => {
                updateEncryptionMarker();
                lockRoom('this room is encrypted \u2014 paste the key from the invite link to read and write');
              });
            } else {
              renderHistory(payload.messages).then(updateEncryptionMarker);
            }
          } else {
            for (const message of payload.messages) queueAppend(message);
          }
        }
        state.retry = 0;
        setConn('live', 'connected');
        return;
      }

      if (payload.type === 'presence') {
        // Idempotent presence: drop out-of-order/older versions.
        const version = Number(payload.v);
        if (Number.isFinite(version)) {
          if (version <= state.presenceVersion) return;
          state.presenceVersion = version;
        }
        setPresence(payload.n);
        if (Array.isArray(payload.members)) {
          state.members = payload.members;
          renderMembers();
        }
        return;
      }

      if (payload.type === 'nick-ok') {
        state.nickPending = false;
        hideNickGate();
        setHandle(payload.handle, payload.color);
        updateComposerState();
        return;
      }

      if (payload.type === 'nick-error') {
        const error = payload.error || 'invalid';
        if (isLobby) {
          state.nickPending = true;
          showNickGate(error);
          updateComposerState();
        } else toast(nickErrorText(error));
        if (nickInput) nickInput.value = state.handle;
        return;
      }

      if (payload.type === 'mod-ok') {
        state.isMod = true;
        if (Array.isArray(payload.members)) state.modMembers = payload.members;
        refreshModUi();
        renderMembers();
        updateComposerState();
        setBanner(
          'moderator \u2014 bookmark this page: the #mod= link in your address bar is your only moderator key',
        );
        return;
      }

      if (payload.type === 'mod-denied') {
        state.isMod = false;
        refreshModUi();
        setBanner('moderator token was not accepted for this room');
        return;
      }

      if (payload.type === 'mod-members') {
        if (Array.isArray(payload.members)) state.modMembers = payload.members;
        renderMembers();
        return;
      }

      if (payload.type === 'deleted' && payload.message) {
        const index = state.messages.findIndex((m) => m.id === payload.message.id);
        if (index >= 0) state.messages[index] = payload.message;
        renderHistory(state.messages.slice());
        return;
      }

      if (payload.type === 'cleared') {
        state.messages = [];
        renderHistory([]);
        return;
      }

      if (payload.type === 'locked') {
        state.locked = payload.locked === true;
        setLockedPill(state.locked);
        refreshModUi();
        updateComposerState();
        if (state.locked && !state.isMod) {
          setBanner('room locked by moderator \u2014 only the moderator can post');
        } else if (!state.locked && banner && banner.textContent.startsWith('room locked')) {
          setBanner('');
        }
        return;
      }

      if (payload.type === 'notice') {
        setNotice(typeof payload.notice === 'string' ? payload.notice : '');
        return;
      }

      if (payload.type === 'muted') {
        state.muted = payload.muted === true;
        updateComposerState();
        setBanner(state.muted ? 'you are muted by the moderator' : '');
        return;
      }

      if (payload.type === 'kicked') {
        state.closed = true;
        setBanner('you were removed by the moderator');
        return;
      }

      if (payload.type === 'banned') {
        state.closed = true;
        setBanner('you are banned from this room');
        return;
      }

      if (payload.type === 'room-closed') {
        state.closed = true;
        setBanner('room closed by moderator');
        return;
      }

      if (payload.type === 'message' && payload.message) {
        queueAppend(payload.message);
        return;
      }

      if (payload.type === 'error') {
        const messages = {
          'slow down': 'slow down \u2014 one message at a time',
          muted: 'you are muted by the moderator',
          'room locked': 'room locked \u2014 only the moderator can post',
          forbidden: 'moderator action rejected',
        };
        toast(messages[payload.error] || 'message rejected');
      }
    });

    socket.addEventListener('close', (event) => {
      // Stale socket (already replaced by a newer connection): ignore.
      if (state.ws !== socket) return;
      state.ws = null;

      // Same session id opened in another tab: that tab took over, this one
      // stops (no reconnect loop).
      if (state.replaced || (event && event.code === 4001)) {
        state.closed = true;
        setConn('down', 'opened elsewhere');
        setBanner('this room is now open in another tab \u2014 this tab is disconnected');
        return;
      }
      // Moderator removals are final for this tab: no auto-reconnect loop.
      if (event && event.code === 1008) {
        state.closed = true;
        setConn('down', 'removed');
        if (banner && banner.hidden) {
          setBanner(event.reason || 'removed by moderator');
        }
        return;
      }
      setConn('down', 'reconnecting');
      if (state.closed) return;
      state.retry = Math.min(state.retry + 1, 6);
      // Exponential backoff with jitter (50–100%) so a Tor outage doesn't
      // make every client reconnect in lockstep.
      const base = Math.min(1000 * 2 ** (state.retry - 1), 15000);
      const delay = Math.round(base * (0.5 + Math.random() * 0.5));
      state.connectTimer = setTimeout(connect, delay);
    });

    socket.addEventListener('error', () => {
      setConn('down', 'reconnecting');
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    });
  }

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
    if (!sendOnSocket({ type: 'send', m: envelope })) {
      toast('reconnecting \u2014 your message was not sent');
      return;
    }
    input.value = '';
    resizeInput();
    updateCount();
  }

  function sendPlain(text) {
    if (!sendOnSocket({ type: 'send', m: { p: text } })) return false;
    input.value = '';
    resizeInput();
    updateCount();
    return true;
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
      if (state.mode === 'locked') {
        event.preventDefault();
        if (unlockBox) unlockBox.hidden = false;
        return;
      }
      if (state.muted) {
        event.preventDefault();
        toast('you are muted by the moderator');
        return;
      }
      if (state.locked && !state.isMod) {
        event.preventDefault();
        toast('room locked \u2014 only the moderator can post');
        return;
      }

      const text = input.value.trim();
      if (!text) {
        event.preventDefault();
        return;
      }

      if (state.mode === 'enc') {
        event.preventDefault();
        sendEncrypted(text);
        return;
      }

      // plaintext: use the socket when we can, otherwise let the form POST work
      if (wsOpen()) {
        event.preventDefault();
        sendPlain(text);
      }
    });

    updateCount();
    resizeInput();
    setTimeout(() => input.focus({ preventScroll: true }), 80);
  }

  // --- moderator toolbar + inline actions -----------------------------------
  function sendMod(payload) {
    if (!sendOnSocket(payload)) toast('reconnecting \u2014 moderator action not sent');
  }

  // Lobby nickname gate + composer nickname controls.
  $('nick-gate-join')?.addEventListener('click', () => {
    sendSetNick(nickGateInput ? nickGateInput.value.trim() : '');
  });
  $('nick-gate-random')?.addEventListener('click', () => sendSetNick(''));
  nickGateInput?.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      sendSetNick(nickGateInput.value.trim());
    }
  });
  $('nick-random')?.addEventListener('click', () => sendSetNick(''));
  nickInput?.addEventListener('change', () => {
    const value = nickInput.value.trim();
    if (value && value !== state.handle) sendSetNick(value);
  });

  modLockBtn?.addEventListener('click', () => {
    sendMod({ type: 'mod-lock', locked: !state.locked });
  });

  $('mod-clear')?.addEventListener('click', () => {
    if (window.confirm('Delete all messages in this room?')) {
      sendMod({ type: 'mod-clear' });
    }
  });

  $('mod-close')?.addEventListener('click', () => {
    if (window.confirm('Close this room for everyone? This cannot be undone.')) {
      sendMod({ type: 'mod-close' });
    }
  });

  $('mod-notice-form')?.addEventListener('submit', (event) => {
    event.preventDefault();
    const noticeInput = $('mod-notice-input');
    sendMod({ type: 'mod-notice', text: noticeInput ? noticeInput.value : '' });
  });

  inner?.addEventListener('click', (event) => {
    const button = event.target.closest ? event.target.closest('.msg-delete') : null;
    if (!button) return;
    sendMod({ type: 'mod-delete', id: button.dataset.id || '' });
  });

  membersEl?.addEventListener('click', (event) => {
    const button = event.target.closest ? event.target.closest('button[data-action]') : null;
    if (!button) return;
    const typeByAction = {
      kick: 'mod-kick',
      ban: 'mod-ban',
      mute: 'mod-mute',
    };
    const type = typeByAction[button.dataset.action];
    if (!type) return;
    const payload = { type };
    if (button.dataset.sid) payload.sid = button.dataset.sid;
    if (button.dataset.handle) payload.handle = button.dataset.handle;
    sendMod(payload);
  });

  // --- invite links --------------------------------------------------------
  if (inviteBtn) {
    inviteBtn.addEventListener('click', async () => {
      // The room key is part of an invite; the moderator token never is.
      const roomKey = keyFromHash();
      const fragment = roomKey ? `#k=${roomKey}` : '';
      const link = `${location.origin}/r/${slug}${fragment}`;
      const ok = await copyText(link);
      if (!ok) {
        toast(link);
        return;
      }
      if (state.modToken) {
        toast('invite link copied \u2014 moderator key excluded');
      } else {
        toast(roomKey && state.key ? 'invite link copied' : 'link copied \u2014 no key in this link');
      }
    });
  }

  // --- app-level keepalive + silence watchdog --------------------------------
  // Tor can half-open a socket: TCP stays "open" but nothing arrives again.
  // We ping the app every 20s and, if nothing at all is heard for 45s, drop
  // the socket and reconnect instead of sitting silently dead.
  setInterval(() => {
    if (!wsOpen()) {
      state.lastHeard = Date.now();
      return;
    }
    if (Date.now() - state.lastHeard > 45_000) {
      const socket = state.ws;
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      // If even the close event is swallowed, force a fresh connection.
      setTimeout(() => {
        if (state.ws === socket) {
          state.ws = null;
          state.retry = 0;
          connect();
        }
      }, 2000);
      return;
    }
    sendOnSocket({ type: 'keepalive' });
  }, 20_000);

  // --- boot ----------------------------------------------------------------
  (async () => {
    // Fragment wins; otherwise restore this tab's earlier session (survives
    // reloads and sidebar navigation back to this room, dies with the tab).
    const stored = loadStoredSession();
    state.modToken = modTokenFromHash() || (stored && stored.mod) || null;
    state.roomKey = keyFromHash() || (stored && stored.key) || null;
    if (stored && typeof stored.handle === 'string') {
      state.handle = stored.handle;
      state.savedColor = Number.isInteger(stored.color) ? stored.color : null;
    }
    if (stored && typeof stored.sid === 'string') {
      state.sid = stored.sid;
    }
    // Session id belongs to the CLIENT: generated once per tab and kept in
    // sessionStorage (memory fallback if storage is blocked). It is the key
    // for presence, nickname ownership and reconnect-replaces-old-socket.
    if (!state.sid) {
      state.sid = b64u(randomBytes(18));
    }
    fillModField();
    saveStoredSession();
    // The lobby is plaintext-only: never derive/send ciphertext there.
    const secret = isLobby ? null : state.roomKey;
    if (secret) {
      if (!hasWebCrypto()) {
        // Private rooms need WebCrypto; say so clearly instead of failing
        // silently. (The lobby never needs it.)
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
    connect();
  })();

  window.addEventListener('online', () => {
    state.retry = 0;
    if (!wsOpen()) connect();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !wsOpen()) {
      state.retry = 0;
      connect();
    }
  });
  } catch (err) {
    // Any synchronous startup failure becomes a visible message, never a
    // blank page.
    showFatal(err);
  }
})();
