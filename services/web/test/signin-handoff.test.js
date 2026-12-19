'use strict';

/**
 * The sign-in handoff, as services/web spends it (docs/auth-account-recovery.md §6).
 *
 * `acco-account` and `acco-web` are two hosts under `*.azurewebsites.net`. That is a public
 * suffix, so a browser discards any cookie whose Domain= names it (RFC 6265 §5.2.3) and the
 * session the account host minted can never be read here. The account host now redirects with
 * a one-time `?signin=` ticket instead, and these tests measure the two halves of what web does
 * with it: the server-to-server exchange, and the redirect that lands the member on the page
 * they were sent to with a cookie of their own — never with the ticket left in a URL.
 *
 * Run with `npm test` (node:test). No Express app is started: the middleware is driven with the
 * smallest req/res that behaves, so a failure names the rule rather than a port.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const Config = require('../src/core/Config');
const IdentityClient = require('../src/core/IdentityClient');
const ServiceUnavailableError = require('../src/core/ServiceUnavailableError');
const SigninHandoff = require('../src/middleware/SigninHandoff');

const TICKET = 'b'.repeat(64);
const SESSION = 'c'.repeat(64);
const HOST = 'acco-web.azurewebsites.net';
// The handoff's shared credential, as a fixture: Config has no default for it, so this file states
// the value on both sides of the call and the assertion measures the wiring rather than a literal.
const SECRET = 'fixture-internal-token';

function makeConfig(overrides = {}) {
  return new Config({
    CF_ACCOUNT_INTERNAL: 'http://127.0.0.1:8000',
    CF_ACCOUNT: 'http://127.0.0.1:8000',
    CF_INTERNAL_SECRET: SECRET,
    CF_PUBLIC_URL: 'http://acco-web.azurewebsites.net',
    ...overrides,
  });
}

/** Records the exchange call and answers whatever `mode` says. */
class StubClient {
  constructor(name = 'account', mode = 'ok') {
    this.name = name;
    this.mode = mode;
    this.calls = [];
  }

  async get(p, opts = {}) {
    this.calls.push({ method: 'GET', path: p, headers: opts.headers || null });
    return { status: 200, ok: true, body: { user: StubUser } };
  }

  async post(p, body, opts = {}) {
    this.calls.push({ method: 'POST', path: p, body, headers: (opts && opts.headers) || null });
    if (this.mode === 'down') throw new ServiceUnavailableError(this.name, 'ECONNREFUSED');
    if (this.mode === '401') return { status: 401, ok: false, body: { error: { code: 'invalid_handoff_ticket' } } };
    if (this.mode === '403') return { status: 403, ok: false, body: { error: { code: 'bad_internal_token' } } };
    return { status: 200, ok: true, body: { token: SESSION, expires_in: 1209600, user: StubUser } };
  }
}

const StubUser = {
  id: 9, email: 'new@accofinder.local', full_name: 'New Member',
  role: 'seeker', is_verified: true, is_suspended: false,
};

function stubIdentity(mode, config = makeConfig()) {
  const client = new StubClient('account', mode);
  return { client, identity: new IdentityClient({ config, clients: [client] }) };
}

// ── the exchange call ──────────────────────────────────────────────────────────────────────────

test('exchange() posts the ticket to the internal route with the §1 header and this host as audience', async () => {
  const { client, identity } = stubIdentity('ok');
  const answer = await identity.exchange(TICKET, HOST, 'php-tests');

  assert.equal(client.calls.length, 1, 'exactly one hop per ticket');
  assert.equal(client.calls[0].method, 'POST');
  assert.equal(client.calls[0].path, '/api/internal/session/exchange');
  assert.equal(client.calls[0].headers['x-internal-token'], SECRET);
  assert.equal(client.calls[0].body.ticket, TICKET);
  assert.equal(client.calls[0].body.audience, HOST);
  assert.equal(client.calls[0].body.user_agent, 'php-tests');

  assert.equal(answer.token, SESSION, 'a session credential of our own, not the account host cookie');
  assert.equal(answer.expiresIn, 1209600);
  assert.equal(answer.user.email, StubUser.email);
});

test('a ticket that is not 64 hex is never sent anywhere', async () => {
  const { client, identity } = stubIdentity('ok');
  assert.equal(await identity.exchange('short', HOST, ''), null);
  assert.equal(await identity.exchange(TICKET, '', ''), null);
  assert.equal(client.calls.length, 0, 'and no call means nothing can be spent');
});

test('a refused ticket returns null and does not mark the identity service down', async () => {
  const { identity } = stubIdentity('401');
  assert.equal(await identity.exchange(TICKET, HOST, ''), null);
  assert.equal(identity.available, true, 'a spent ticket is not an outage');
  assert.ok(await identity.validate(SESSION), 'so the next resolve still asks account');
});

test('the session a handoff mints is cached, so the redirect it causes costs no second hop', async () => {
  const { client, identity } = stubIdentity('ok');
  const answer = await identity.exchange(TICKET, HOST, '');
  assert.ok(answer);
  client.calls.length = 0;

  const user = await identity.validate(answer.token);
  assert.equal(user.id, StubUser.id);
  assert.equal(client.calls.length, 0, 'the handoff already told us who this is');
});

// ── the middleware ─────────────────────────────────────────────────────────────────────────────

function fakeReq({ url, method = 'GET', host = HOST }) {
  return { url, originalUrl: url, method, hostname: host, headers: { 'user-agent': 'php-tests' } };
}

function fakeRes() {
  return {
    cookies: [],
    headers: {},
    location: undefined,
    statusCode: undefined,
    cookie(name, value, options) { this.cookies.push({ name, value, options }); },
    set(header, value) { this.headers[header.toLowerCase()] = value; },
    redirect(code, target) {
      if (typeof code === 'number') { this.statusCode = code; this.location = target; } else { this.location = code; }
    },
  };
}

function run(req, res, identity, config) {
  return new SigninHandoff({ config: config || makeConfig(), identity })
    .middleware()(req, res, () => { req.nexted = true; });
}

test('a ticket is exchanged, a cookie is set, and the browser is sent to the clean URL', async () => {
  const { identity } = stubIdentity('ok');
  const req = fakeReq({ url: `/?signin=${TICKET}` });
  const res = fakeRes();
  await run(req, res, identity);

  assert.equal(res.statusCode, 302);
  assert.equal(res.location, '/', 'the home page, with no credential in it');
  assert.equal(res.headers['cache-control'], 'no-store', 'and nobody may cache a sign-in redirect');

  assert.equal(req.url, '/', 'the ticket is off the URL before any route or log sees it');
  assert.equal(req.originalUrl, '/', 'including the URL the error handler logs');

  assert.equal(res.cookies.length, 1);
  const cookie = res.cookies[0];
  assert.equal(cookie.name, 'cf_session');
  assert.equal(cookie.value, SESSION);
  assert.equal(cookie.options.httpOnly, true);
  assert.equal(cookie.options.sameSite, 'lax');
  assert.equal(cookie.options.path, '/');
  assert.equal(cookie.options.domain, undefined, 'host-only: no browser stores one for azurewebsites.net');
  assert.equal(cookie.options.maxAge, 1209600000, 'and it lives as long as the session row does');
});

test('a refused ticket lands the visitor on the page they came for as a guest, not as an error', async () => {
  const { identity } = stubIdentity('401');
  const req = fakeReq({ url: `/find?city=Capetown&signin=${TICKET}` });
  const res = fakeRes();
  await run(req, res, identity);

  assert.equal(res.statusCode, 302);
  assert.equal(res.location, '/find?city=Capetown', 'the query they came with survives, the ticket does not');
  assert.equal(res.cookies.length, 0, 'and nothing is stored on a refusal');
});

test('other query parameters are kept and the ticket alone is removed', async () => {
  const { identity } = stubIdentity('ok');
  const req = fakeReq({ url: `/find?sig=capetown&signin=${TICKET}&sort=price` });
  const res = fakeRes();
  await run(req, res, identity);

  assert.equal(res.location, '/find?sig=capetown&sort=price');
});

test('a junk signin= value is cleaned off the URL without spending anything', async () => {
  const { client, identity } = stubIdentity('ok');
  const req = fakeReq({ url: '/?signin=not-a-ticket' });
  const res = fakeRes();
  await run(req, res, identity);

  assert.equal(client.calls.length, 0, 'no exchange call for a value that cannot be a ticket');
  assert.equal(req.nexted, true, 'the request simply continues');
  assert.equal(req.url, '/', 'with the junk gone');
  assert.equal(res.location, undefined);
});

test('a request with no ticket is untouched', async () => {
  const { client, identity } = stubIdentity('ok');
  const req = fakeReq({ url: '/find?q=1' });
  const res = fakeRes();
  await run(req, res, identity);

  assert.equal(req.nexted, true);
  assert.equal(req.url, '/find?q=1');
  assert.equal(client.calls.length, 0);
  assert.equal(res.location, undefined);
});

test('a POST carrying a ticket is not redirected, so its body is not silently lost', async () => {
  const { client, identity } = stubIdentity('ok');
  const req = fakeReq({ url: `/api/apply?signin=${TICKET}`, method: 'POST' });
  const res = fakeRes();
  await run(req, res, identity);

  assert.equal(req.nexted, true);
  assert.equal(req.url, '/api/apply', 'the ticket still leaves the URL');
  assert.equal(client.calls.length, 0);
  assert.equal(res.location, undefined);
});

test('a protocol-relative path is never turned into an off-site redirect', async () => {
  const { identity } = stubIdentity('ok');
  const req = fakeReq({ url: `//evil.example/?signin=${TICKET}` });
  const res = fakeRes();
  await run(req, res, identity);

  assert.equal(res.location, '/', 'the member lands on the site, not on somebody else');
});

test('the configured shared domain is attached only where a browser may legally store it', async () => {
  const shared = makeConfig({ CF_COOKIE_DOMAIN: '.accofinder.test' });
  const { identity } = stubIdentity('ok');

  const local = fakeRes();
  await run(fakeReq({ url: `/?signin=${TICKET}`, host: 'acco-web.accofinder.test' }), local, identity, shared);
  assert.equal(local.cookies[0].options.domain, '.accofinder.test');

  const azure = fakeRes();
  await run(fakeReq({ url: `/?signin=${TICKET}` }), azure, identity, shared);
  assert.equal(azure.cookies[0].options.domain, undefined, 'a domain the browser would discard is not sent');

  // A single-label suffix is a public suffix: even a host inside it only gets a host-only cookie.
  const localhost = makeConfig({ CF_COOKIE_DOMAIN: '.accofinder.localhost' });
  const narrowed = fakeRes();
  await run(fakeReq({ url: `/?signin=${TICKET}`, host: 'account.accofinder.localhost' }), narrowed, identity, localhost);
  assert.equal(narrowed.cookies[0].options.domain, undefined, 'browsers keep *.localhost cookies host-only');
});

test('an account service that cannot answer degrades to guest rather than failing the page', async () => {
  const { identity } = stubIdentity('down');
  const req = fakeReq({ url: `/?signin=${TICKET}` });
  const res = fakeRes();
  await run(req, res, identity);

  assert.equal(res.statusCode, 302);
  assert.equal(res.location, '/');
  assert.equal(res.cookies.length, 0, 'and no cookie is set on a session that was never minted');
});
