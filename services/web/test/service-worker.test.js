'use strict';

/**
 * The service worker must not be the reason a deployed change goes unseen.
 *
 * `shared/ui/sw.js` is registered by `services/web/public/js/cf.js:222`, so it sits in front of every
 * asset request a returning visitor makes on www.accofinder.com. Until 2026-12-20 it answered same-origin
 * `/assets` and `/static` requests by looking up `{ ignoreSearch: true }` and handing back the stored copy
 * on the very load that was fetching the new one. `Template.asset()` had just started publishing
 * `web.css?v=<digest>` (`src/core/Template.js`, commit 556de80) — and a lookup that throws away the query
 * string turns that tag straight back into the unversioned URL, so a new digest resolved to old bytes.
 * Measured in Chrome on the live site at 16:30Z: the worker answered a versioned request from a copy
 * stamped `Last-Modified: Tue, 08 Dec 2026 21:26:02 GMT` (109,681 bytes) while the desk was serving
 * 119,427 bytes stamped 2026-12-20T15:59:40 GMT.
 *
 * The worker is loaded in a vm sandbox against a fake Cache API, so the assertions are about the decisions
 * it makes — which copy it looks for, and which one it hands back. The fake implements `ignoreSearch` the
 * way the spec does, because that lookup is the mechanism being removed. Every case warms its cache the way
 * a real visit does (one online request), rather than by naming a store the worker may not use, so each
 * assertion fails on the old handler and not merely on its cache name.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ORIGIN = 'https://www.accofinder.com';

// The bundling step copies shared/ui into the service directory (`_service-node.yml:84-88`), so both
// layouts are searched: the repository one in CI, the bundled one so the shipped copy can be proven too.
const CANDIDATES = [
  path.join(__dirname, '..', 'shared', 'ui', 'sw.js'),
  path.join(__dirname, '..', '..', '..', 'shared', 'ui', 'sw.js'),
];
const SRC_PATH = CANDIDATES.find((p) => fs.existsSync(p));
const SOURCE = fs.readFileSync(SRC_PATH, 'utf8');
const CODE = SOURCE.replace(/\/\*[\s\S]*?\*\//g, '');

const absolute = (url) => (String(url).startsWith('http') ? String(url) : ORIGIN + String(url));
const parts = (value) => {
  const url = new URL(absolute(typeof value === 'string' ? value : value.url));
  return { href: url.href, pathname: url.pathname };
};

/** The Request objects the handler reads: url, method and mode are all it looks at. */
class FakeRequest {
  constructor(url, init = {}) {
    this.url = absolute(url);
    this.method = init.method || 'GET';
    this.mode = init.mode || 'no-cors';
  }
}

function buildEnv({ files = {} } = {}) {
  const served = Object.keys(files).reduce((acc, key) => { acc[absolute(key)] = files[key]; return acc; }, {});

  const env = {
    stores: new Map(),   // cache name -> [{ url, body }]
    opened: [],
    deleted: [],
    matchCalls: [],
    fetchCalls: [],
    handlers: {},
    pending: [],
    offline: false,
  };

  const makeCache = (name) => {
    const entries = env.stores.get(name) || [];
    env.stores.set(name, entries);
    const find = (target, opts) => {
      const want = parts(target);
      const hits = entries.filter((entry) => {
        const have = parts(entry.url);
        return opts && opts.ignoreSearch ? have.pathname === want.pathname : have.href === want.href;
      });
      return hits[hits.length - 1];
    };
    return {
      name,
      entries,
      match: (target, opts) => {
        env.matchCalls.push({ target: parts(target).href, ignoreSearch: !!(opts && opts.ignoreSearch) });
        const hit = find(target, opts);
        return Promise.resolve(hit ? new Response(hit.body, { status: 200 }) : undefined);
      },
      keys: () => Promise.resolve(entries.map((entry) => ({ url: absolute(entry.url) }))),
      add: (url) => {
        const key = absolute(url);
        if (!(key in served)) return Promise.reject(new Error('not in the fixture: ' + key));
        const hit = find({ url: key }, {});
        if (hit) hit.body = served[key];
        else entries.push({ url: key, body: served[key] });
        return Promise.resolve();
      },
      put: (request, response) => response.text().then((body) => {
        const url = parts(request).href;
        const hit = find({ url }, {});
        if (hit) hit.body = body;
        else entries.push({ url, body });
      }),
      delete: (request) => {
        const url = parts(request).href;
        const before = entries.length;
        for (let i = entries.length - 1; i >= 0; i -= 1) if (parts(entries[i].url).href === url) entries.splice(i, 1);
        return Promise.resolve(before !== entries.length);
      },
    };
  };

  const sandbox = {
    self: {
      location: { origin: ORIGIN },
      addEventListener: (type, fn) => { env.handlers[type] = fn; },
      skipWaiting: () => Promise.resolve(),
      clients: { claim: () => Promise.resolve() },
    },
    caches: {
      open: (name) => { env.opened.push(name); return Promise.resolve(makeCache(name)); },
      keys: () => Promise.resolve([...env.stores.keys()]),
      delete: (name) => {
        env.deleted.push(name);
        return Promise.resolve(env.stores.delete(name));
      },
      // The one global form the worker uses: caches.match('/offline'), across every cache it owns.
      match: (target) => {
        const want = parts(target).pathname;
        for (const entries of env.stores.values()) {
          const hit = entries.filter((entry) => parts(entry.url).pathname === want).pop();
          if (hit) return Promise.resolve(new Response(hit.body, { status: 200 }));
        }
        return Promise.resolve(undefined);
      },
    },
    fetch: (request) => {
      const url = parts(request).href;
      env.fetchCalls.push(url);
      if (env.offline) return Promise.reject(new TypeError('Failed to fetch'));
      if (!(url in served)) return Promise.reject(new TypeError('no such file in this fixture: ' + url));
      return Promise.resolve(new Response(served[url], {
        status: 200,
        headers: { 'cache-control': 'public, max-age=3600', 'content-type': 'text/css' },
      }));
    },
    Response,
    URL,
    Promise,
    console,
    setTimeout,
    TypeError,
    Error,
  };

  /** Seed a store directly, for the cases where the point is which store the worker names. */
  env.seed = (name, seeds) => {
    const cache = makeCache(name);
    for (const seed of seeds) cache.entries.push({ url: absolute(seed.url), body: seed.body });
    return cache;
  };
  env.entriesOf = (name) => env.stores.get(name) || [];

  vm.runInNewContext(SOURCE, sandbox, { filename: SRC_PATH });

  env.fire = (type, event) => {
    const handler = env.handlers[type];
    if (!handler) throw new Error('the worker registered no ' + type + ' handler');
    handler(event);
    return Promise.all(env.pending.splice(0)).then(() => undefined);
  };
  env.install = () => env.fire('install', { waitUntil: (p) => env.pending.push(p) });
  env.activate = () => env.fire('activate', { waitUntil: (p) => env.pending.push(p) });

  env.request = (url, init) => {
    let responded;
    env.fire('fetch', { request: new FakeRequest(url, init), respondWith: (value) => { responded = value; } });
    return responded;
  };
  env.body = async (url, init) => {
    const response = await env.request(url, init);
    return response ? response.text() : undefined;
  };

  return env;
}

test('a versioned asset is answered by the desk, not by the copy the worker cached under the bare path', async () => {
  const env = buildEnv({ files: {
    '/assets/web.css': 'OLD-EIGHT-DECEMBER-BYTES',
    '/assets/web.css?v=newdigest': 'NEW-TWENTIETH-DECEMBER-BYTES',
  } });

  assert.equal(await env.body('/assets/web.css'), 'OLD-EIGHT-DECEMBER-BYTES', 'a visit caches what it got');
  const body = await env.body('/assets/web.css?v=newdigest');

  assert.equal(body, 'NEW-TWENTIETH-DECEMBER-BYTES',
    'the load that asked for a deployed file must be the load that shows it, not the one after it');
});

test('the worker never asks the cache to ignore a query string, which is how a digest was undone', async () => {
  const env = buildEnv({ files: {
    '/assets/web.css': 'OLD',
    '/assets/web.css?v=newdigest': 'NEW',
    '/assets/js/cf.js?v=abc': 'CF',
  } });
  await env.body('/assets/web.css');
  await env.body('/assets/web.css?v=newdigest');
  await env.body('/assets/js/cf.js?v=abc');

  const ignoring = env.matchCalls.filter((call) => call.ignoreSearch);
  assert.deepEqual(ignoring, [],
    'ignoreSearch resolves web.css?v=b to the entry stored for web.css, so a new tag reads yesterday. '
    + 'Exact matching is what makes the digest mean something.');
});

test('the cache is renamed, because only a new name clears the stale copies already on phones', async () => {
  const env = buildEnv({ files: { '/offline': 'OFFLINE-PAGE' } });
  env.seed('accofinder-shell-v2', [{ url: '/assets/web.css', body: 'TWELVE-DAYS-OLD' }]);

  await env.activate();

  assert.deepEqual(env.deleted, ['accofinder-shell-v2'],
    'the store full of stale bytes is dropped the moment this script takes control');
  assert.equal(env.stores.has('accofinder-shell-v2'), false);
});

test('an unreachable file still comes out of the cache, which is the reason the worker exists', async () => {
  const env = buildEnv({ files: { '/assets/web.css?v=abc': 'CACHED-COPY' } });
  assert.equal(await env.body('/assets/web.css?v=abc'), 'CACHED-COPY');

  env.offline = true;
  assert.equal(await env.body('/assets/web.css?v=abc'), 'CACHED-COPY',
    'network first must not cost a phone its offline stylesheet');
});

test('a new digest of a cached file is served offline too, found by path', async () => {
  const env = buildEnv({ files: { '/assets/web.css?v=a': 'BODY-A' } });
  await env.body('/assets/web.css?v=a');

  env.offline = true;
  assert.equal(await env.body('/assets/web.css?v=b'), 'BODY-A',
    'dropping ignoreSearch must not lose the offline copy: the fallback is by path, deliberately');
});

test('one copy of a file is kept, so a week of deploys does not fill the phone', async () => {
  const env = buildEnv({ files: {
    '/assets/web.css?v=one': 'FIRST',
    '/assets/web.css?v=two': 'SECOND',
  } });

  await env.body('/assets/web.css?v=one');
  await env.body('/assets/web.css?v=two');

  const css = [...env.stores.values()].flat()
    .filter((entry) => parts(entry.url).pathname === '/assets/web.css');
  assert.equal(css.length, 1, 'the older digest is evicted once the newer one is stored');
  assert.equal(css[0].body, 'SECOND');
});

test('a navigation falls back to the offline page, never to a remembered listing', async () => {
  const env = buildEnv({ files: { '/offline': 'OFFLINE-PAGE' } });
  await env.install();

  env.offline = true;
  const response = await env.request('/listing/42', { mode: 'navigate' });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'OFFLINE-PAGE',
    'a listing belongs to whoever is signed in, so a remembered one is both wrong and someone elses');
});

test('API traffic and other origins are left alone', async () => {
  const env = buildEnv({ files: { '/assets/web.css?v=a': 'BODY-A' } });

  assert.equal(await env.request('/api/search?q=rosebank'), undefined,
    'an API answer is data, and the worker speaks for static files only');
  assert.equal(await env.request('https://account.accofinder.com/assets/web.css'), undefined,
    'another origin owns its own caching');
});

test('the shipped source carries the new strategy, with no ignoreSearch left in the code', () => {
  assert.match(CODE, /const CACHE = 'accofinder-shell-v3';/,
    'the strategy only lands in a browser that sees a new cache name');
  assert.doesNotMatch(CODE, /ignoreSearch/,
    'if ignoreSearch returns, the ?v= tag stops working and a deployed fix goes invisible again');
  assert.match(CODE, /await fetch\(request\)/, 'the network is asked before any stored copy is offered');
  assert.equal(path.basename(SRC_PATH), 'sw.js');
});
