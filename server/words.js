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

// Chosen names: 2-20 chars, ASCII letters/numbers/dash/underscore only.
// Whitespace is trimmed by the server before validation. Uniqueness is
// first-come-first-served per room, compared case-insensitively AND by a
// confusable "skeleton" (see nameSkeleton), and every rejection uses the
// same generic message so nobody can probe who holds a name or why a
// candidate was refused.
export const NICK_RE = /^[A-Za-z0-9_-]{2,20}$/;
export const NAME_TAKEN_MESSAGE = 'That name is taken. Pick another.';

export function isValidNick(nick) {
  if (typeof nick !== 'string') return false;
  const trimmed = nick.trim();
  return NICK_RE.test(trimmed) && !isReservedHandle(trimmed);
}

// Confusable skeleton for uniqueness: lowercase, fold 0->o and 1/i->l,
// strip dashes/underscores. "Bob", "b0b", "B_ob" and "lvory"/"Ivory" all
// collide under this fold and so cannot coexist in one room.
export function nameSkeleton(name) {
  return String(name ?? '')
    .toLowerCase()
    .replace(/0/g, 'o')
    .replace(/[1i]/g, 'l')
    .replace(/[-_]/g, '');
}

// "moderator", "admin", "administrator", "owner", "root" and "system" (and
// close look-alikes) are reserved: nobody may choose or be assigned them, so
// server-stamped MODERATOR/ADMIN badges stay meaningful. Normalization folds
// case, spacing, common digit/symbol substitutions and homoglyphs first.
const RESERVED_WORDS = ['moderator', 'administrator', 'admin', 'owner', 'root', 'system'];
const CONFUSABLES = {
  'а': 'a', 'б': 'b', 'с': 'c', 'д': 'd', 'е': 'e', 'ё': 'e', 'ғ': 'g', 'һ': 'h', 'і': 'i', 'ј': 'j',
  'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o', 'п': 'n', 'р': 'p', 'ѕ': 's', 'т': 't', 'у': 'y', 'х': 'x',
  'α': 'a', 'β': 'b', 'ε': 'e', 'ι': 'i', 'κ': 'k', 'μ': 'u', 'ν': 'v', 'ο': 'o', 'ρ': 'p', 'τ': 't',
  'υ': 'u', 'χ': 'x', 'ω': 'w',
  '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '@': 'a', '$': 's', '!': 'i', '|': 'l', '+': 't',
};

export function isReservedHandle(handle) {
  if (typeof handle !== 'string') return true;
  const normalized = [...handle.toLowerCase()]
    .map((ch) => CONFUSABLES[ch] ?? ch)
    .join('')
    .replace(/[^a-z]/g, '');
  if (!normalized) return true;
  if (normalized === 'mod' || normalized === 'mods' || normalized === 'adm' || normalized === 'sys') {
    return true;
  }
  if (RESERVED_WORDS.some((word) => normalized.includes(word))) return true;
  // Skeleton look-alikes of reserved words ("m0d", "adm1n", ...) are
  // reserved too, even when the homoglyph fold above misses them.
  const skeleton = nameSkeleton(handle);
  return ['moderator', 'administrator', 'admin', 'owner', 'root', 'system', 'mod'].some(
    (word) => skeleton === word || skeleton.includes(word),
  );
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
