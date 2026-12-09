// Dead-drop client: create (encrypt) and reveal (fetch-once + decrypt).
// Plaintext and keys never leave the browser except as ciphertext + IV.
// No cookies are used or needed (credentials: 'omit' on every fetch).
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const te = new TextEncoder();
  const td = new TextDecoder();
  const AAD = te.encode('umbra-dead-drop-v1');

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

  function hasWebCrypto() {
    try {
      return !!(window.crypto && window.crypto.subtle && window.isSecureContext !== false);
    } catch {
      return false;
    }
  }

  function randomBytes(n) {
    const out = new Uint8Array(n);
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      window.crypto.getRandomValues(out);
      return out;
    }
    for (let i = 0; i < n; i += 1) out[i] = Math.floor(Math.random() * 256);
    return out;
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
      area.style.position = 'fixed';
      area.style.top = '-1000px';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function showError(el, text) {
    if (!el) return;
    el.hidden = !text;
    el.textContent = text || '';
  }

  for (const button of document.querySelectorAll('[data-copy-target]')) {
    button.addEventListener('click', async () => {
      const target = document.getElementById(button.dataset.copyTarget);
      if (!target) return;
      const text = 'value' in target ? target.value : target.textContent;
      const ok = await copyText(text);
      button.textContent = ok ? 'Copied' : text;
      if (ok) setTimeout(() => { button.textContent = 'Copy'; }, 1600);
    });
  }

  // ---- create -------------------------------------------------------------
  const createForm = $('drop-form');
  if (createForm) {
    const textEl = $('drop-text');
    const ttlEl = $('drop-ttl');
    const countEl = $('drop-count');
    const errorEl = $('drop-error');
    const resultEl = $('drop-result');

    // The server renders controls disabled when the no-JS path is off; with
    // JavaScript running we are on the encrypted path, so enable them.
    for (const el of [textEl, ttlEl, $('create-drop')]) {
      if (el) el.disabled = false;
    }

    const updateCount = () => {
      if (countEl && textEl) countEl.textContent = `${textEl.value.length} / 5000`;
    };
    textEl?.addEventListener('input', updateCount);
    updateCount();

    createForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      showError(errorEl, '');

      if (!hasWebCrypto()) {
        showError(errorEl, 'WebCrypto is unavailable in this browser, so an encrypted drop cannot be created. Nothing was sent.');
        return;
      }

      const text = textEl ? textEl.value : '';
      const ttlSec = ttlEl ? Number(ttlEl.value) : 86400;
      const bytes = te.encode(text);
      if (!text) {
        showError(errorEl, 'Write a note first.');
        return;
      }
      if (bytes.length > 8176) {
        showError(errorEl, 'Note is too large for a drop (max 5,000 characters).');
        return;
      }

      try {
        const keyRaw = randomBytes(32);
        const key = await window.crypto.subtle.importKey('raw', keyRaw, 'AES-GCM', false, ['encrypt']);
        const iv = randomBytes(12);
        const ct = await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: AAD }, key, bytes);
        const res = await fetch('/drop', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'omit',
          body: JSON.stringify({ ct: b64u(new Uint8Array(ct)), iv: b64u(iv), ttlSec }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok || !data.id || !data.receipt) {
          showError(errorEl, data.error === 'busy, try later' ? 'busy, try later' : 'could not create the drop');
          return;
        }

        const readLink = `${location.origin}/d/${data.id}#k=${b64u(keyRaw)}`;
        const receiptLink = `${location.origin}/d/${data.id}/status/${data.receipt}`;
        const readInput = $('read-link');
        const receiptInput = $('receipt-link');
        if (readInput) readInput.value = readLink;
        if (receiptInput) receiptInput.value = receiptLink;
        if (resultEl) resultEl.hidden = false;
        if (textEl) textEl.value = '';
        updateCount();
        resultEl?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } catch {
        showError(errorEl, 'could not create the drop');
      }
    });
  }

  // ---- reveal -------------------------------------------------------------
  const revealForm = $('reveal-form');
  if (revealForm) {
    const errorEl = $('drop-error');
    const resultEl = $('drop-result');
    const revealedEl = $('revealed-text');
    const clearedEl = $('drop-cleared');
    let hideTimer = 0;

    function clearPlaintext() {
      if (revealedEl) revealedEl.value = '';
      if (clearedEl) clearedEl.hidden = false;
    }

    document.addEventListener('visibilitychange', () => {
      clearTimeout(hideTimer);
      if (document.visibilityState === 'hidden' && revealedEl && revealedEl.value) {
        hideTimer = setTimeout(clearPlaintext, 60_000);
      }
    });
    window.addEventListener('pagehide', () => {
      if (revealedEl) revealedEl.value = '';
    });

    revealForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      showError(errorEl, '');

      const match = /[#&](?:k|key)=([A-Za-z0-9_-]+)/.exec(location.hash);
      if (!match) {
        showError(errorEl, 'This link is missing its key. Nothing was read or destroyed.');
        return;
      }
      if (!hasWebCrypto()) {
        showError(errorEl, 'WebCrypto is unavailable in this browser, so this note cannot be decrypted. Nothing was read or destroyed.');
        return;
      }

      let keyRaw;
      try {
        keyRaw = unb64u(match[1]);
      } catch {
        showError(errorEl, 'This link carries a malformed key. Nothing was read or destroyed.');
        return;
      }
      if (keyRaw.length !== 32) {
        showError(errorEl, 'This link carries a malformed key. Nothing was read or destroyed.');
        return;
      }

      const id = location.pathname.split('/')[2];
      try {
        const res = await fetch(`/d/${encodeURIComponent(id)}/reveal`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'omit',
          body: JSON.stringify({}),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          showError(errorEl, data.error === 'busy, try later' ? 'busy, try later' : 'This note was already read or has expired');
          return;
        }

        let text;
        if (data.kind === 'plain') {
          text = String(data.text || '');
        } else {
          const key = await window.crypto.subtle.importKey('raw', keyRaw, 'AES-GCM', false, ['decrypt']);
          const plain = await window.crypto.subtle.decrypt(
            { name: 'AES-GCM', iv: unb64u(data.iv), additionalData: AAD },
            key,
            unb64u(data.ct),
          );
          text = td.decode(plain);
        }

        if (revealedEl) revealedEl.value = text;
        if (resultEl) resultEl.hidden = false;
        clearTimeout(hideTimer);
      } catch {
        showError(errorEl, 'could not decrypt this note with the key in the link');
      }
    });
  }
})();
