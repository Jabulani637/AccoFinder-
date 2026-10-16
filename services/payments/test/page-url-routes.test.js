'use strict';

/**
 * Every URL this service hands to a human — a notification's link, a DebiCheck provider's return
 * URL — is built from `CF_PUBLIC_URL` plus a path, and that path has to be one the service actually
 * registers. Nothing else catches a drift: the money still moves, the charge still settles, the
 * mandate still authenticates, and the guest at the other end simply reaches a 404. That is exactly
 * what `${publicUrl}/billing` did until this file existed — the billing page is `GET /`, and
 * `/billing` was a path invented in a service file that no route table had ever heard of.
 *
 * It reads the router's source rather than booting Express, because the thing being asked is
 * "does a handler exist for this path", and answering that from a running app would cost a port, a
 * database and a session cookie. The comparison is segment by segment so a route's own constraint
 * (`:id(\\d+)`) is honoured without building a regex out of a string that already contains escapes.
 */
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { RentService } = require('../src/services/RentService');

const SRC = path.join(__dirname, '..', 'src');
const ORIGIN = 'http://pay.accofinder.localhost';

/**
 * The route table, read from where it is written: `this.http.get('<path>', <guards>, h(...))`.
 *
 * `\\d` in the file is an escape in a string literal, so it is un-doubled before it is compared —
 * the constraint `:id(\d+)` is what the router was really given. PUT is in the verb list because
 * `/api/mine/default-card` is one; a scan that cannot see a verb is a scan that passes for the wrong reason.
 */
function registeredRoutes() {
  const routerSource = fs.readFileSync(path.join(SRC, 'core', 'Router.js'), 'utf8');
  const routes = [];
  for (const [, method, rawPath] of routerSource.matchAll(/this\.http\.(get|post|put|delete)\(\s*'([^']+)'/g)) {
    routes.push({ method: method.toUpperCase(), pattern: rawPath.replace(/\\\\/g, '\\') });
  }
  return routes;
}

const ROUTES = registeredRoutes();

/** One path against one pattern, segment by segment; a named slot accepts its segment's shape. */
function matchesSegment(pattern, requestPath) {
  const want = pattern.split('/');
  const got = requestPath.split('/');
  if (want.length !== got.length) return false;
  for (let i = 0; i < want.length; i += 1) {
    const piece = want[i];
    if (!piece.startsWith(':')) {
      if (piece !== got[i]) return false;
      continue;
    }
    const constraint = /\((.*)\)$/.exec(piece);
    if (constraint && !new RegExp(`^${constraint[1]}$`).test(got[i])) return false;
  }
  return true;
}

/** Does some registered handler answer this path? */
function serves(method, requestPath) {
  return ROUTES.some((route) => route.method === method && matchesSegment(route.pattern, requestPath));
}

/** `${...}` inside a path is a value this scan cannot know; a digit is what the table asks for. */
const concretise = (rawPath) => rawPath.replace(/\$\{[^}]*\}/g, '1');

function pathnameOf(value) {
  try {
    return new URL(value).pathname;
  } catch {
    return null;
  }
}

/** Every .js file under src/, with its text, so one scan covers the whole service. */
function sourceFiles() {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) out.push({ file: full, text: fs.readFileSync(full, 'utf8') });
    }
  };
  walk(SRC);
  return out;
}

const FILES = sourceFiles();

test('the route table was read, not silently found empty', () => {
  // Without this, every check below could pass while comparing against nothing.
  assert.ok(ROUTES.length > 30, `only ${ROUTES.length} route(s) parsed from Router.js`);
  assert.ok(serves('GET', '/'), 'GET / — the billing page — must be in the table');
  assert.ok(serves('GET', '/invoices/17'), 'a receipt page must be in the table');
  assert.ok(!serves('GET', '/billing'), 'the table must still be able to say a path is missing');
  assert.ok(!serves('GET', '/invoices/abc'), 'a route that demands digits must refuse letters');
});

test('a guest sent back from their banking app lands on a page this service serves', () => {
  const url = RentService.billingPageUrl({ publicUrl: ORIGIN });
  assert.equal(url, `${ORIGIN}/`);
  const pathname = pathnameOf(url);
  assert.ok(pathname !== null && serves('GET', pathname),
    `${url} is not a page (${ROUTES.length} routes registered)`);
});

test('a public origin with no trailing slash still yields one billing page, not two', () => {
  assert.equal(RentService.billingPageUrl({ publicUrl: `${ORIGIN}/` }), `${ORIGIN}/`);
  assert.equal(RentService.billingPageUrl({ publicUrl: `${ORIGIN}///` }), `${ORIGIN}/`);
  // No origin at all is a configuration error; the answer stays a string a log can print, and this
  // test says out loud that such a build would not be a page anyone could reach.
  assert.equal(RentService.billingPageUrl({}), '/');
});

test('no service file builds a URL to a path that is not registered', () => {
  const offenders = [];
  const checked = [];
  for (const { file, text } of FILES) {
    if (path.basename(file) === 'Router.js') continue;
    const name = path.basename(file);
    // (a) `${...publicUrl...}/some/path` — an origin glued to a literal path.
    for (const match of text.matchAll(/`[^`]*publicUrl[^`]*`/g)) {
      const tail = match[0].slice(match[0].lastIndexOf('}') + 1, -1);
      if (!tail.startsWith('/')) continue;
      const requestPath = concretise(tail);
      checked.push(`${name} ${requestPath}`);
      if (!serves('GET', requestPath)) offenders.push(`${name}: ${match[0]} → ${requestPath}`);
    }
    // (b) `publicUrl + '/some/path'` — the same mistake written the other way.
    for (const match of text.matchAll(/publicUrl[^+\n]*\+\s*'(\/[^']*)'/g)) {
      const requestPath = concretise(match[1]);
      checked.push(`${name} ${requestPath}`);
      if (!serves('GET', requestPath)) offenders.push(`${name}: ${match[0]} → ${requestPath}`);
    }
  }
  assert.deepEqual(offenders, [], `dead page URL(s): ${offenders.join(' | ')}`);
  // The scan found the builders it claims to have looked at (`billingPageUrl`'s own `${publicUrl}/`).
  assert.ok(checked.length >= 1, `expected at least one publicUrl build under src/, found ${checked.length}`);
});

test('every notice link is a page the member can open', () => {
  // A relative link is prefixed with this service's origin by NotifyClient.absoluteLink (proved in
  // test/notice-link.test.js), so a link that is not a route here is a 404 inside an email.
  const offenders = [];
  const links = [];
  for (const { file, text } of FILES) {
    if (path.basename(file) === 'Router.js') continue;
    const name = path.basename(file);
    for (const match of text.matchAll(/link:\s*('[^']*'|`[^`]*`)/g)) {
      const rawLink = match[1].slice(1, -1);
      if (!rawLink.startsWith('/')) continue; // an absolute URL is another service's page to keep alive
      links.push(`${name} ${rawLink}`);
      if (!serves('GET', concretise(rawLink))) offenders.push(`${name}: link: '${rawLink}'`);
    }
  }
  assert.ok(links.length >= 4, `expected the notice links to be found, saw ${links.length}: ${links.join(', ')}`);
  assert.deepEqual(offenders, [], `dead notice link(s): ${offenders.join(' | ')}`);
});

test('every form on a page posts to a door this service actually opened', () => {
  // The same class of bug as a dead notice link, one layer closer to the money: `public/payments.js` posts a
  // `data-api` form straight at the path written in the markup, so a typo there is not a broken button — it is
  // a "Cancel debit order" that comes back 404 in a red banner, on a page that otherwise renders perfectly and
  // whose tests all pass. The verb comes off the tag (`data-method="PUT"`), because a form that posts to a PUT
  // route is registered as a PUT route; the default is POST, which is what the script sends otherwise.
  const views = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ejs')) views.push({ file: full, text: fs.readFileSync(full, 'utf8') });
    }
  };
  walk(path.join(SRC, 'views'));

  const offenders = [];
  const seen = [];
  for (const { file, text } of views) {
    const name = path.basename(file);
    // `m[0]` is the whole tag; `m[1]` would be the first capture group, and this regex has none, so
    // reading a group out of it quietly makes every form invisible to the scan.
    for (const match of text.matchAll(/<form\b[^>]*>/g)) {
      const tag = match[0];
      const api = /data-api="([^"]+)"/.exec(tag);
      if (!api) continue;
      const method = ((/data-method="([^"]+)"/.exec(tag) || [, 'POST'])[1]).toUpperCase();
      // `<%= c.id %>` is a value the markup knows and this scan does not; the table asks for a digit or any
      // segment, and both readings of a templated slot are the shape the route constraint will be given.
      const requestPath = concretiseEjs(api[1]);
      seen.push(`${name} ${method} ${requestPath}`);
      if (!serves(method, requestPath)) offenders.push(`${name}: <form data-api="${api[1]}"> → ${method} ${requestPath}`);
    }
  }
  // A count alone would only prove the scan is roughly awake. These are the doors the billing page has to
  // reach, by name: pay a bill, consent to a debit order, end one, check out a card, plan a subscription,
  // pick a default card, and the stand-alone checkout on the pending page. If any one of them disappears
  // from the markup — or from the scan, which is how this test itself first reported zero forms — the set
  // stops matching and this line says which door went missing.
  const EXPECTED = [
    'POST /api/mine/rent/pay',
    'POST /api/mine/rent/mandate',
    'POST /api/mine/rent/mandate/cancel',
    'POST /api/mine/checkout',
    'POST /api/mine/subscription',
    'PUT /api/mine/default-card',
  ];
  const seenPairs = new Set(seen.map((entry) => entry.split(' ').slice(1).join(' ')));
  const missing = EXPECTED.filter((pair) => !seenPairs.has(pair));
  assert.deepEqual(missing, [], `form(s) the pages no longer post: ${missing.join(' | ')} (saw ${seen.join(', ')})`);
  assert.deepEqual(offenders, [], `form(s) posting nowhere: ${offenders.join(' | ')}`);
});

/** `<%= something %>` inside a path is the templated cousin of the `${...}` slots `concretise` already folds. */
function concretiseEjs(rawPath) {
  return concretise(rawPath.replace(/<%=[^%]*%>/g, '1'));
}
