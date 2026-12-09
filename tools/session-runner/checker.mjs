// Consistency + lifecycle checking for the session runner.
// Pure functions over poll snapshots and message streams: no I/O, so the
// unit tests can drive them with synthetic data.

export const DEFAULT_THRESHOLDS = Object.freeze({
  joinedMs: 30_000,
  activeMs: 2 * 60 * 1000,
  awaySilenceMs: 60_000,
  goneMs: 10 * 60 * 1000,
  abandonMs: 15 * 60 * 1000,
  leaveGraceMs: 20 * 1000,
});

// Mirror of the server's derivation (server/index.js sessionPresenceState),
// returning the spec name "left" where the server simply omits the member.
export function expectedPresenceState(view, t = Date.now(), thresholds = DEFAULT_THRESHOLDS) {
  const th = { ...DEFAULT_THRESHOLDS, ...thresholds };
  if (!view) return 'left';
  if (view.leftAt != null && t - view.leftAt < th.leaveGraceMs) return 'left';
  const seenAge = t - (view.lastSeen ?? t);
  if (seenAge >= th.goneMs) return 'left';
  const interactAge = t - (view.lastActiveAt ?? view.joinedAt ?? view.lastSeen ?? t);
  const awayLike =
    view.visible === false ||
    (view.visible == null && seenAge >= th.awaySilenceMs);
  if (awayLike && interactAge >= th.abandonMs) return 'left';
  if (view.visible === false) return 'away';
  if (view.joinedAt != null && t - view.joinedAt < th.joinedMs) return 'joined';
  if (seenAge >= th.awaySilenceMs) return 'away';
  if (!view.hasActivitySignal) return 'active';
  return interactAge < th.activeMs ? 'active' : 'idle';
}

export function compareSnapshots(entries) {
  const disagreements = [];
  if (!entries || entries.length < 2) return disagreements;
  const ref = entries[0];
  const refMap = new Map((ref.presence?.members || []).map((m) => [m.handle, m.state]));
  for (const entry of entries.slice(1)) {
    const here = Number(entry.presence?.here ?? entry.presence?.n ?? -1);
    const away = Number(entry.presence?.away ?? -1);
    const refHere = Number(ref.presence?.here ?? ref.presence?.n ?? -1);
    const refAway = Number(ref.presence?.away ?? -1);
    const map = new Map((entry.presence?.members || []).map((m) => [m.handle, m.state]));
    const sameMembers =
      map.size === refMap.size && [...refMap].every(([h, s]) => map.get(h) === s);
    if (!sameMembers || here !== refHere || away !== refAway) {
      disagreements.push({
        at: entry.at ?? Date.now(),
        sessionId: entry.sessionId,
        detail:
          `presence mismatch vs ${ref.sessionId}: ` +
          `here ${here} vs ${refHere}, away ${away} vs ${refAway}, ` +
          `members [${[...map.keys()].join(',')}] vs [${[...refMap.keys()].join(',')}]`,
      });
    }
  }
  return disagreements;
}

export class MessageTracker {
  constructor() {
    this.byId = new Map(); // id -> {id, handle, kind, firstSeenAt, seenAt: Map<sid,at>}
    this.duplicates = 0;
    this.duplicateEvents = [];
  }

  record(sessionId, messages = [], at = Date.now()) {
    let added = 0;
    for (const m of messages) {
      if (!m || m.id == null) continue;
      let rec = this.byId.get(m.id);
      if (!rec) {
        rec = { id: m.id, handle: m.handle || null, kind: m.kind || null, firstSeenAt: at, seenAt: new Map() };
        this.byId.set(m.id, rec);
      }
      if (rec.seenAt.has(sessionId)) {
        this.duplicates += 1;
        this.duplicateEvents.push({ at, sessionId, id: m.id });
        continue;
      }
      rec.seenAt.set(sessionId, at);
      added += 1;
    }
    return added;
  }

  missing(sessionIds, { now = Date.now(), graceMs = 30_000 } = {}) {
    const out = [];
    for (const rec of this.byId.values()) {
      if (now - rec.firstSeenAt < graceMs) continue;
      const missingFrom = sessionIds.filter((sid) => !rec.seenAt.has(sid));
      if (missingFrom.length) {
        out.push({ id: rec.id, handle: rec.handle, kind: rec.kind, missingFrom });
      }
    }
    return out;
  }

  deliveryStats(sessionIds) {
    const ids = [...this.byId.values()];
    const expected = ids.length * sessionIds.length;
    let delivered = 0;
    let longestDelayMs = 0;
    for (const rec of ids) {
      const times = sessionIds.map((sid) => rec.seenAt.get(sid)).filter((v) => v != null);
      delivered += times.length;
      if (times.length) {
        longestDelayMs = Math.max(longestDelayMs, Math.max(...times) - rec.firstSeenAt);
      }
    }
    return {
      messages: ids.length,
      expected,
      delivered,
      rate: expected ? delivered / expected : 1,
      longestDelayMs,
    };
  }
}

export function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((p / 100) * sorted.length)));
  return sorted[idx];
}

export function summarizeLatencies(metrics) {
  const lat = metrics.filter((m) => Number.isFinite(m.latencyMs)).map((m) => m.latencyMs);
  return {
    requests: metrics.length,
    errors: metrics.filter((m) => m.error || m.status >= 400).length,
    p50: percentile(lat, 50),
    p95: percentile(lat, 95),
    max: lat.length ? Math.max(...lat) : 0,
  };
}
