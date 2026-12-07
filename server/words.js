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

export function uniqueHandle(taken) {
  for (let i = 0; i < 64; i += 1) {
    const handle = randomHandle();
    if (!taken.has(handle)) return handle;
  }
  return randomHandle();
}

export function randomColor() {
  return randomInt(COLORS);
}
