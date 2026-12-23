'use strict';

/**
 * The portal's route table, read out of `Portal.js` and matched with the router Express actually uses.
 *
 * This file exists because of one route written into that file as
 * `form('/applications/:id(\d+)/lease', …)` with a *single* backslash. In a single-quoted JavaScript
 * string `\d` is just `d`, so the portal registered `/applications/:id(d+)/lease` — a form button that
 * 404s for every real application id while looking exactly like its neighbours. No controller test
 * could have caught it, because the controller was never the problem; only the table can be checked.
 *
 * So: every registration parses, compiles against `path-to-regexp@0.1` (what Express 4.22 mounts),
 * matches a concrete URL, refuses the wrong one, names a controller the portal actually builds, and
 * renders a view file that exists. The last two tests check a different thing — which *door* a route sits
 * behind. Brief §4 names the destructive few and asks the second factor again for them, and that rule lives
 * in the choice of matcher helper, so the list is restated here and held against the source.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pathToRegexp = require('path-to-regexp');

const SRC_FILE = path.join(__dirname, '..', 'src', 'Portal.js');
const CONTROLLERS = path.join(__dirname, '..', 'src', 'controllers');
const VIEWS = path.join(__dirname, '..', 'src', 'views');
const ROOT = path.join(__dirname, '..', '..', '..');
const source = fs.readFileSync(SRC_FILE, 'utf8');

const DEFAULT_METHOD = { pages: 'get', api: 'get', form: 'post', sensitiveForm: 'post', sensitiveApi: 'delete' };

/**
 * The route literal in its *runtime* form. `\\d` in the file is `\d` in the string, which is the whole
 * point of this test — so the unescape belongs in the parser, not in each assertion.
 */
const unescape = (route) => route.replace(/\\\\/g, '\\');

function registrations(text) {
  const out = [];
  let m;
  const helper = /\b(pages|api|form|sensitiveForm|sensitiveApi)\(\s*'((?:[^'\\]|\\.)+)'\s*,\s*c\.(\w+)\s*,\s*'(\w+)'(?:\s*,\s*'(get|post|put|delete)')?\s*\)/g;
  while ((m = helper.exec(text)) !== null) {
    out.push({
      kind: m[1], route: unescape(m[2]), controller: m[3], action: m[4],
      method: m[5] || DEFAULT_METHOD[m[1]],
    });
  }
  const bare = /\brouter\.(get|post|put|delete|patch)\(\s*'((?:[^'\\]|\\.)+)'/g;
  while ((m = bare.exec(text)) !== null) {
    out.push({ kind: 'router', route: unescape(m[2]), controller: null, action: null, method: m[1] });
  }
  return out;
}

const ROUTES = registrations(source);

/** The controller properties `Portal.js` builds inside `this.controllers`. */
function controllerKeys() {
  const block = source.slice(source.indexOf('this.controllers = {'));
  const end = block.indexOf('\n    };');
  const keys = new Set();
  const entry = /^\s{6}(\w+):\s*new\s+\w+(?:Controller|Pages)\b/gm;
  let m;
  while ((m = entry.exec(end === -1 ? block : block.slice(0, end))) !== null) keys.add(m[1]);
  return keys;
}

/** A concrete URL for a pattern: `:id(\d+)` becomes 17, a bare `:id` becomes a word. */
function concrete(route) {
  return route.replace(/:[A-Za-z_]+\(\\d\+\)/g, '17').replace(/:[A-Za-z_]+/g, 'sample');
}

const matches = (route, url) => pathToRegexp(route, []).test(url);

// ---- the table parses ----------------------------------------------------------------------------

test('the table is read from the source rather than restated here', () => {
  assert.ok(ROUTES.length > 40, `only ${ROUTES.length} registrations parsed`);
  for (const reg of ROUTES) assert.ok(reg.route.startsWith('/'), `${reg.route} is not absolute`);
});

test('the rent routes are registered', () => {
  const shape = (route) => ROUTES.filter((r) => r.route === route)
    .map((r) => [r.kind, r.method, r.controller, r.action]);
  assert.deepEqual(shape('/rent'), [['pages', 'get', 'rent', 'index']]);
  assert.deepEqual(shape('/api/rent'), [['api', 'get', 'rent', 'api']]);
  assert.deepEqual(shape('/applications/:id(\\d+)/lease'), [['form', 'post', 'rent', 'openLedger']],
    'the lease retry is a form post, so the button works with JavaScript off');
});

// ---- every route matches the URL it claims -------------------------------------------------------

test('every route compiles and matches a concrete URL', () => {
  for (const reg of ROUTES) {
    const url = concrete(reg.route);
    assert.ok(matches(reg.route, url), `${reg.method.toUpperCase()} ${reg.route} must match ${url}`);
  }
});

test('a numeric route refuses a non-numeric id, which is what the backslash is for', () => {
  const lease = ROUTES.find((r) => r.route === '/applications/:id(\\d+)/lease');
  assert.ok(lease, 'the lease route is registered');
  assert.ok(matches(lease.route, '/applications/6/lease'));
  assert.ok(!matches(lease.route, '/applications/abc/lease'));
  assert.ok(!matches(lease.route, '/applications/d/lease'), 'a lost backslash would let this one through');
  assert.ok(!matches(lease.route, '/applications/6/chat'));
});

test('no route is registered twice for the same method', () => {
  const seen = new Map();
  for (const reg of ROUTES) {
    const key = `${reg.method} ${reg.route}`;
    assert.ok(!seen.has(key), `${key} is registered by ${seen.get(key)} and ${reg.kind}`);
    seen.set(key, reg.kind);
  }
});

test('every registration names a controller the portal builds', () => {
  const built = controllerKeys();
  assert.ok(built.has('rent') && built.has('applications'), `controllers parsed: ${[...built].join(', ')}`);
  for (const reg of ROUTES) {
    if (!reg.controller) continue;
    assert.ok(built.has(reg.controller),
      `${reg.method.toUpperCase()} ${reg.route} → c.${reg.controller}, which Portal.js never builds`);
  }
});

/**
 * Brief §4's designated sensitive actions: a record is destroyed or a relationship ends, and nothing on the
 * screen afterwards puts it back. `Portal.js` names them the same way — one line each, by route — so a new
 * destructive route has to be added in both places, which is the point.
 */
const DESTRUCTIVE = [
  '/contracts/:id(\\d+)/revoke',
  '/housing/buildings/:id(\\d+)/delete',
  '/housing/floors/:id(\\d+)/delete',
  '/housing/beds/:id(\\d+)/delete',
  '/housing/allocations/:id(\\d+)/cancel',
  '/properties/:id/delete',
  '/api/properties/:id',
];

/** Deletions the host can simply redo, so §4 does not cover them and the ordinary door is right. */
const REVERSIBLE_DELETES = ['/api/blocks/:id', '/api/photos/:id', '/api/property-photos/:id'];

const sensitiveRoutes = () => new Set(
  ROUTES.filter((r) => r.kind === 'sensitiveForm' || r.kind === 'sensitiveApi').map((r) => r.route)
);

test('the destructive few stand behind a fresh second factor', () => {
  const gated = sensitiveRoutes();
  assert.ok(gated.size >= DESTRUCTIVE.length, `only ${gated.size} sensitive registrations parsed`);
  for (const route of DESTRUCTIVE) {
    assert.ok(gated.has(route), `${route} destroys something and is not on a sensitive door`);
  }
});

test('a destructive route is closed on every door the client can use', () => {
  const gated = sensitiveRoutes();
  assert.ok(gated.has('/properties/:id/delete') && gated.has('/api/properties/:id'),
    'the HTML form and the JSON route are two ways to the same DELETE; one open door reopens it for both');
  assert.deepEqual([...gated].sort(), [...DESTRUCTIVE].sort(),
    'the fresh door asks for exactly the named few — a block lifted or a photo handed back is redoable, so asking twice a day is friction, not protection');
  for (const route of REVERSIBLE_DELETES) {
    const reg = ROUTES.find((r) => r.route === route && r.method === 'delete');
    assert.ok(reg, `${route} is still registered`);
    assert.equal(reg.kind, 'api', `${route} is reversible and belongs on the ordinary API door`);
  }
});

test('no route pattern in the file lost its backslash', () => {
  // Spelled against the file's own text, not against a string: a correct pattern is the four characters
  // `(`, `\`, `\`, `d` and a broken one is `(`, `\`, `d`, which is why both regexes below look awkward.
  const broken = source.split('\n')
    .map((line, i) => ({ n: i + 1, line }))
    .filter(({ line }) => /\(\\d/.test(line));
  assert.deepEqual(broken.map((x) => x.n), [], 'a route needs (\\d) in the file to be (\\d) at runtime');
  assert.ok(/\(\\\\d\+\)/.test(source), 'the file does hold the doubled form, so the check above is not vacuous');
});

test('every view a controller renders exists on disk', () => {
  const views = new Set();
  for (const file of fs.readdirSync(CONTROLLERS)) {
    const text = fs.readFileSync(path.join(CONTROLLERS, file), 'utf8');
    let m;
    const call = /res\.render\(\s*'([\w/.-]+)'/g;
    while ((m = call.exec(text)) !== null) views.add(`${m[1]} (${file})`);
  }
  assert.ok(views.size > 10, `only ${views.size} render calls found`);
  /*
   * Two roots, because `core/App.js:45` installs two: `app.set('views', [paths.views, paths.sharedViews])`.
   * The lease desk is one markup rendered by two services — ops at `/agreements`, portal at `/leases` — so its
   * three views live in `shared/ui/views/leases/` and are found only by the second entry. Checking the service's
   * own tree alone reported `leases/desk` missing while the page rendered, which is the same kind of lie the
   * backslash test above exists to catch: a reading of the source that disagrees with what the app does.
   *
   * SHARED_VIEWS is spelled from the repository root rather than read from Config, because a deployed docroot has
   * no repository above it and this file must answer for the checkout. CI bundles `shared/ui` into each service
   * (`.github/workflows/_service-node.yml:85-88`) and `core/Config.js:219` looks for that copy second, so the
   * deployed path is the one this test cannot see — which is what the render probe in the runbook is for.
   */
  const SHARED_VIEWS = path.join(__dirname, '..', '..', '..', 'shared', 'ui', 'views');
  const roots = [VIEWS, SHARED_VIEWS];
  let sharedHits = 0;
  for (const entry of views) {
    const name = entry.split(' ')[0];
    const where = roots.filter((root) => fs.existsSync(path.join(root, `${name}.ejs`)));
    assert.ok(where.length, `${entry} has no ${name}.ejs under ${roots.map((r) => path.relative(ROOT, r)).join(' or ')}`);
    if (where[0] === SHARED_VIEWS) sharedHits += 1;
  }
  assert.ok(sharedHits > 0, 'the second root found nothing, so this test is not actually reading App.js');
});

test('the sidebar offers the pages the table serves', () => {
  const sidebar = fs.readFileSync(path.join(VIEWS, 'partials', 'sidebar.ejs'), 'utf8');
  const hrefs = [...sidebar.matchAll(/href:\s*'([^']+)'/g)].map((m) => m[1]);
  const served = new Set(ROUTES.filter((r) => r.kind === 'pages').map((r) => concrete(r.route)));
  for (const href of hrefs) {
    if (href.startsWith('http')) continue;
    assert.ok(served.has(href) || served.has(concrete(href)), `/rent rail points at ${href}, which is not a page route`);
  }
  assert.ok(hrefs.includes('/rent'), 'the rent ledger is reachable from the rail');
});
