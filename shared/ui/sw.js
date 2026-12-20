/* AccoFinder service worker.
   Authored at shared/ui/sw.js and served from /sw.js, because a worker can only control the
   directory it is served from and below: mounted at /static/sw.js it would own /static/ only,
   and the app itself would never be installable.

   It caches the design system and nothing else. No page, no API answer, no listing is ever
   stored — that data belongs to whoever is signed in, and a stale copy on a shared phone is
   both wrong and someone else's business. Offline, a navigation gets /offline; everything that
   needs the network still tries the network and fails honestly.

   The cache is a fallback, never an answer. That is what changed on 2026-12-20, and it is the
   reason a deployed fix could be invisible for days. Two decisions in the old handler did it:
   returning the stored copy on the load that was already refreshing it, and looking that copy up
   with `{ ignoreSearch: true }`, which made the `?v=<digest>` tag the pages now publish resolve to
   whatever file had been cached under the bare path. Measured in Chrome against this site the same
   afternoon (services/web/test/service-worker.test.js reproduces both halves): a request for a
   versioned stylesheet was answered from a copy stamped `Last-Modified: Tue, 08 Dec 2026 21:26:02
   GMT`, 109,681 bytes, at a moment the desk was serving 119,427 bytes stamped 2026-12-20T15:59:40
   GMT. Twelve days of the site's appearance, held on a phone, refreshed only in time for the next
   visit. So: exact URL match, network first, cache only when the network is not there.

   Network-first does not cost a round trip on an ordinary load. `/assets` answers with
   `max-age=3600` and the digest in its URL means that hour is spent on the right file, so `fetch`
   is satisfied from the browser's own HTTP cache and only a changed file reaches the desk. */
'use strict';

/* Bumped when the shell's artwork changes, and now also when the *strategy* changes: `activate`
   below deletes every cache it does not name, so v3 is what clears the stale v2 copies — the name
   is the only thing that makes an already-installed phone look at the files again. */
const CACHE = 'accofinder-shell-v3';

/* The shell: what a page needs to look like an AccoFinder page, and what a phone with no signal at
   all is left with. Kept unversioned because these are the copies stored before a page has ever run
   the versioned URLs, and the offline lookup falls back to them by path. */
const SHELL = [
  '/offline',
  '/static/accofinder.css',
  '/static/tokens.css',
  '/static/icons.svg',
  '/static/navbar.js',
  '/assets/web.css',
  '/assets/js/cf.js',
  '/static/app-icons/app-icon-192.png',
  '/static/app-icons/app-icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      // One missing file must not abort the install: precache what answers, carry on.
      .then((cache) => Promise.all(SHELL.map((url) => cache.add(url).catch(() => undefined))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

const isStatic = (path) => path.indexOf('/static/') === 0 || path.indexOf('/assets/') === 0;

/* Newest copy of one path, whatever digest it was stored under — the offline fallback only, so a
   phone that has the file under `web.css?v=a` can still be served it when the page now asks for
   `web.css?v=b` with no network. `keys()` order is not a spec promise, so "newest" means "last one
   written in practice", which is the best available answer when the network is not answering. */
const latestForPath = (cache, pathname) => cache.keys().then((requests) => {
  const same = requests.filter((request) => {
    try { return new URL(request.url).pathname === pathname; } catch (e) { return false; }
  });
  return same.length ? cache.match(same[same.length - 1]) : undefined;
});

/* One stored copy per file, not one per digest. Every deploy changes the tag, so without this a
   phone that visits twice a day keeps a week of stylesheets it can never ask for again. `/offline`
   and the icons are keyed by their own paths and are never touched by a page-level stylesheet. */
const keepOnlyLatest = (cache, pathname, kept) => cache.keys().then((requests) => Promise.all(
  requests.filter((request) => {
    if (request.url === kept.url) return false;
    try { return new URL(request.url).pathname === pathname; } catch (e) { return false; }
  }).map((request) => cache.delete(request)),
));

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  let url;
  try { url = new URL(request.url); } catch (e) { return; }
  // Another origin — account, chat, portal, notify. Those services own their own caching.
  if (url.origin !== self.location.origin) return;

  // A page load: always ask the network first, and only speak for it when the network fails.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(() =>
        caches.match('/offline').then((cached) => cached || new Response('Offline, and the offline page is not cached.', {
          status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        }))
      )
    );
    return;
  }

  // Static files: the network answers when it can. The cache is what is left when it cannot.
  if (isStatic(url.pathname)) {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      let response;
      try {
        response = await fetch(request);
      } catch (e) {
        const stored = await cache.match(request) || await latestForPath(cache, url.pathname);
        if (stored) return stored;
        return new Response('Offline, and this file is not cached.', {
          status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
      if (response && response.ok) {
        await cache.put(request, response.clone());
        await keepOnlyLatest(cache, url.pathname, request);
      }
      return response;
    })());
    return;
  }

  // /api/*, /search, /listing/1 and everything else stay on the network, untouched.
});
