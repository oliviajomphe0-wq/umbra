---
title: Why random onion links shouldn't be trusted
summary: A .onion address is less like a website name and more like a fingerprint: it proves you're talking to one specific key holder, not that they're honest. Here's how to check where an address came from before you trust it.
section: Scams and Misleading Services
type: practical suggestion
last_reviewed: 2026-12-09
status: verified
order: 10
sources:
  - https://support.torproject.org/about-tor/onion-services/what-is-a-dot-onion/
  - https://support.torproject.org/tor-browser/features/onion-services/
  - https://community.torproject.org/onion-services/overview/
---

A quick note before we start: this page is friendly advice — a **practical suggestion** — not official Tor Project rules. The facts underneath the advice are linked in the references at the end.

## An onion address proves a key, not a person

Think of a `.onion` address as a fingerprint. It's made from the service's public key, and when you connect, Tor Browser checks that the service can prove it holds the matching secret key. So the address proves one thing very strongly: you're connected to exactly the service that address belongs to, and nobody tampered with the connection on the way.

It proves nothing else. It doesn't prove who runs the service, what they want, or whether it's the service you were *told* about. Addresses are generated automatically, which is why they look like random strings — and anyone can generate one, put up a look-alike service tomorrow, and send you its address dressed up as the real thing.

So treat a random onion link — posted in a forum, sent by a stranger, found on a listing site — the way you'd treat a stranger handing you a key. It's a claim, not a credential.

## Small changes make a different service

Because the address *is* the key, changing even one character gives you a completely different address: a different service, or nothing at all. Tor Browser's own advice is blunt about this — check you've entered the address correctly, because even a small mistake stops you reaching the site you meant.

Look-alike addresses exploit exactly this. A link that differs from the real address in a few characters, or that uses similar-looking characters, will happily connect you — with Tor Browser's onion icon showing a secure onion connection — to the wrong operator. The encryption is real; the trust is misplaced.

## Where the link came from matters

A few habits that genuinely help:

- **Get addresses through channels you already trust.** Software you installed yourself, a person you know, a channel you've used safely before — all beat a link from a search result or a forwarded message.
- **Use the site's own signpost when there is one.** Some websites advertise their onion version themselves. When they do, Tor Browser shows a purple “.onion available” pill in the address bar, and clicking it reloads the page over the onion service. That hint is only as trustworthy as the website itself, though — an untrusted or malicious site can advertise its own onion address just as easily. A hint from a site you already trust is much stronger evidence than a random pasted link.
- **Copy the whole address carefully, and bookmark it.** Long random strings are easy to mistype, and a mistyped address isn't nearly right — it's a different key. Once you've verified an address, bookmarking it means you never have to copy it from an untrusted place again.
- **Compare character by character before you sign in or send anything sensitive.** Against a copy from a source you trust, this catches typos and look-alikes in seconds. It only works if that source is genuinely trusted, though — and matching an address still doesn't prove the service behind it is legitimate or honest.
- **Treat urgency as a warning sign.** “Visit this new address, the old one was seized, act now” is exactly what a hostile look-alike would say. Slow down and verify some other way.

## The onion icon is not a character reference

While you browse an onion service, Tor Browser shows an onion icon in the address bar. Clicking it shows the state of your connection. Here's what it can and can't tell you:

- If the service is served **over HTTP**, that's not by itself a problem — onion connections are end-to-end encrypted anyway. But in that case, the icon **does not tell you that you're on the “right site.”**
- HTTPS doesn't settle it either. It protects the connection, but it doesn't automatically prove a website is really operated by the organisation it claims to represent. Tor Browser's onion icon tells you the onion connection is secure — not whether the service is honest, or even the destination you meant to find.

In other words: the icon reports how the connection is protected, not whether you should trust the other end.

## Before you sign in or send anything

A short pre-flight, every time, for any address you didn't personally verify:

1. Compare the full 56-character address in your address bar with a copy from a source you trust, character by character. If they differ at all, stop — you're looking at a different service. And if they match, that only proves it's the same address; whether the service behind it is trustworthy is a separate question.
2. Ask yourself where the link came from. If the honest answer is “a stranger” or “a listing I found,” treat everything on the page as untrusted until you've verified it another way.
3. Don't enter passwords, recovery phrases, or private room keys into a service whose address you haven't verified. A look-alike can be a perfect copy of the real thing, right down to the last pixel.
4. If the site won't load, double-check the address first. A small mistake stops Tor Browser reaching the site, and “fixing” it by accepting whatever a search result suggests is how look-alikes win.

None of this makes onion services unsafe by design. The cryptography guarantees you're talking to exactly the key encoded in the address. The gap is entirely in how the address reached you — and that gap is yours to close.
