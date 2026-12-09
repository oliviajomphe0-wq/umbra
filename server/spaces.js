// Landing-page spaces.
//
// Adding a feature space is intentionally a one-object change here: give it a
// stable id, a title and description, the route it opens, its status, and its
// sort order. The landing page renders "live" entries as clickable cards and
// "soon" entries as dashed, non-interactive placeholders.
export const SPACES = Object.freeze([
  Object.freeze({
    id: 'lobby',
    title: 'Lobby',
    description:
      'The shared public room. Anyone who can reach this onion service can read and post there; messages are plaintext and expire within 24 hours.',
    href: '/r/lobby',
    status: 'live',
    order: 10,
  }),
  Object.freeze({
    id: 'private-rooms',
    title: 'Private rooms',
    description:
      'Invite-only rooms encrypted in your browser. The key travels in the invite link fragment, so the server only relays ciphertext.',
    href: '/rooms',
    method: 'post',
    status: 'live',
    order: 20,
  }),
  Object.freeze({
    id: 'dead-drop',
    title: 'Dead drop',
    description: 'A note that burns after one read.',
    href: '/drop',
    status: 'live',
    order: 30,
  }),
  Object.freeze({
    id: 'guide',
    title: 'Guide',
    description:
      'Plain-language notes on Tor, onion services, and using Umbra safely. No JavaScript, no cookies, no external requests.',
    href: '/guide',
    status: 'live',
    order: 40,
  }),
]);
