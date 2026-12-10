// Umbra Control dashboard (vanilla JS). Talks only to the loopback
// supervisor on this origin; every mutation carries the CSRF token.
(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const PERSONAS = ['random', 'chatty', 'lurker', 'idler', 'tab-hider', 'flaky', 'leaver', 'name-squatter'];

  let csrfToken = '';
  let sessionCount = 3;
  const localEnabled = [true, true, true, false, false];
  const localPersonas = ['random', 'random', 'random', 'random', 'random'];
  let lastRunnerRunning = false;
  let logsSource = 'app';

  async function api(path, { method = 'GET', body = null, csrf = null } = {}) {
    const headers = {};
    if (body !== null) headers['content-type'] = 'application/json';
    if (csrf) headers['x-csrf-token'] = csrf;
    const res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers,
      body: body === null ? undefined : JSON.stringify(body),
    });
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    return { status: res.status, data };
  }

  function showLogin(errorText) {
    $('dash-view').hidden = true;
    $('login-view').hidden = false;
    if (errorText) {
      const el = $('login-error');
      el.hidden = false;
      el.textContent = errorText;
    }
    $('login-password')?.focus();
  }

  function showDash() {
    $('login-view').hidden = true;
    $('dash-view').hidden = false;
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

  function fmtUptime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = s % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
  }

  function setPill(pillEl, textEl, state, label) {
    if (!pillEl || !textEl) return;
    pillEl.classList.remove('is-online', 'is-error');
    let spinner = pillEl.querySelector('.spinner');
    const dot = pillEl.querySelector('.state-dot');
    if (state === 'starting' || state === 'stopping') {
      if (!spinner) {
        spinner = document.createElement('span');
        spinner.className = 'spinner';
        spinner.setAttribute('aria-hidden', 'true');
        pillEl.prepend(spinner);
      }
      if (dot) dot.hidden = true;
    } else {
      spinner?.remove();
      if (dot) dot.hidden = false;
    }
    if (state === 'online') pillEl.classList.add('is-online');
    if (state === 'error') pillEl.classList.add('is-error');
    textEl.textContent = label;
  }

  function buildSessionRows() {
    const wrap = $('session-rows');
    wrap.replaceChildren();
    for (let i = 0; i < 5; i += 1) {
      const row = document.createElement('div');
      row.className = 'session-row';
      row.id = `session-row-${i}`;
      row.hidden = i >= sessionCount;

      const label = document.createElement('span');
      label.className = 'row-label';
      label.textContent = `Session ${i + 1}`;

      const select = document.createElement('select');
      select.className = 'input';
      select.id = `persona-${i}`;
      select.setAttribute('aria-label', `Persona for session ${i + 1}`);
      for (const p of PERSONAS) {
        const opt = document.createElement('option');
        opt.value = p;
        opt.textContent = p;
        select.append(opt);
      }
      select.value = localPersonas[i];
      select.addEventListener('change', async () => {
        localPersonas[i] = select.value;
        if (lastRunnerRunning) {
          await api('/api/runner/session', {
            method: 'POST',
            csrf: csrfToken,
            body: { id: `s${i}`, action: 'set-persona', persona: select.value },
          });
          refreshState();
        }
      });

      const sw = document.createElement('span');
      sw.className = 'switch';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.className = 'session-switch';
      input.dataset.index = String(i);
      input.setAttribute('role', 'switch');
      input.setAttribute('aria-label', `Session ${i + 1} open`);
      input.checked = localEnabled[i];
      input.addEventListener('change', async () => {
        localEnabled[i] = input.checked;
        row.classList.toggle('is-off', !input.checked);
        if (lastRunnerRunning) {
          await api('/api/runner/session', {
            method: 'POST',
            csrf: csrfToken,
            body: {
              id: `s${i}`,
              action: input.checked ? 'open' : 'close',
              persona: localPersonas[i],
            },
          });
          refreshState();
        }
      });
      const track = document.createElement('span');
      track.className = 'switch-track';
      track.setAttribute('aria-hidden', 'true');
      sw.append(input, track);
      row.append(label, select, sw);
      wrap.append(row);
    }
  }

  function applyState(state) {
    if (!state || state.ok === false) return;
    if (state.csrfToken) csrfToken = state.csrfToken;

    const server = state.server || {};
    const stateLabel =
      { stopped: 'Stopped', starting: 'Starting', online: 'Online', stopping: 'Stopping', error: 'Error' }[
        server.state
      ] || 'Stopped';
    setPill($('runner-state')?.parentElement, $('server-state-text'), server.state, stateLabel);
    // The pill element above is the runner pill; fix server pill separately:
    const serverPill = $('server-state');
    if (serverPill) {
      serverPill.classList.remove('is-online', 'is-error');
      if (server.state === 'online') serverPill.classList.add('is-online');
      if (server.state === 'error') serverPill.classList.add('is-error');
      let spinner = serverPill.querySelector('.spinner');
      const dot = serverPill.querySelector('.state-dot');
      if (server.state === 'starting' || server.state === 'stopping') {
        if (!spinner) {
          spinner = document.createElement('span');
          spinner.className = 'spinner';
          spinner.setAttribute('aria-hidden', 'true');
          serverPill.prepend(spinner);
        }
        if (dot) dot.hidden = true;
      } else {
        spinner?.remove();
        if (dot) dot.hidden = false;
      }
    }

    const power = $('power-switch');
    if (power) {
      // Terminal states always re-sync the switch (even while it has focus),
      // so a failed start drops back to OFF and can be retried immediately.
      if (
        document.activeElement !== power ||
        server.state === 'stopped' ||
        server.state === 'error' ||
        (!server.error && server.state === 'online')
      ) {
        power.checked = server.state === 'online' || server.state === 'starting';
      }
      power.disabled = server.state === 'starting' || server.state === 'stopping';
    }
    $('restart-btn').disabled = !(server.state === 'online' || server.state === 'error');
    $('open-umbra-btn').disabled = !server.onion;
    $('stop-note').hidden = !power?.checked;
    const errEl = $('server-error');
    errEl.hidden = !server.error;
    errEl.textContent = server.error || '';
    const linesEl = $('server-error-lines');
    if (linesEl) {
      const detail = (server.errorLines || []).join('\n');
      linesEl.hidden = !detail;
      linesEl.textContent = detail;
    }
    const tor = server.tor || {};
    const torEl = $('tor-status');
    if (torEl) {
      torEl.textContent =
        !tor.running && !tor.ready
          ? 'Not running'
          : tor.ready
            ? 'Ready'
            : tor.bootstrapPercent != null
              ? `Connecting… ${tor.bootstrapPercent}%`
              : 'Connecting…';
    }
    const cleanupBtn = $('cleanup-retry-btn');
    if (cleanupBtn) cleanupBtn.hidden = server.state !== 'error';
    $('onion-address').textContent = server.onion || '—';
    $('uptime').textContent = fmtUptime(server.uptimeSec);
    const away = Number(server.presentAway) || 0;
    $('present-count').textContent = `${Number(server.presentHere) || 0} here${away > 0 ? ` · +${away} away` : ''}`;

    const settings = state.settings || {};
    for (const [id, key] of [
      ['setting-auto-restart', 'autoRestart'],
      ['setting-keep-awake', 'keepAwake'],
      ['setting-auto-start', 'autoStartUmbra'],
    ]) {
      const el = $(id);
      if (el && document.activeElement !== el) el.checked = settings[key] === true;
    }

    const runner = state.runner || {};
    lastRunnerRunning = runner.running === true;
    setPill($('runner-state'), $('runner-state-text'), runner.running ? 'online' : '', runner.running ? 'Running' : 'Not running');
    $('start-test-btn').hidden = runner.running;
    $('stop-test-btn').hidden = !runner.running;
    const online = server.state === 'online';
    $('start-test-btn').disabled = !online || runner.running;
    // Every test control stays disabled until Umbra is fully Online (app
    // healthy AND Tor bootstrapped), then enables immediately.
    for (const id of ['duration-select', 'scenario-select', 'sessions-minus', 'sessions-plus']) {
      const el = $(id);
      if (el) el.disabled = !online;
    }
    document.querySelectorAll('#session-rows select, #session-rows input').forEach((el) => {
      el.disabled = !online;
    });
    $('runner-hint').textContent = online
      ? runner.running
        ? 'Flip a session switch to open or close it live.'
        : 'Pick sessions and personas, then start. Tests run through Tor to your own onion address.'
      : server.state === 'starting'
        ? 'Umbra is not online yet — Tor is still connecting. Tests unlock as soon as it is ready.'
        : server.state === 'error'
          ? 'Umbra is not online, so tests cannot run. Fix the server above (or tap “Clean up and retry”), then try again.'
          : 'Start Umbra first to run a test. Tests run through Tor, so they unlock when it is Online.';

    // Session rows reflect live runner sessions.
    const liveById = new Map((runner.sessions || []).map((s) => [s.id, s]));
    for (let i = 0; i < 5; i += 1) {
      const row = $(`session-row-${i}`);
      const select = $(`persona-${i}`);
      const input = row?.querySelector('.session-switch');
      const live = liveById.get(`s${i}`);
      if (live && select && document.activeElement !== select) {
        select.value = live.persona || select.value;
      }
      if (input && document.activeElement !== input) {
        input.checked = runner.running ? Boolean(live) : localEnabled[i];
      }
      row?.classList.toggle('is-off', !(runner.running ? Boolean(live) : localEnabled[i]));
    }

    // Live table.
    const liveWrap = $('live-wrap');
    const liveBody = $('live-body');
    liveWrap.hidden = !(runner.sessions || []).length;
    liveBody.replaceChildren();
    for (const s of runner.sessions || []) {
      const tr = document.createElement('tr');
      const cells = [
        `${s.persona || '?'} · ${s.nick || s.id || ''}`,
        s.lastState || '—',
        s.lastLatencyMs == null ? '—' : `${s.lastLatencyMs} ms`,
        String(s.errors ?? 0),
        String(s.seen ?? 0),
      ];
      for (const text of cells) {
        const td = document.createElement('td');
        td.textContent = text;
        tr.append(td);
      }
      liveBody.append(tr);
    }

    // Consistency banner (first disagreement).
    const banner = $('runner-banner');
    const first = (runner.disagreements || [])[0];
    if (first) {
      banner.hidden = false;
      const at = first.at ? new Date(first.at).toLocaleTimeString() : '';
      banner.textContent = `Consistency problem ${at}: ${first.detail || first.message || ''}`.trim();
    } else {
      banner.hidden = true;
      banner.textContent = '';
    }

    // Summary after a run.
    const box = $('summary-box');
    if (runner.summary) {
      box.hidden = false;
      const sum = runner.summary;
      const lines = ['<h3>Summary</h3>'];
      for (const [modeName, m] of Object.entries(sum.latenciesByMode || {})) {
        lines.push(
          `${modeName}: p50 ${m.p50} ms · p95 ${m.p95} ms · max ${m.max} ms · errors ${m.errors}`,
        );
      }
      const d = sum.messageDelivery || {};
      lines.push(`presence disagreements: ${sum.presenceDisagreements ?? 0}`);
      if (d.expected) lines.push(`message delivery: ${d.delivered}/${d.expected} (${Math.round((d.rate || 0) * 100)}%)`);
      lines.push(`slowest propagation: ${sum.longestMessageDelayMs ?? d.longestDelayMs ?? 0} ms`);
      box.innerHTML = lines.join('<br>');
    } else {
      box.hidden = true;
      box.textContent = '';
    }

    const logLines = state.logs?.[logsSource] || [];
    const logsEl = $('logs');
    if (logsEl) logsEl.textContent = logLines.length ? logLines.join('\n') : 'No logs yet.';
  }

  async function refreshState() {
    try {
      const { status, data } = await api('/api/state');
      if (status === 401) {
        showLogin();
        return;
      }
      if (status === 200) {
        $('disconnected').hidden = true;
        showDash();
        applyState(data);
      }
    } catch {
      $('disconnected').hidden = false;
    }
  }

  let events = null;
  let eventsTimer = 0;
  function connectEvents() {
    try {
      events?.close();
    } catch {
      /* ignore */
    }
    try {
      events = new EventSource('/api/events');
    } catch {
      return;
    }
    events.onmessage = (event) => {
      $('disconnected').hidden = true;
      try {
        applyState(JSON.parse(event.data));
      } catch {
        /* ignore malformed frames */
      }
    };
    events.onerror = () => {
      $('disconnected').hidden = false;
      clearInterval(eventsTimer);
      eventsTimer = setInterval(() => {
        refreshState();
      }, 4000);
    };
  }

  async function post(path, body = {}) {
    const { status, data } = await api(path, { method: 'POST', csrf: csrfToken, body });
    if (status === 401) showLogin();
    return { status, data };
  }

  async function init() {
    buildSessionRows();
    const { status, data } = await api('/api/state');
    if (status === 401) {
      showLogin();
      return;
    }
    if (status === 200) {
      showDash();
      applyState(data);
      connectEvents();
    }
  }

  $('login-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const password = $('login-password').value;
    $('login-password').value = '';
    // Login needs an Origin header (the browser sends one automatically);
    // no CSRF token exists yet. A fetch from this page always sends it.
    let res;
    try {
      res = await fetch('/api/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password }),
      });
    } catch {
      const el = $('login-error');
      el.hidden = false;
      el.textContent = 'dashboard disconnected';
      return;
    }
    let data = {};
    try { data = await res.json(); } catch { /* ignore */ }
    if (res.ok && data.ok) {
      csrfToken = data.csrfToken || csrfToken;
      showDash();
      await refreshState();
      connectEvents();
      return;
    }
    const el = $('login-error');
    el.hidden = false;
    el.textContent =
      data.error === 'too many attempts, try later'
        ? 'too many attempts, try later'
        : data.error === 'dashboard not configured'
          ? 'dashboard not configured — run scripts/set-dashboard-password.sh'
          : 'wrong password';
  });

  $('logout-btn')?.addEventListener('click', async () => {
    await post('/api/logout');
    csrfToken = '';
    try { events?.close(); } catch { /* ignore */ }
    showLogin();
  });

  $('power-switch')?.addEventListener('change', async (event) => {
    const on = event.target.checked;
    if (!on) {
      const ok = window.confirm(
        'Stop Umbra? This clears all rooms, unread dead drops and moderator sessions.',
      );
      if (!ok) {
        event.target.checked = true;
        return;
      }
      await post('/api/server/stop');
    } else {
      await post('/api/server/start');
    }
    refreshState();
  });

  $('restart-btn')?.addEventListener('click', async () => {
    if (!window.confirm('Restart Umbra? This clears all rooms, unread dead drops and moderator sessions.')) return;
    await post('/api/server/restart');
    refreshState();
  });

  $('open-umbra-btn')?.addEventListener('click', async () => {
    const { data } = await api('/api/state');
    if (data?.server?.onion) window.open(data.server.onion, '_blank', 'noopener');
  });

  $('copy-onion')?.addEventListener('click', async () => {
    const text = $('onion-address').textContent;
    if (text && text !== '—') await copyText(text);
  });

  for (const [id, key] of [
    ['setting-auto-restart', 'autoRestart'],
    ['setting-keep-awake', 'keepAwake'],
    ['setting-auto-start', 'autoStartUmbra'],
  ]) {
    $(id)?.addEventListener('change', async (event) => {
      await post('/api/settings', { [key]: event.target.checked });
      refreshState();
    });
  }

  $('sessions-minus')?.addEventListener('click', () => {
    sessionCount = Math.max(1, sessionCount - 1);
    $('sessions-value').textContent = String(sessionCount);
    for (let i = 0; i < 5; i += 1) {
      const row = $(`session-row-${i}`);
      if (row) row.hidden = i >= sessionCount;
    }
  });
  $('sessions-plus')?.addEventListener('click', () => {
    sessionCount = Math.min(5, sessionCount + 1);
    $('sessions-value').textContent = String(sessionCount);
    for (let i = 0; i < 5; i += 1) {
      const row = $(`session-row-${i}`);
      if (row) row.hidden = i >= sessionCount;
    }
  });

  $('start-test-btn')?.addEventListener('click', async () => {
    const sessions = [];
    for (let i = 0; i < sessionCount; i += 1) {
      sessions.push({ enabled: localEnabled[i], persona: $(`persona-${i}`)?.value || 'random' });
    }
    const dur = $('duration-select').value;
    const { data } = await post('/api/runner/start', {
      sessions,
      scenario: $('scenario-select').value,
      durationSec: dur === 'until-stop' ? null : Number(dur),
    });
    if (data && data.ok === false) {
      $('runner-hint').textContent = data.error || 'could not start the test';
    }
    refreshState();
  });

  $('stop-test-btn')?.addEventListener('click', async () => {
    await post('/api/runner/stop');
    refreshState();
  });

  $('cleanup-retry-btn')?.addEventListener('click', async () => {
    await post('/api/server/cleanup-retry');
    refreshState();
  });

  $('logs-source')?.addEventListener('change', (event) => {
    logsSource = event.target.value;
    refreshState();
  });

  // Auto-refresh the logs while the card is on screen (SSE also pushes).
  const logsCard = $('logs-card');
  if (logsCard && 'IntersectionObserver' in window) {
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) refreshState();
      },
      { threshold: 0.15 },
    );
    observer.observe(logsCard);
  }

  $('refresh-logs-btn')?.addEventListener('click', refreshState);

  init().catch(() => {
    $('disconnected').hidden = false;
    showLogin();
  });
})();
