(() => {
  'use strict';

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
      const bytes = crypto.getRandomValues(new Uint8Array(16));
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
      if (!window.crypto || !crypto.subtle || !crypto.getRandomValues) return;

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
          if (res.status === 201) slug = candidate;
          else if (res.status !== 409) throw new Error('create failed');
        }
        if (!slug) throw new Error('no slug');

        const secret = b64u(crypto.getRandomValues(new Uint8Array(32)));
        location.href = `/r/${slug}#k=${secret}`;
      } catch {
        if (button) {
          button.disabled = false;
          button.textContent = original;
        }
        toast('could not create a room \u2014 retrying without encryption');
        setTimeout(() => form.submit(), 700);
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

  // --- crypto --------------------------------------------------------------
  function keyFromHash() {
    const match = /[#&](?:k|key)=([A-Za-z0-9_-]+)/.exec(location.hash);
    return match ? match[1] : null;
  }

  async function deriveKey(secret) {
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
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const payload = te.encode(JSON.stringify({ v: 1, t: text }));
    const ct = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: te.encode(slug) },
      key,
      payload,
    );
    return { k: 'aes-gcm', iv: b64u(iv), ct: b64u(new Uint8Array(ct)) };
  }

  async function decryptMessage(key, message) {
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
    article.className = 'msg';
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
    if (message.kind !== 'enc') {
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

    if (message.kind === 'enc') {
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
    if (youEl) youEl.textContent = handle;
    if ($('you')) {
      const dot = $('you').querySelector('.avatar');
      if (dot) dot.className = `avatar dot-${Number(color) || 0}`;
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
      try {
        history.replaceState(null, '', `#k=${secret}`);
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
    return state.ws && state.ws.readyState === WebSocket.OPEN;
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
    const socket = new WebSocket(`${proto}//${location.host}/ws?room=${encodeURIComponent(slug)}`);
    state.ws = socket;

    socket.addEventListener('open', () => {
      state.retry = 0;
      setConn('live', 'live');
    });

    socket.addEventListener('message', (event) => {
      let payload;
      try {
        payload = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!payload || typeof payload !== 'object') return;

      if (payload.type === 'welcome') {
        if (payload.handle) setHandle(payload.handle, payload.color);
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
        setConn('live', 'live');
        return;
      }

      if (payload.type === 'presence') {
        setPresence(payload.n);
        return;
      }

      if (payload.type === 'message' && payload.message) {
        queueAppend(payload.message);
        return;
      }

      if (payload.type === 'error') {
        toast(payload.error === 'slow down' ? 'slow down \u2014 one message at a time' : 'message rejected');
      }
    });

    socket.addEventListener('close', () => {
      setConn('down', 'reconnecting');
      if (state.closed) return;
      state.retry = Math.min(state.retry + 1, 6);
      const delay = Math.min(1000 * 2 ** (state.retry - 1), 15000);
      state.connectTimer = setTimeout(connect, delay);
    });

    socket.addEventListener('error', () => {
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
      toast('encryption failed');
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

  // --- invite links --------------------------------------------------------
  if (inviteBtn) {
    inviteBtn.addEventListener('click', async () => {
      const link = `${location.origin}/r/${slug}${location.hash || ''}`;
      const ok = await copyText(link);
      if (!ok) {
        toast(link);
        return;
      }
      toast(location.hash && state.key ? 'invite link copied' : 'link copied \u2014 no key in this link');
    });
  }

  // --- boot ----------------------------------------------------------------
  (async () => {
    const secret = keyFromHash();
    if (secret) {
      try {
        state.key = await deriveKey(secret);
        state.mode = 'enc';
      } catch {
        state.key = null;
        state.mode = 'plain';
        setBanner('the key in this link is malformed \u2014 messages may not decrypt');
      }
    }

    scrollToBottom();
    updateEncryptionMarker();
    connect();
  })();

  window.addEventListener('online', () => {
    if (!wsOpen()) connect();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !wsOpen()) {
      state.retry = 0;
      connect();
    }
  });
})();
