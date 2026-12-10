// Persona assignment and timing helpers. Pure functions (random injectable)
// so the unit tests can pin the ranges exactly.

export const PERSONAS = ['chatty', 'lurker', 'idler', 'tab-hider', 'flaky', 'leaver', 'name-squatter'];
export const SCENARIOS = ['mixed', 'join-storm', 'slow-bleed', 'reconnect-chaos', 'name-clash'];

export function personaFor(index, scenario = 'mixed') {
  switch (scenario) {
    case 'name-clash':
      return index === 0 ? 'chatty' : 'name-squatter';
    case 'join-storm':
      return index % 3 === 0 ? 'chatty' : 'lurker';
    case 'slow-bleed':
      return index === 0 ? 'chatty' : 'leaver';
    case 'reconnect-chaos':
      return 'flaky';
    case 'mixed':
    default:
      return PERSONAS[index % PERSONAS.length];
  }
}

export function assignPersonas(count, scenario = 'mixed', forced = null) {
  return Array.from({ length: count }, (_, i) => forced || personaFor(i, scenario));
}

export const between = (min, max, rand = Math.random) => min + rand() * (max - min);

export const chattyIntervalMs = (rand = Math.random) =>
  Math.round(between(20_000, 60_000, rand));

export const chattyFirstDelayMs = (rand = Math.random) =>
  Math.round(between(5_000, 15_000, rand));

export const lurkerActivityMs = (rand = Math.random) =>
  Math.round(between(60_000, 120_000, rand));

export const flakyDropMs = (rand = Math.random) =>
  Math.round(between(30_000, 90_000, rand));

export const flakyDelayMs = (rand = Math.random) => Math.round(between(0, 3000, rand));

export const leaverStayMs = (rand = Math.random) =>
  Math.round(between(60_000, 180_000, rand));

export const leaverReturnMs = (rand = Math.random) =>
  Math.round(between(30_000, 120_000, rand));

export function jitteredBackoffMs(retry, rand = Math.random) {
  const base = Math.min(1000 * 2 ** Math.max(0, retry - 1), 15_000);
  return Math.round(base * (0.5 + rand() * 0.5));
}
