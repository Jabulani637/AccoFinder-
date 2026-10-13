/* AccoFinder service worker.
   Authored at shared/ui/sw.js and served from /sw.js, because a worker can only control the
   directory it is served from and below: mounted at /static/sw.js it would own /static/ only,
   and the app itself would never be installable.

   It caches the design system and nothing else. No page, no API answer, no listing is ever
   stored — that data belongs to whoever is signed in, and a stale copy on a shared phone is
   both wrong and someone else's business. Offline, a navigation gets /offline; everything that
   needs the network still tries the network and fails honestly. */
'use strict';

/* Bumped when the shell's artwork changes. Static requests are served from this cache first,
   so a phone that installed the site before the icons were redrawn would keep painting the old
   ones — the name is the only thing that forces it to look again. */
const CACHE = 'accofinder-shell-v2';

/* The shell: what a page needs to look like an AccoFinder page. */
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

  // Static files: serve the cached copy immediately, then refresh it for next time.
  if (isStatic(url.pathname)) {
    event.respondWith(
      caches.open(CACHE).then(async (cache) => {
        const hit = await cache.match(request, { ignoreSearch: true });
        const fresh = fetch(request).then((response) => {
          if (response && response.ok) cache.put(request, response.clone());
          return response;
        }).catch(() => hit);
        return hit || fresh;
      })
    );
    return;
  }

  // /api/*, /search, /listing/1 and everything else stay on the network, untouched.
});
