'use strict';

/**
 * The staff URLs that moved to Operations (§8) must keep answering.
 *
 * A reviewer's bookmark, a line in an ops runbook and a link inside an old notification all point at
 * `staff.accofinder.test/review`. Operations becoming authoritative cannot be allowed to mean "those links died",
 * so this desk answers them with a permanent redirect that carries the query string, and answers the write
 * endpoints with a refusal that names where the action went. These tests are the difference between that claim and
 * a regression: each case drives the real handler with the request the browser would make.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { Config } = require('../src/core/Config');
const { MovedController } = require('../src/controllers/MovedController');

const SRC = path.join(__dirname, '..', 'src');

const OPS = 'http://ops.accofinder.test';
const moved = new MovedController({ config: { opsUrl: OPS } });

/** The two pieces of the Express response a redirect touches, and nothing else. */
function capture(req) {
  const out = { status: null, url: null, headers: {}, query: req.query || {} };
  const res = {
    set: (k, v) => { out.headers[k.toLowerCase()] = v; return res; },
    redirect: (status, url) => { out.status = status; out.url = url; return res; },
  };
  return { res, out };
}

test('a moved page 301s to Operations and keeps the query string', () => {
  const cases = [
    ['reviewQueue', '/review', `${OPS}/admin/review`],
    ['users', '/users', `${OPS}/admin/users`],
    ['providers', '/providers', `${OPS}/admin/providers`],
    ['audit', '/audit', `${OPS}/admin/audit`],
  ];
  for (const [handler, from, to] of cases) {
    const req = { originalUrl: `${from}?status=submitted&q=clare%20bay&page=2`, params: {} };
    const { res, out } = capture(req);
    moved[handler](req, res);
    assert.equal(out.status, 301, `${from} is a permanent move`);
    assert.equal(out.url, `${to}?status=submitted&q=clare%20bay&page=2`, `${from} carries the filters`);
    assert.equal(out.headers['cache-control'], 'no-store', 'a staff search phrase is not redirect-cache material');
  }
});

test('every moved page keeps its id segment and its query together', () => {
  const req = { originalUrl: '/users/54?notice=Saved', params: { id: '54' } };
  const { res, out } = capture(req);
  moved.user(req, res);
  assert.equal(out.url, `${OPS}/admin/users/54?notice=Saved`);

  const req2 = { originalUrl: '/review/44?tab=history', params: { id: '44' } };
  const { res: res2, out: out2 } = capture(req2);
  moved.reviewDetail(req2, res2);
  assert.equal(out2.url, `${OPS}/admin/review/44?tab=history`);
});

test('a URL with no query does not grow an empty question mark', () => {
  const req = { originalUrl: '/audit', params: {} };
  const { res, out } = capture(req);
  moved.audit(req, res);
  assert.equal(out.url, `${OPS}/admin/audit`);
});

test('the JSON twins of the moved reads redirect to the Operations API', () => {
  const cases = [
    ['apiReviewQueue', { originalUrl: '/api/review-queue?limit=50', params: {} }, `${OPS}/api/admin/review?limit=50`],
    ['apiReview', { originalUrl: '/api/review/44', params: { id: '44' } }, `${OPS}/api/admin/review/44`],
    ['apiUsers', { originalUrl: '/api/users?q=sipho', params: {} }, `${OPS}/api/admin/users?q=sipho`],
    ['apiUser', { originalUrl: '/api/users/54', params: { id: '54' } }, `${OPS}/api/admin/users/54`],
    ['apiProviderQueue', { originalUrl: '/api/provider-queue?state=pending', params: {} }, `${OPS}/api/admin/providers?state=pending`],
    ['apiProvider', { originalUrl: '/api/providers/61', params: { user_id: '61' } }, `${OPS}/api/admin/providers/61`],
    ['apiAudit', { originalUrl: '/api/audit?page=3', params: {} }, `${OPS}/api/admin/audit?page=3`],
  ];
  for (const [handler, req, want] of cases) {
    const { res, out } = capture(req);
    moved[handler](req, res);
    assert.equal(out.status, 301, handler);
    assert.equal(out.url, want, handler);
  }
});

test('a moved write is refused with 410 and names the Operations endpoint', () => {
  const cases = [
    ['apiDecide', { originalUrl: '/api/review/44', params: { listing_id: '44' } }, '/api/admin/review/44'],
    ['apiSuspend', { originalUrl: '/api/users/54/suspend', params: { id: '54' } }, '/api/admin/users/54/suspend'],
    ['apiUnsuspend', { originalUrl: '/api/users/54/unsuspend', params: { id: '54' } }, '/api/admin/users/54/unsuspend'],
    ['apiVerify', { originalUrl: '/api/users/54/verify', params: { id: '54' } }, '/api/admin/users/54/verify'],
    ['apiUnverify', { originalUrl: '/api/users/54/unverify', params: { id: '54' } }, '/api/admin/users/54/unverify'],
    ['apiSetRole', { originalUrl: '/api/users/54/set-role', params: { id: '54' } }, '/api/admin/users/54/set-role'],
    ['apiVerifyProvider', { originalUrl: '/api/providers/61/verify', params: { user_id: '61' } }, '/api/admin/providers/61/verify'],
  ];
  for (const [handler, req, to] of cases) {
    let err = null;
    moved[handler](req, {}, (e) => { err = e; });
    assert.ok(err, `${handler} reaches the error middleware`);
    assert.equal(err.status, 410, `${handler} is gone, not moved-silently`);
    assert.equal(err.code, 'moved_to_operations');
    assert.equal(err.details.moved_to, OPS + to, `${handler} says where`);
    assert.match(err.message, /Operations console/);
  }
});

test('the redirect target cannot be aimed at another host', () => {
  // A caller controls the path after /users/ and the whole query string. Neither may change the origin.
  for (const raw of [
    '/users/../admin/users?x=1', '/users?next=//evil.example', '/users#frag',
    '/users?q=http://evil.example/',
  ]) {
    const req = { originalUrl: raw, params: { id: '7' } };
    const { res, out } = capture(req);
    moved.users(req, res);
    const url = new URL(out.url);
    assert.equal(url.origin, OPS, `${raw} stays on Operations`);
    assert.equal(url.pathname, '/admin/users');
  }
});

test('CF_OPS decides where the old URLs send people', () => {
  // Config reads its settings from process.env (with the desk's .env underneath), so the switch is made there.
  const had = Object.prototype.hasOwnProperty.call(process.env, 'CF_OPS');
  const previous = process.env.CF_OPS;
  process.env.CF_OPS = 'https://ops.accofinder.com/';
  let config;
  try {
    config = new Config();
  } finally {
    if (had) process.env.CF_OPS = previous;
    else delete process.env.CF_OPS;
  }
  assert.equal(config.opsUrl, 'https://ops.accofinder.com', 'a trailing slash is trimmed once');
  const desk = new MovedController({ config });
  const req = { originalUrl: '/users?q=a', params: {} };
  const { res, out } = capture(req);
  desk.users(req, res);
  assert.equal(out.url, 'https://ops.accofinder.com/admin/users?q=a');
});

/**
 * The route table, read as text: a redirect can only protect a URL that is still registered.
 * This is what catches the quiet failure — someone deleting a line from Router.js and leaving the handler behind.
 */
test('every moved URL is registered on the staff router', () => {
  // Router.js constrains its id segments to digits — `:id(\d+)` in the file. String.raw keeps that literal readable
  // without quadruple escaping, and stripping it lets the MovedController lists stay the readable public shape.
  const router = fs.readFileSync(path.join(SRC, 'core', 'Router.js'), 'utf8')
    .split(String.raw`(\\d+)`).join('');
  const patterns = {
    ...Object.fromEntries(MovedController.PAGES.map((p) => [p, `this.http.get('${p}`])),
    ...Object.fromEntries(MovedController.READS.map((p) => [p, `this.http.get('${p}`])),
  };
  for (const [url, needle] of Object.entries(patterns)) {
    assert.ok(router.includes(needle), `${url} still answers (looked for ${needle})`);
  }
  for (const url of MovedController.WRITES) {
    assert.ok(router.includes(`this.http.post('${url}`), `${url} still refuses instead of acting`);
  }
});

test('the moved surfaces are gone from this desk, so one console owns them', () => {
  for (const gone of [
    'controllers/ReviewController.js', 'controllers/UserController.js', 'controllers/ProviderController.js',
    'controllers/AuditController.js', 'services/ReviewService.js', 'services/UserAdminService.js',
    'services/ProviderService.js', 'core/NotifyClient.js', 'models/ReviewDecision.js',
    'views/review_queue.ejs', 'views/review_detail.ejs', 'views/users.ejs', 'views/user_detail.ejs',
    'views/providers.ejs', 'views/audit.ejs',
  ]) {
    assert.equal(fs.existsSync(path.join(SRC, gone)), false, `services/staff/src/${gone} must not exist after §8`);
  }
  // The browser half of moderation went with the server half: a form here that posts to /api/review/:id would
  // now be a form that posts to a 410. Comments are stripped first — this file *explains* the endpoints it no
  // longer calls, and a substring scan would read that prose as code.
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'staff.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/\/api\/review\//.test(js), false, 'staff.js must not submit a decision any more');
  assert.equal(/\/api\/users\//.test(js), false, 'staff.js must not suspend or verify a member any more');
});

test('one desk moves a listing row: staff holds no write SQL for the lifecycle', () => {
  // The transitional read-through used to carry a guarded `transition()` — an UPDATE on listings.listing plus the
  // history and outbox inserts. Nothing called it (MarketGateway.transition has no fallback by design), and a second
  // implementation of the lifecycle is how two consoles end up deciding the same row twice, so it went with the
  // moderation routes rather than waiting to be discovered as a latent path.
  const files = [
    'legacy/LegacyMarketSource.js', 'gateways/MarketGateway.js', 'repositories/ReviewRepo.js',
    'repositories/UserAdminRepo.js', 'services/AccommodationService.js', 'services/ListingService.js',
    'services/DashboardService.js', 'services/MaintenanceService.js',
  ];
  const WRITE = /\b(UPDATE|DELETE\s+FROM)\b|INSERT\s+INTO\b/i;
  for (const file of files) {
    const lines = fs.readFileSync(path.join(SRC, file), 'utf8').split('\n')
      // A docblock line is prose about a statement, not a statement: the same distinction that keeps the staff.js
      // scan above honest.
      .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line))
      .filter((line) => WRITE.test(line));
    assert.deepEqual(lines, [], `${file} must not write platform rows from this desk`);
  }
});

test('what stayed on staff is still registered, and still guarded', () => {
  const router = fs.readFileSync(path.join(SRC, 'core', 'Router.js'), 'utf8');
  for (const url of ['/', '/listings', '/maintenance', '/api/dashboard', '/api/listings', '/api/maintenance', '/api/events']) {
    assert.ok(router.includes(`'${url}'`), `${url} is this desk's own`);
  }
  assert.ok(router.includes('h(events.outbox)'), 'the §3.4 outbox keeps its machine endpoint here');
});
