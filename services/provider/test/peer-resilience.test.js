'use strict';

/**
 * ARCHITECTURE §9.1.2 for services/provider: every internal peer call is bounded by a
 * short timeout, repeated at most once and only on a connection error, and guarded by a
 * circuit breaker. `MarketClient` already met all three; these tests pin the two that
 * were missing — the account peer (IdentityClient) and the notification engine
 * (NotifyClient) — plus the copy of CircuitBreaker this service now carries itself.
 *
 * The notify and account assertions use an injected fake fetch, because what is under
 * test is which outcome the client hands to its breaker. One case runs against a real
 * socket instead: only a real port can prove that a refused call never left the process.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { CircuitBreaker } = require('../src/core/CircuitBreaker');
const { Config } = require('../src/core/Config');
const { HttpError } = require('../src/core/HttpError');
const { IdentityClient } = require('../src/core/IdentityClient');
const { NotifyClient } = require('../src/core/NotifyClient');
const { SessionController } = require('../src/controllers/SessionController');

const TOKEN = 'a'.repeat(64);

/** A notify engine that answers, or one that hangs up the moment a request arrives. */
async function peer() {
  const state = { requests: 0, connections: 0, mode: 'live', status: 200, body: { notification_id: 7 } };
  const server = http.createServer((req, res) => {
    state.requests += 1;
    if (state.mode === 'dead') { req.socket.destroy(); return; }
    res.writeHead(state.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(state.body));
  });
  server.on('connection', () => { state.connections += 1; });
  // listen() is asynchronous: reading address() before the callback fires gives null.
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;
  return {
    state,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((done) => {
      if (server.closeAllConnections) server.closeAllConnections();
      server.close(done);
    }),
  };
}

function notifyConfig(url) {
  return {
    notifyUrl: url,
    internalSecret: 'test-secret',
    notifyTimeoutMs: 2000,
    notifyBellTimeoutMs: 500,
    breakerThreshold: 3,
    breakerMs: 15000,
  };
}

function identityConfig() {
  return {
    accountInternalUrl: 'http://account.test',
    accountUrl: 'http://account.test', // same origin ⇒ one host, so the dial count is exact
    internalSecret: 'test-secret',
    cookieName: 'cf_session',
    sessionCacheMs: 60000,
    identityTimeoutMs: 2000,
    identityStaleGraceMs: 0,
    breakerThreshold: 3,
    breakerMs: 15000,
  };
}

/** A fetch that records what it was asked for and replies with a fixed answer. */
function scriptedFetch(reply) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, method: (init && init.method) || 'GET' });
    return reply(calls.length);
  };
  fn.calls = calls;
  return fn;
}

const jsonResponse = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const brokenPipe = () => { throw Object.assign(new TypeError('fetch failed'), { code: 'ECONNRESET' }); };

// ------------------------------------------------------------------- the breaker

test('the copied breaker counts transport failures and nothing else', () => {
  const breaker = new CircuitBreaker({ name: 'account', threshold: 3, openMs: 15000 });

  breaker.onFailure('ECONNREFUSED');
  breaker.onFailure('ECONNREFUSED');
  assert.equal(breaker.state, 'closed', 'two failures is a bad moment, not an outage');
  assert.equal(breaker.allow(), true);

  breaker.onFailure('ECONNREFUSED');
  assert.equal(breaker.state, 'open');
  assert.equal(breaker.isBroken(), true);
  assert.equal(breaker.allow(), false, 'the peer is not dialled while it cools off');
  assert.equal(breaker.stats.rejected, 1);

  // Cool-off elapsed: one probe only, so a half-recovered peer is not stampeded.
  breaker.openedAt = Date.now() - 20000;
  assert.equal(breaker.allow(), true, 'the first caller gets to probe');
  assert.equal(breaker.halfOpen, true, 'the window is a single trial, not a reopening');
  assert.equal(breaker.allow(), false, 'the second caller waits for the probe to report');
  breaker.onSuccess();
  assert.equal(breaker.state, 'closed');
  assert.equal(breaker.stats.trips, 1);
});

test('an answer that merely failed to be useful still counts as proof of life', () => {
  const breaker = new CircuitBreaker({ name: 'notify', threshold: 3, openMs: 15000 });
  breaker.onFailure('timed out');
  breaker.onFailure('timed out');
  breaker.onSuccess(); // HTTP 500 lands here: the engine answered
  assert.equal(breaker.failures, 0, 'a status must reset the count, not add to it');
  breaker.onFailure('timed out');
  assert.equal(breaker.state, 'closed', 'the count restarted from zero');
});

// --------------------------------------------------------------------- config

test('§9.1.2 defaults: a request-path peer gets 2 s and three strikes', () => {
  // A directory with no .env, so this reads the code's defaults rather than the dev file.
  const bare = new Config({ rootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'acco-cfg-')) });
  assert.equal(bare.identityTimeoutMs, 2000, 'CF_IDENTITY_TIMEOUT_MS default caps at the 2 s request-path limit');
  assert.equal(bare.breakerThreshold, 3);
  assert.equal(bare.breakerMs, 15000);
});

// ---------------------------------------------------------------------- notify

test('notify: three hung-up sockets open the breaker, and the fourth call never leaves the process', async (t) => {
  const p = await peer();
  t.after(() => p.close());
  p.state.mode = 'dead';
  const notify = new NotifyClient({ config: notifyConfig(p.url) });

  for (let i = 0; i < 3; i += 1) {
    const out = await notify.send({ recipient: 12, kind: 'job_moved' });
    assert.equal(out.ok, false, 'a dead engine is a drop, never a thrown error');
  }
  assert.equal(notify.breaker.state, 'open');
  assert.equal(p.state.connections, 3, 'one connection per send: a POST is never repeated');

  const connectionsSoFar = p.state.connections;
  const refused = await notify.send({ recipient: 12, kind: 'job_moved' });
  assert.equal(p.state.connections, connectionsSoFar, 'the breaker refused before a socket existed');
  assert.match(refused.problem, /circuit open/);
  assert.equal(notify.stats.breakerSkips, 1);
});

test('notify: an HTTP 500 is not a breaker failure and does not retry the POST', async () => {
  const fetchImpl = scriptedFetch(() => jsonResponse(500, null));
  const notify = new NotifyClient({ config: notifyConfig('http://notify.test'), fetchImpl });

  const out = await notify.send({ recipient: 12, kind: 'job_moved' });
  assert.equal(out.ok, false);
  assert.match(out.problem, /notify answered 500/);
  assert.equal(fetchImpl.calls.length, 1, 'a repeat would notify the landlord twice');
  assert.equal(notify.breaker.state, 'closed');
  assert.equal(notify.breaker.stats.failures, 0, 'an answer proves the engine is alive');
});

test('notify: while the breaker is open neither a trigger nor the bell dials', async () => {
  const fetchImpl = scriptedFetch(brokenPipe);
  const notify = new NotifyClient({ config: notifyConfig('http://notify.test'), fetchImpl });

  await notify.send({ recipient: 12, kind: 'job_moved' });
  await notify.send({ recipient: 12, kind: 'job_moved' });
  assert.equal(notify.breaker.state, 'closed');
  await notify.send({ recipient: 12, kind: 'job_moved' });
  assert.equal(notify.breaker.state, 'open');

  const dialsSoFar = fetchImpl.calls.length;
  const sent = await notify.send({ recipient: 12, kind: 'job_moved' });
  const inbox = await notify.inbox(12);
  const read = await notify.markRead(12, [3]);
  assert.equal(fetchImpl.calls.length, dialsSoFar, 'no request reached the network');
  assert.match(sent.problem, /circuit open/);
  assert.match(inbox.problem, /circuit open/);
  assert.match(read.problem, /circuit open/);
});

/** A peer that accepts the request and then never answers, until we hang up. */
function signalledFetch() {
  const calls = [];
  const fn = (url, init) => new Promise((resolve, reject) => {
    calls.push(url);
    const signal = init && init.signal;
    if (signal) {
      signal.addEventListener('abort',
        () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    }
  });
  fn.calls = calls;
  return fn;
}

test('notify: a bell read repeats a hung-up socket once, but never its own timeout', async () => {
  const refused = scriptedFetch(brokenPipe);
  const readTwice = new NotifyClient({ config: notifyConfig('http://notify.test'), fetchImpl: refused });
  const inbox = await readTwice.inbox(12);
  assert.equal(inbox.ok, false, 'a dead engine still leaves the bell empty, not the page broken');
  assert.equal(refused.calls.length, 2, 'a read the engine never received is safe to ask for again');
  assert.equal(readTwice.stats.retried, 1);

  const marked = scriptedFetch(brokenPipe);
  const readOnce = new NotifyClient({ config: notifyConfig('http://notify.test'), fetchImpl: marked });
  await readOnce.markRead(12, [3]);
  assert.equal(marked.calls.length, 1, 'marking read is a POST: a repeat is a second write, not a retry');

  const hung = signalledFetch();
  const timedOut = new NotifyClient({ config: notifyConfig('http://notify.test'), fetchImpl: hung });
  const gone = await timedOut.inbox(12);
  assert.match(gone.problem, /timed out/);
  assert.equal(hung.calls.length, 1, 'the deadline already spent the budget; dialling again doubles the wait');
  assert.equal(timedOut.stats.retried, 0);
});

test('notify: a trigger answers on the request-path budget, not the bell\'s', async () => {
  const config = { ...notifyConfig('http://notify.test'), notifyTimeoutMs: 250, notifyBellTimeoutMs: 4000 };
  const hangs = signalledFetch();
  const notify = new NotifyClient({ config, fetchImpl: hangs });

  const started = Date.now();
  const out = await notify.send({ recipient: 12, kind: 'job_moved' });
  const elapsed = Date.now() - started;
  assert.equal(out.ok, false);
  assert.match(out.problem, /timed out/);
  assert.ok(elapsed < 1500, `a trigger waited ${elapsed}ms; the bell's 4 s budget is not a request path`);
});

// -------------------------------------------------------------------- identity

test('identity: an unreachable account peer opens the breaker and the refusal is the usual 503', async () => {
  const fetchImpl = scriptedFetch(brokenPipe);
  const identity = new IdentityClient({ config: identityConfig(), fetchImpl });

  await assert.rejects(identity.validate(TOKEN), HttpError); // validate + /api/me = two failures
  await assert.rejects(identity.validate(TOKEN), HttpError); // the third opens the breaker
  assert.equal(identity.breaker.state, 'open');

  const dialsSoFar = fetchImpl.calls.length;
  let refusal = null;
  try {
    await identity.validate(TOKEN);
  } catch (err) {
    refusal = err; // assert.rejects resolves to undefined, so catch it to read the message
  }
  assert.ok(refusal instanceof HttpError, 'callers keep handling one error type');
  assert.equal(refusal.status, 503);
  assert.equal(refusal.code, 'identity_unavailable');
  assert.match(refusal.message, /circuit open/);
  assert.equal(fetchImpl.calls.length, dialsSoFar, 'the refused resolve dialled nothing');

  // The two paths that must never throw kept their contract: a card degrades, logout says no.
  assert.equal(await identity.user(42), null);
  assert.equal(await identity.logout(TOKEN), false);
  assert.equal(fetchImpl.calls.length, dialsSoFar, 'degrading is not dialling either');
  assert.equal(identity.stats.breakers.account.open, true, 'ready() reads the breaker from stats');
});

test('identity: an account service answering 500 is alive, so the breaker stays shut', async () => {
  const fetchImpl = scriptedFetch(() => jsonResponse(500, { error: { code: 'server_error' } }));
  const identity = new IdentityClient({ config: identityConfig(), fetchImpl });

  let failure = null;
  try {
    await identity.validate(TOKEN);
  } catch (err) {
    failure = err;
  }
  assert.equal(failure.code, 'identity_unavailable', 'the caller still gets the friendly page');
  assert.match(failure.message, /HTTP 500/);
  assert.equal(identity.breaker.state, 'closed');
  assert.equal(identity.breaker.stats.failures, 0);
  assert.equal(fetchImpl.calls.length, 2, 'internal then public origin, no extra repeat per host');
});

test('ready(): an open identity breaker is reported and stays a 200, never a 503', async () => {
  const identity = new IdentityClient({ config: identityConfig(), fetchImpl: scriptedFetch(brokenPipe) });
  identity.breaker.onFailure('ECONNREFUSED');
  identity.breaker.onFailure('ECONNREFUSED');
  identity.breaker.onFailure('ECONNREFUSED');

  const controller = new SessionController({
    config: identityConfig(),
    identity,
    market: null,
    auth: null,
    logger: null,
    db: { ping: async () => true },
  });
  const res = {
    statusCode: 0,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await controller.ready({}, res, (err) => { throw err; });

  assert.equal(res.statusCode, 200, 'only this service\'s own database can make it not ready');
  assert.equal(res.body.status, 'degraded');
  assert.equal(res.body.checks.database, 'ok');
  assert.equal(res.body.checks.identity_breaker, 'open');
});
