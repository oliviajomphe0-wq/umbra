import { randomInt } from 'node:crypto';

const ADJECTIVES = [
  'quiet', 'amber', 'hollow', 'velvet', 'distant', 'pale', 'slow', 'hidden',
  'silent', 'faded', 'soft', 'grey', 'wandering', 'patient', 'gentle', 'copper',
  'misty', 'lonely', 'still', 'shadow', 'winter', 'night', 'paper', 'silver',
  'drifting', 'muted', 'sable', 'ivory', 'quiet', 'dim', 'low', 'cold',
  'wild', 'tender', 'brief', 'lantern', 'mossy', 'dusty', 'ashen', 'blue',
  'deep', 'small', 'late', 'north', 'salt', 'iron', 'glass', 'rain',
];

const NOUNS = [
  'moth', 'fern', 'harbor', 'ember', 'willow', 'sparrow', 'river', 'stone',
  'cloud', 'candle', 'meadow', 'thistle', 'otter', 'raven', 'field', 'dust',
  'orchard', 'canyon', 'petal', 'wren', 'frost', 'island', 'lantern', 'pine',
  'shadow', 'tide', 'valley', 'birch', 'cricket', 'dawn', 'elm', 'feather',
  'grove', 'hush', 'ink', 'juniper', 'kite', 'leaf', 'moon', 'nest',
  'oak', 'pebble', 'quill', 'reed', 'snow', 'trail', 'vine', 'well',
];

export const COLORS = 8;

export function randomHandle() {
  return `${ADJECTIVES[randomInt(ADJECTIVES.length)]}-${NOUNS[randomInt(NOUNS.length)]}`;
}

// Lobby nicknames: 2-20 chars, letters/numbers/dash/underscore.
export const NICK_RE = /^[A-Za-z0-9_-]{2,20}$/;

export function isValidNick(nick) {
  return typeof nick === 'string' && NICK_RE.test(nick) && !isReservedHandle(nick);
}

// "moderator" (and close look-alikes) is reserved: no user may choose it or
// be assigned it, so the server-stamped MODERATOR badge stays meaningful.
export function isReservedHandle(handle) {
  if (typeof handle !== 'string') return true;
  const normalized = handle.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!normalized) return true;
  return normalized === 'mod' || normalized === 'mods' || normalized.includes('moderator');
}

export function uniqueHandle(taken) {
  for (let i = 0; i < 64; i += 1) {
    const handle = randomHandle();
    if (!taken.has(handle) && !isReservedHandle(handle)) return handle;
  }
  return randomHandle();
}

export function randomColor() {
  return randomInt(COLORS);
}
