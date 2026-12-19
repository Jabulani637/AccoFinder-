'use strict';

/**
 * Tests for the identity rules of services/web (CONTRACTS §1/§2), run with
 * `npm test` (node:test, no extra dependency).
 *
 * The point of these is structural: services/web must resolve a `cf_session`
 * by CALLING services/account, never by reading an `account.*` table, because
 * that read grant is withdrawn at integration. The last test greps the whole
 * of src/ to keep it that way.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Config = require('../src/core/Config');
const IdentityClient = require('../src/core/IdentityClient');
const SessionAuth = require('../src/core/SessionAuth');
const ServiceUnavailableError = require('../src/core/ServiceUnavailableError');
const RoleGate = require('../src/middleware/RoleGate');
const User = require('../src/models/User');

const TOKEN = 'a'.repeat(64);
const HASH = require('crypto').createHash('sha256').update(TOKEN, 'utf8').digest('hex');
// A fixture, not a credential. `Config` ships no default for CF_INTERNAL_SECRET, so a case that
// wants the header to match has to say what it matches — which is the whole point of the rule.
const SECRET = 'fixture-internal-token';

function makeConfig(overrides = {}) {
  return new Config({
    CF_ACCOUNT_INTERNAL: 'http://127.0.0.1:8000',
    CF_ACCOUNT: 'http://127.0.0.1:8000',
    CF_INTERNAL_SECRET: SECRET,
    ...overrides,
  });
}

/** Stand-in for HttpClient: records calls, answers whatever `mode` says. */
class StubClient {
  constructor(name = 'account', mode = 'ok') {
    this.name = name;
    this.mode = mode;
    this.calls = [];
  }

  async get(p, opts = {}) {
    this.calls.push({ method: 'GET', path: p, headers: opts.headers || null, cookie: opts.cookie || null });
    if (this.mode === 'down') throw new ServiceUnavailableError(this.name, 'ECONNREFUSED');
    if (this.mode === 'missing') return { status: 404, ok: false, body: null };
    if (this.mode === '401') return { status: 401, ok: false, body: { error: { code: 'unauthenticated' } } };
    if (this.mode === '403') return { status: 403, ok: false, body: { error: { code: 'bad_internal_token' } } };
    if (this.mode === 'suspended') {
      return { status: 200, ok: true, body: { user: { id: 7, role: 'seeker', is_verified: true, is_suspended: true } } };
    }
    return {
      status: 200,
      ok: true,
      body: { user: { id: 7, email: 'seeker@accofinder.local', full_name: 'Demo Seeker', role: 'seeker', is_verified: true, is_suspended: false } },
    };
  }

  async post(p, json, opts = {}) {
    this.calls.push({ method: 'POST', path: p, cookie: opts.cookie || null });
    return { status: 200, ok: true, body: { ok: true } };
  }
}

function stubIdentity(mode, config = makeConfig()) {
  const client = new StubClient('account', mode);
  return { client, identity: new IdentityClient({ config, clients: [client] }) };
}

test('validate() calls GET /api/session/validate with the §1 headers', async () => {
  const { client, identity } = stubIdentity('ok');
  const user = await identity.validate(TOKEN);

  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].path, '/api/session/validate');
  assert.equal(client.calls[0].headers['x-internal-token'], SECRET);
  assert.equal(client.calls[0].headers['x-session-token'], TOKEN);
  assert.equal(user.id, 7);
  assert.equal(user.role, 'seeker');
  assert.equal(user.canApply, true);
});

test('a second resolve is served from the 60 s cache', async () => {
  const { client, identity } = stubIdentity('ok');
  await identity.validate(TOKEN);
  await identity.validate(TOKEN);
  assert.equal(client.calls.length, 1, 'expected one HTTP hop for two resolves');
});

test('a malformed cookie is never sent to the account service', async () => {
  const { client, identity } = stubIdentity('ok');
  assert.equal(await identity.validate('not-a-token'), null);
  assert.equal(client.calls.length, 0);
});

test('401 from account means "not signed in" and is cached as negative', async () => {
  const { client, identity } = stubIdentity('401');
  assert.equal(await identity.validate(TOKEN), null);
  assert.equal(await identity.validate(TOKEN), null);
  assert.equal(client.calls.length, 1);
});

test('a suspended seeker is rejected (CONTRACTS §2)', async () => {
  const { identity } = stubIdentity('suspended');
  assert.equal(await identity.validate(TOKEN), null);
});

test('wrong CF_INTERNAL_SECRET degrades to guest instead of logging everyone out', async () => {
  const { identity } = stubIdentity('403');
  assert.equal(await identity.validate(TOKEN), null);
  assert.match(identity.state().last_problem || '', /internal token/);
  // the negative answer must NOT be cached: fixing the secret should work at once
  assert.equal(identity.cacheSize, 0);
});

test('outage: the last known-good identity is served inside the grace window', async () => {
  const { client, identity } = stubIdentity('ok');
  await identity.validate(TOKEN);
  // let the 60 s TTL lapse but stay inside the 5-minute grace window, so the
  // next call really does go to account (and fails) before falling back
  identity.cache.get(HASH).expiresAt = Date.now() - 1;
  client.mode = 'down';
  const stale = await identity.validate(TOKEN);
  assert.ok(stale, 'expected the cached user during an outage');
  assert.equal(stale.fullName, 'Demo Seeker');
  assert.ok(identity.state().stale >= 1);
});

test('outage: the stale identity is dropped once the grace window ends', async () => {
  const { identity } = stubIdentity('down');
  identity.cacheSet(HASH, User.fromRow({ id: 7, role: 'seeker', is_verified: true }));
  const entry = identity.cache.get(HASH);
  entry.expiresAt = Date.now() - 1;
  entry.graceUntil = Date.now() - 1; // TTL + CF_IDENTITY_GRACE_MS have both lapsed
  assert.equal(await identity.validate(TOKEN), null, 'past the grace window the visitor is anonymous');
});

test('outage: repeated failures open a breaker that stops the HTTP hammering', async () => {
  const { client, identity } = stubIdentity('down');
  for (let i = 0; i < 6; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await identity.validate(`${i}`.padStart(64, '0')), null);
  }
  assert.equal(identity.available, false, 'breaker should be open');
  assert.ok(client.calls.length < 6 * 2, `expected the breaker to short-circuit, got ${client.calls.length} calls`);
});

test('logout is forwarded to account with the caller cookie (no account.* writes)', async () => {
  const { client, identity } = stubIdentity('ok');
  assert.equal(await identity.logout(TOKEN), true);
  assert.equal(client.calls[0].path, '/api/logout');
  assert.equal(client.calls[0].cookie, `cf_session=${TOKEN}`);
});

test('landlord cards come from GET /api/users/:id', async () => {
  const { client, identity } = stubIdentity('ok');
  const card = await identity.user(6);
  assert.equal(client.calls[0].path, '/api/users/6');
  assert.equal(client.calls[0].headers['x-internal-token'], SECRET);
  assert.equal(card.id, 7);
});

test('cards degrade to null while identity is down (listing pages still render)', async () => {
  const { identity } = stubIdentity('down');
  assert.equal(await identity.user(6), null);
});

test('SessionAuth.middleware() resolves req.user from the cookie', async () => {
  const config = makeConfig();
  const { identity: id } = stubIdentity('ok', config);
  const auth = new SessionAuth({ config, identity: id });
  const req = { cookies: { cf_session: TOKEN }, headers: {} };
  let attached;
  await new Promise((resolve) => auth.middleware()(req, {}, () => {
    attached = req.user;
    resolve();
  }));
  assert.equal(attached.id, 7);
  assert.equal(req.tokenHash, HASH);
  assert.equal(req.identityUnavailable, false);
});

test('SessionAuth.middleware() renders logged-out + identityUnavailable when account is down', async () => {
  const config = makeConfig();
  const { identity: id } = stubIdentity('down', config);
  const auth = new SessionAuth({ config, identity: id });
  const req = { cookies: { cf_session: TOKEN }, headers: {} };
  await new Promise((resolve) => auth.middleware()(req, {}, resolve));
  assert.equal(req.user, null);
  assert.equal(req.identityUnavailable, true);
});

test('a protected page degrades to 503 identity_unavailable while account is down', async () => {
  const config = makeConfig();
  const gate = new RoleGate({ config });
  const req = { path: '/applications', originalUrl: '/applications', headers: {}, identityUnavailable: true };
  const res = fakeRes();
  let err;
  await gate.requireUser()(req, res, (e) => { err = e; });

  assert.ok(err, 'expected the guard to hand an error to next()');
  assert.equal(err.status, 503);
  assert.equal(err.code, 'identity_unavailable');
  assert.equal(res.redirects.length, 0, 'an outage must not bounce the visitor to a login page that cannot work');
});

test('a known session that account rejects still gets the ordinary login redirect', async () => {
  const config = makeConfig();
  const gate = new RoleGate({ config });
  const req = { path: '/applications', originalUrl: '/applications', headers: {}, identityUnavailable: false };
  const res = fakeRes();
  let err;
  await gate.requireUser()(req, res, (e) => { err = e; });

  assert.equal(err, undefined, 'account is healthy, so this is just a logged-out visitor');
  assert.equal(res.redirects.length, 1);
  /* Config::hopBack now puts the whole address in `next`, because account answers a bare path with a relative
     Location: the browser resolves that against account's own host, which is how a signed-out visit to
     /applications used to land on account.accofinder.com/applications and 404. (brief §2.5) */
  assert.match(res.redirects[0], /\/login\?next=http%3A%2F%2Faccofinder\.test%2Fapplications$/);
  assert.equal(res.redirects[0],
    `${config.accountUrl}/login?next=${encodeURIComponent(`${config.publicUrl}/applications`)}`);
});

/** Minimal Express `res` for guard tests: only the bits RoleGate touches. */
function fakeRes() {
  const out = { redirects: [] };
  out.redirect = (url) => { out.redirects.push(url); return out; };
  return out;
}

test('src/ contains no SQL against the account schema (CONTRACTS §1)', () => {
  const root = path.join(__dirname, '..', 'src');
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      if (fs.statSync(full).isDirectory()) { walk(full); continue; }
      if (!entry.endsWith('.js')) continue;
      const source = fs.readFileSync(full, 'utf8');
      const sql = source.match(/\b(SELECT|INSERT|UPDATE|DELETE)\b[\s\S]{0,120}?\baccount\./i);
      if (sql) offenders.push(`${entry}: ${sql[0].replace(/\s+/g, ' ').slice(0, 80)}`);
    }
  };
  walk(root);
  assert.deepEqual(offenders, [], 'identity must be resolved over HTTP, not by querying account.*');
});
