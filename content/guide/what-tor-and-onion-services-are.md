---
title: What Tor and onion services are
summary: Tor routes your traffic through volunteer computers. Your provider can usually see you're using Tor, but not which sites you visit. Those sites won't see your usual IP address, though they can identify you if you log in or share personal details. Onion services live inside Tor.
section: Getting Started
type: established guidance
last_reviewed: 2026-12-09
status: verified
order: 10
sources:
  - https://support.torproject.org/about-tor/how-tor-works/overview/
  - https://support.torproject.org/about-tor/how-tor-works/path-selection/
  - https://support.torproject.org/tor-browser/security/guard-relay/
  - https://support.torproject.org/about-tor/onion-services/what-is-a-dot-onion/
  - https://support.torproject.org/tor-browser/features/onion-services/
  - https://community.torproject.org/onion-services/overview/
  - https://support.torproject.org/glossary/
---

Welcome. If you've just started using Tor Browser, you may be wondering what all this "onion" business actually does. The basic idea is friendly enough once someone walks you through it.

Tor is a network of volunteer computers around the world. Instead of visiting a website directly, your browser sends your traffic on a detour through a few of those computers first. That simple detour is a big part of what helps protect you.

## Why watchers matter

Every time you visit a website the ordinary way, your internet provider can see that you visited it — even if the page itself is encrypted. Think of a postcard: the message inside may be sealed, but the address on the outside is visible to everyone who handles it.

With Tor, your provider can generally see that you're connecting to Tor, but not the destination websites you're visiting through it. The next section is the whole trick, really.

## How a circuit works

Your Tor Browser picks a small chain of volunteer computers — called **relays** — and builds an encrypted path through them. Tor calls this path a **circuit**. It's a bit like passing a sealed note from hand to hand:

- Each relay only knows who handed it the note and who to pass it to next. No single relay can see the whole journey.
- Each hop can only handle its own layer of wrapping, so the relays can't trace your traffic as it passes through.
- The first relay is called an **entry guard**, or just "guard." Yours usually stays the same for 2–3 months, while the rest of the chain changes as you visit different sites.
- Tor keeps using the same circuit for new connections for roughly ten minutes, then builds a fresh one. A single long connection stays on the same circuit the whole time.

Because no single relay sees the whole picture, no single watcher along the way can easily connect you to the site you visited. That's the heart of how Tor protects you.

One honest caveat: Tor is not an invisibility cloak. Its makers warn that a determined observer who can watch several parts of the internet at once can still piece together patterns — encryption hides *what* you send, not the fact that something was sent. Tor protects you well against everyday snooping along the way, less so against someone watching both ends of your connection at the same time.

## What onion services are

Most websites live out in the open on the regular internet. You reach them, Tor carries you partway, and then your traffic pops out to the website itself.

An **onion service** is different: it lives *inside* the Tor network, and only Tor users can reach it. Its address ends in `.onion` instead of `.com` or `.org` — and it only works at all if you're using Tor.

Because the service sits inside Tor, its real network location isn't exposed to visitors through its normal onion connection. Its address is generated automatically, so nobody has to buy a memorable name for it. That hidden quality is why onion services are used for things like anonymous tip lines and private chat — the service can simply be there, without its location being anyone's business.

## The address is the identity

An onion address is 56 letters and numbers, followed by `.onion`. It looks like a computer-generated password because, in a sense, it is one: the address is made from the service's public key.

Here's the neat part. When a service shows up, it proves it's really the owner of its address by signing a sort of ID badge with its secret key. Tor Browser checks that badge against the address you used. If they match, two things are guaranteed:

- **Your connection is encrypted end to end** — all the way from you to the service, with no need for extra HTTPS on top.
- **You're really talking to that service** — nobody else can produce a matching badge, so nobody can impersonate that exact address.

Behind the scenes, you and the service each connect through three relays and meet at one in the middle, so neither side learns where the other one is.

## The short version

- Tor helps hide *who is talking to whom* from everyday watchers, by sending your traffic on an encrypted detour.
- An onion service hides *where the service is*, by living inside Tor itself.
- A `.onion` address is a kind of fingerprint: it guarantees you're talking to that exact service, and that nobody tampered with the connection on the way.

What it does **not** guarantee — who is behind the service, or whether they're honest — is covered in our next article: [Why random onion links shouldn't be trusted](/guide/why-random-onion-links-shouldnt-be-trusted).
