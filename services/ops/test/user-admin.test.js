'use strict';

/**
 * The member register on the administration desk (roles brief §8, and §5's multi-role cases).
 *
 * Two questions are under test, and they are the two the migration was for.
 *
 * 1. **Does a row show what an account may do?** `role` is one word and an account can hold two desks, so the
 *    register has to read grants rather than the mirror. The cases below hand the service accounts whose words and
 *    grants agree, disagree, and disagree in the direction that used to leak (a host who was also a provider, whose
 *    provider grant was revoked while the word stayed `provider`).
 * 2. **Can an ordinary staff member change somebody?** The old desk split reads (staff) from destructive writes
 *    (admin) and ops flattened everything to one door. The guard cases drive the real middleware with fake
 *    requests, because "the tab is hidden" is not an authorization rule.
 *
 * Nothing here opens a socket: identity calls and the audit table are fakes, which is also what makes the refused
 * audit row testable — it is a write that only happens when a peer says no.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { UserAdminService } = require('../src/services/UserAdminService');
const { UserAdminController } = require('../src/controllers/UserAdminController');
const { SessionAuth } = require('../src/core/SessionAuth');
const { HttpError } = require('../src/core/HttpError');
const { IdentityClient } = require('../src/core/IdentityClient');

const CONFIG = {
  port: 3700,
  accountUrl: 'http://127.0.0.1:8000',
  cookieName: 'cf_session',
  opsCapabilities: ['host', 'ops', 'staff', 'admin'],
  backOfficeCapabilities: ['staff', 'admin'],
  backOfficeRoles: ['staff', 'admin'],
  adminCapabilities: ['admin'],
  adminRoles: ['admin'],
  opsRoles: ['landlord', 'manager', 'housekeeper', 'agency', 'admin'],
  loginUrl: (next) => `http://127.0.0.1:8000/login?next=${encodeURIComponent(next)}`,
};

function logger() {
  const lines = [];
  return {
    lines,
    info: (m) => lines.push(['info', m]),
    warn: (m) => lines.push(['warn', m]),
    error: (m) => lines.push(['error', m]),
    debug: () => {},
  };
}

/** An account card exactly as `/api/internal/users/:id` returns one: the word plus the grant columns. */
function card(over = {}) {
  return {
    id: 412,
    email: 'sipho@example.test',
    full_name: 'Sipho Ndlovu',
    phone: '0821234567',
    role: 'seeker',
    is_verified: true,
    is_suspended: false,
    can_host: false,
    can_provider: false,
    created_at: '2026-11-02 09:14:00',
    ...over,
  };
}

function harness(opts = {}) {
  const log = logger();
  const calls = { admin: [], verified: [], search: [], user: [], applications: [] };
  const identity = {
    async search(params) {
      calls.search.push(params);
      if (opts.noDirectory) return null;
      const rows = (opts.rows || []).map((r) => ({ ...r }));
      return { users: rows, total: opts.total === undefined ? rows.length : opts.total, source: 'identity' };
    },
    async user(id) {
      calls.user.push(id);
      if (opts.notFound) return null;
      const found = (opts.rows || []).find((r) => String(r.id) === String(id));
      return found || (opts.row ? { ...opts.row, id: Number(id) } : null);
    },
    async users(ids) {
      const map = new Map();
      for (const id of [...new Set((ids || []).filter(Boolean).map(String))]) {
        map.set(id, { id: Number(id), full_name: `Admin ${id}`, email: `admin${id}@accfinder.test` });
      }
      return map;
    },
    async userApplications(userId) {
      calls.applications.push(userId);
      if (opts.appThrows) throw new Error('applications endpoint missing');
      return opts.applications === undefined ? null : opts.applications;
    },
    async admin(user_id, payload) {
      calls.admin.push({ user_id, ...payload });
      if (opts.adminFails) {
        throw new HttpError(403, 'not_allowed', 'account says no: reason is required');
      }
      return { ok: true, path: `admin:${payload.action}`, user: opts.row };
    },
    async setVerified({ userId, verified, adminId }) {
      calls.verified.push({ userId, verified, adminId });
      if (opts.adminFails) throw new HttpError(502, 'identity_action_unsupported', 'no such endpoint');
      return { ok: true, path: 'internal:set_verified' };
    },
  };
  const adminLog = {
    rows: [],
    fail: !!opts.failLog,
    async record(row) {
      if (this.fail) throw new Error('staff schema is read-only to this role');
      this.rows.push(row);
      return { id: this.rows.length, at: new Date() };
    },
    async forTarget() { return opts.history || []; },
    async feed() { return opts.history || []; },
    async feedCount() { return (opts.history || []).length; },
  };
  const svc = new UserAdminService({ identity, adminLog, config: CONFIG, logger: log });
  return { svc, identity, adminLog, calls, log };
}

// ------------------------------------------------------- what a row says about an account

test('an account with no grant reads as a plain member, whatever it is called', () => {
  const { svc } = harness();
  const row = svc.decorate(card({ role: 'seeker' }));
  assert.deepEqual(row.capabilities, []);
  assert.equal(row.holds_host, false);
  assert.equal(row.holds_provider, false);
  assert.equal(row.is_back_office, false);
  assert.equal(row.state_label, 'active');
});

test('each grant is its own chip: host, provider, and both at once', () => {
  const { svc } = harness();
  const host = svc.decorate(card({ role: 'landlord', can_host: true }));
  const provider = svc.decorate(card({ role: 'provider', can_provider: true }));
  const both = svc.decorate(card({ role: 'landlord', can_host: true, can_provider: true }));

  assert.deepEqual(host.capabilities, ['host']);
  assert.deepEqual(provider.capabilities, ['provider']);
  assert.deepEqual(both.capabilities.sort(), ['host', 'provider']);
  assert.equal(both.holds_host, true, 'a second grant must not overwrite the first');
  assert.equal(both.holds_provider, true);
});

test('the identity payload’s own capability list wins over the word', () => {
  const { svc } = harness();
  const row = svc.decorate(card({ role: 'seeker', capabilities: ['host', 'provider'] }));
  assert.deepEqual(row.capabilities.sort(), ['host', 'provider']);
  assert.equal(row.holds_host, true);
});

test('a revoked grant is gone from the row even while the role word still names it', () => {
  // This is §11.4's leak in register form: approve host and provider, revoke provider, and the account is still
  // labelled `provider`. The row must show the grant that exists, not the word that survived.
  const { svc } = harness();
  const row = svc.decorate(card({ role: 'provider', can_host: true, can_provider: false }));
  assert.deepEqual(row.capabilities, ['host']);
  assert.equal(row.holds_provider, false, 'the word must not resurrect a revoked desk');
  assert.equal(row.holds_host, true);
  assert.equal(row.role, 'provider', 'the word is still shown, so the mismatch is visible rather than silent');
});

test('staff and admin are separate tiers on the same account', () => {
  const { svc } = harness();
  const reviewer = svc.decorate(card({ role: 'staff' }));
  const owner = svc.decorate(card({ role: 'admin' }));
  assert.deepEqual(reviewer.capabilities, ['staff']);
  assert.deepEqual(owner.capabilities.sort(), ['admin', 'staff']);
  assert.equal(reviewer.is_back_office, true);
  assert.equal(owner.is_back_office, true);
});

test('a suspended account is labelled suspended, not merely unverified', () => {
  const { svc } = harness();
  const row = svc.decorate(card({ role: 'landlord', can_host: true, is_suspended: true, is_verified: false }));
  assert.equal(row.state_label, 'suspended');
  assert.equal(row.holds_host, true, 'suspension closes the account, it does not rewrite the grants');
});

// ---------------------------------------------------------------------- the list page

test('the role filter is validated against the whole vocabulary this desk manufactures', async () => {
  const { svc, calls } = harness({ rows: [] });
  await svc.search({ role: 'housekeeper' });
  assert.equal(calls.search[0].role, 'housekeeper');

  const other = harness({ rows: [] });
  await other.svc.search({ role: 'wizard' });
  assert.equal(other.calls.search[0].role, '', 'an unknown word is dropped, not passed through');
});

test('a capability filter is a question for the register, not a trim of whatever page arrived', async () => {
  const rows = [
    card({ id: 1, role: 'landlord', can_host: true, full_name: 'Host Only' }),
    card({ id: 2, role: 'provider', can_provider: true, full_name: 'Provider Only' }),
    card({ id: 3, role: 'landlord', can_host: true, can_provider: true, full_name: 'Both Desks' }),
  ];
  const { svc } = harness({ rows, total: 99 });
  const out = await svc.search({ capability: 'host' });

  // The rows the register answers with are the rows shown, and the count with them. Filtering this page down to
  // the hosts it happened to carry used to report `total: 2` against a population of 99, so a reviewer could not
  // tell "two hosts" from "two of the hosts on page 1" (#59).
  assert.deepEqual(out.rows.map((r) => r.id), [1, 2, 3]);
  assert.equal(out.total, 99);
  assert.equal(out.pages, 4);
  assert.equal(out.capability, 'host', 'the filter is echoed so the page can say what it asked for');

  // Which means it has to reach the identity service rather than die at this boundary.
  const asked = [];
  const seenHeaders = [];
  const client = new IdentityClient({
    config: { internalSecret: 'probe', accountApi: 'http://127.0.0.1:8000', sessionCacheMs: 0, sessionCacheMax: 8 },
    logger: logger(),
    http: {
      get: async (path, headers, opts) => {
        asked.push({ path, query: opts && opts.query });
        seenHeaders.push(headers);
        return { status: 200, data: { users: [], total: 0 } };
      },
    },
  });
  await client.search({ q: 'sipho', role: 'landlord', capability: 'host', page: 2 });
  assert.equal(asked[0].path, '/api/internal/users');
  assert.deepEqual(Object.keys(asked[0].query).sort(),
    ['capability', 'page', 'per_page', 'q', 'role', 'suspended', 'verified']);
  assert.equal(asked[0].query.capability, 'host');
  assert.equal(seenHeaders[0]['X-Internal-Token'], 'probe', 'the directory read is authenticated, not anonymous');

  // An unknown token is dropped by the caller (see `the register only answers for words it knows` below), and an
  // absent one sends nothing the peer has to explain away.
  await client.search({});
  assert.equal(asked[1].query.capability, '', 'no filter is a blank parameter, not a missing key with a stale value');
});

test('a directory that is not there is reported as an outage, not as an empty register', async () => {
  const { svc } = harness({ noDirectory: true });
  await assert.rejects(() => svc.search({}), (err) => {
    assert.equal(err.status, 502);
    assert.equal(err.code, 'directory_unavailable');
    assert.match(err.message, /api\/internal\/users/);
    return true;
  });
});

// --------------------------------------------------------------------- one account page

test('the account page pairs the grants with the applications that produced them', async () => {
  const applications = {
    host: { kind: 'host', state: 'approved', application: { id: 8, kind: 'host', status: 'approved', submitted_at: '2026-11-01', decided_at: '2026-11-02', document: null } },
    provider: { kind: 'provider', state: 'not_started', application: null },
  };
  const { svc } = harness({ row: card({ role: 'landlord', can_host: true }), applications });
  const profile = await svc.profile('412');

  assert.deepEqual(profile.user.capabilities, ['host']);
  assert.equal(profile.applications.length, 2);
  const host = profile.applications.find((a) => a.kind === 'host');
  const provider = profile.applications.find((a) => a.kind === 'provider');
  assert.equal(host.status, 'approved');
  assert.equal(host.id, 8, 'the reviewer needs the application number to open the decision');
  assert.equal(provider.status, 'not_started', 'never asking is its own answer');
});

test('an applications read that fails still opens the account page', async () => {
  const { svc, log } = harness({ row: card({ role: 'landlord', can_host: true }), appThrows: true });
  const profile = await svc.profile('412');
  assert.deepEqual(profile.applications, []);
  assert.ok(log.lines.some(([lvl, m]) => lvl === 'warn' && /applications read failed/.test(m)));
});

test('a non-numeric account number is not sent to the identity service', async () => {
  const { svc, calls } = harness({ row: card() });
  assert.equal(await svc.find('412; DROP TABLE'), null);
  assert.equal(await svc.find(''), null);
  assert.equal(calls.user.length, 0);
});

// ---------------------------------------------------------------------------- the writes

test('a suspension is one identity call and one audit row, and the row names the grants left standing', async () => {
  const { svc, calls, adminLog } = harness({
    row: card({ role: 'landlord', can_host: true, can_provider: true, is_suspended: true }),
  });
  const out = await svc.act({ admin: { id: 11, role: 'admin' }, action: 'suspend', targetId: '412', reason: 'Fraud' });

  assert.equal(calls.admin[0].user_id, '412');
  assert.equal(calls.admin[0].action, 'suspend');
  assert.equal(calls.admin[0].admin_id, 11, 'the row must be attributable (§6)');
  assert.equal(calls.admin[0].reason, 'Fraud');
  assert.equal(out.ok, true);
  assert.equal(adminLog.rows.length, 1);
  assert.equal(adminLog.rows[0].ok, true);
  assert.match(adminLog.rows[0].detail, /capabilities=host\+provider/);
  assert.match(out.message, /revoked their sessions/, 'the admin is told what suspension does, not just that it worked');
});

test('a refused write still lands in the audit log and still throws', async () => {
  const { svc, adminLog } = harness({ row: card(), adminFails: true });
  await assert.rejects(
    () => svc.act({ admin: { id: 11, role: 'admin' }, action: 'suspend', targetId: '412', reason: 'x' }),
    (err) => {
      assert.equal(err.status, 403);
      return true;
    },
  );
  assert.equal(adminLog.rows.length, 1);
  assert.equal(adminLog.rows[0].ok, false);
  assert.match(adminLog.rows[0].detail, /not_allowed: account says no/);
});

test('a lost audit row does not turn a successful suspension into an error', async () => {
  const { svc, log } = harness({ row: card({ role: 'landlord', can_host: true }), failLog: true });
  const out = await svc.act({ admin: { id: 11, role: 'admin' }, action: 'suspend', targetId: '412', reason: 'x' });
  assert.equal(out.ok, true, 'the identity change happened; the register must not pretend otherwise');
  assert.ok(log.lines.some(([lvl, m]) => lvl === 'error' && /user_admin_log write failed/.test(m)));
});

test('only the words account itself accepts can be set, and the attempt is logged either way', async () => {
  const { svc, calls, adminLog } = harness({ row: card() });
  await assert.rejects(
    () => svc.act({ admin: { id: 11, role: 'admin' }, action: 'set_role', targetId: '412', role: 'wizard' }),
    (err) => err.status === 400,
  );
  assert.equal(calls.admin.length, 0, 'the identity service is not asked to store a word it does not know');
  assert.equal(adminLog.rows[0].ok, false);
});

test('verification is written through the identity service, never through the register’s own database', async () => {
  const { svc, calls, identity } = harness({ row: card({ role: 'landlord', can_host: true }) });
  const spy = identity.setVerified.bind(identity);
  let used = 0;
  identity.setVerified = async (arg) => { used += 1; return spy(arg); };

  await svc.act({ admin: { id: 11, role: 'admin' }, action: 'verify', targetId: '412' });
  assert.equal(used, 1);
  assert.equal(calls.admin.length, 0, 'verify is a §4 endpoint of its own, not an admin action payload');
});

test('an unknown action never reaches the identity service', async () => {
  const { svc, calls } = harness({ row: card() });
  await assert.rejects(
    () => svc.act({ admin: { id: 11 }, action: 'delete', targetId: '412' }),
    (err) => err.status === 400 && err.code === 'bad_action',
  );
  assert.equal(calls.admin.length, 0);
});

// ------------------------------------------------------------------------ the two tiers

function auth(user, opts = {}) {
  const log = logger();
  const identity = { async validate() { return user; } };
  const config = { ...CONFIG, ...opts.config };
  return new SessionAuth({ identity, config, logger: log });
}

function fakeReq(user, url = '/admin/users/412/suspend') {
  return {
    user,
    originalUrl: url,
    protocol: 'http',
    headers: { 'x-forwarded-host': 'ops.accofinder.test', cookie: 'cf_session=' + 'a'.repeat(64) },
    get: () => 'ops.accofinder.test',
  };
}

function fakeRes() {
  return {
    httpStatus: 200,
    body: null,
    redirectUrl: null,
    locals: {},
    status(v) { this.httpStatus = v; return this; },
    render(view, data) { this.body = { view, ...data }; return this; },
    redirect(codeOrUrl, url) {
      if (typeof codeOrUrl === 'string') { this.httpStatus = 302; this.redirectUrl = codeOrUrl; }
      else { this.httpStatus = codeOrUrl; this.redirectUrl = url; }
      return this;
    },
    json(data) { this.body = data; return this; },
  };
}

async function run(guard, user, url) {
  const a = auth(user);
  const req = fakeReq(user, url);
  const res = fakeRes();
  const out = { req, res, nextCalled: false, error: null };
  // The API tiers answer through `next(err)` — the app's error handler writes the JSON — so the harness has to
  // read the error from there rather than expect the middleware to throw.
  await a[guard]()(req, res, (err) => {
    if (err) { out.error = err; return; }
    out.nextCalled = true;
  });
  return out;
}

const HOST = card({ id: 5, role: 'landlord', can_host: true });
const REVIEWER = card({ id: 9, role: 'staff' });
const ADMIN = card({ id: 11, role: 'admin' });

test('a landlord with a host desk cannot open the register at all', async () => {
  const { res, nextCalled } = await run('requireBoardPage', HOST);
  assert.equal(nextCalled, false);
  assert.equal(res.httpStatus, 403);
  assert.equal(res.body.view, 'forbidden');
  assert.equal(res.body.reason, 'board');
});

test('a staff reviewer may read the register but may not relabel an account', async () => {
  const read = await run('requireBoardPage', REVIEWER);
  assert.equal(read.nextCalled, true, 'reading the member list is the reviewer’s job');

  const write = await run('requireAdminPage', REVIEWER);
  assert.equal(write.nextCalled, false);
  assert.equal(write.res.httpStatus, 403);
  assert.equal(write.res.body.view, 'forbidden');
});

test('an administrator passes both tiers, and a staff account is still marked non-admin on the page', async () => {
  const admin = await run('requireBoardPage', ADMIN);
  assert.equal(admin.req.isAdmin, true);
  const reviewer = await run('requireBoardPage', REVIEWER);
  assert.equal(reviewer.req.isAdmin, false, 'the view hides the role form on the same fact the guard uses');
});

test('the API tiers answer with an error rather than rendering a page', async () => {
  const reviewer = await run('requireAdminApi', REVIEWER);
  assert.equal(reviewer.nextCalled, false);
  assert.ok(reviewer.error instanceof HttpError, 'the JSON guard hands the app an HttpError, never HTML');
  assert.equal(reviewer.error.status, 403);
  assert.match(reviewer.error.message, /administrator/i);
  assert.equal(reviewer.res.body, null);

  const host = await run('requireBoardApi', HOST);
  assert.equal(host.error.status, 403, 'a host cannot read the register over the API either');
});

test('a suspended administrator is stopped by every tier, including the write tier', async () => {
  const suspended = { ...ADMIN, is_suspended: true };
  const board = await run('requireBoardApi', suspended);
  const admin = await run('requireAdminApi', suspended);
  assert.equal(board.error.code, 'account_suspended');
  assert.equal(admin.error.code, 'account_suspended');
});

test('anonymous reaches the sign-in page with the filtered register as ?next=', async () => {
  const a = auth(null);
  const req = fakeReq(null, '/admin/users?capability=host&page=3');
  req.user = null;
  const res = fakeRes();
  await a.requireBoardPage()(req, res, () => {});
  assert.match(res.redirectUrl, /^http:\/\/127\.0\.0\.1:8000\/login\?next=/);
  assert.ok(
    decodeURIComponent(res.redirectUrl).includes('/admin/users?capability=host&page=3'),
    'the filter is part of the destination, so signing in does not lose the queue',
  );
});

test('the legacy role word still opens the door when a payload carries no capability list', async () => {
  // An older identity service answers without `capabilities` or the grant columns. The word is the fallback, and
  // without it a deploy-order problem would lock the register's own administrators out (§3: compatibility).
  const wordOnly = { id: 11, role: 'admin', email: 'a@b.test' };
  const board = await run('requireBoardPage', wordOnly);
  assert.equal(board.nextCalled, true);
  const write = await run('requireAdminPage', wordOnly);
  assert.equal(write.nextCalled, true);
});

// --------------------------------------------------------------------------- the controller

test('a posted write redirects with the sentence and the filter that was open', async () => {
  const { svc, adminLog } = harness({ row: card({ role: 'landlord', can_host: true, is_suspended: true }) });
  const c = new UserAdminController({ users: svc });
  const res = fakeRes();
  await c.suspend(
    {
      user: ADMIN,
      params: { id: '412' },
      query: { capability: 'host', page: '2' },
      body: { reason: 'Title deed mismatch' },
    },
    res,
  );
  assert.equal(res.httpStatus, 303, 'a refresh must not suspend anybody a second time');
  const url = new URL(res.redirectUrl, 'http://ops.accofinder.test');
  assert.equal(url.pathname, '/admin/users');
  assert.equal(url.searchParams.get('capability'), 'host', 'the admin is returned to the page of hosts they were working');
  assert.match(url.searchParams.get('notice'), /suspended/);
  assert.equal(adminLog.rows.length, 1);
});

test('a rejected write re-renders the member page with the peer’s own sentence', async () => {
  const { svc } = harness({ row: card(), adminFails: true });
  const c = new UserAdminController({ users: svc });
  const res = fakeRes();
  await c.setRole(
    { user: ADMIN, params: { id: '412' }, query: {}, body: { role: 'admin', reason: '' } },
    res,
  );
  assert.equal(res.httpStatus, 403);
  assert.equal(res.body.view, 'admin-user');
  assert.match(res.body.error, /account says no/);
});

test('a mistyped account number puts the admin back on the list, saying who is missing', async () => {
  const { svc } = harness({ rows: [], notFound: true });
  const c = new UserAdminController({ users: svc });
  const res = fakeRes();
  await c.show({ user: ADMIN, params: { id: '999999' }, query: {} }, res);
  assert.equal(res.httpStatus, 404);
  assert.equal(res.body.view, 'admin-users');
  assert.match(res.body.error, /999999|that account number|No member/i);
});
