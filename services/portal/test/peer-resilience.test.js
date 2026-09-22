'use strict';

/**
 * ARCHITECTURE §9.1.2 for services/portal: every internal call carries a short timeout,
 * exactly one retry on a connection error, and a circuit breaker per peer.
 *
 * These run against a real socket rather than a mock because the behaviour under test is
 * the socket behaviour — "the peer vanished mid-request" is the only thing that makes a
 * retry safe, and a fake cannot say whether the breaker opens without counting the
 * connections that actually reached the port.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

const { HttpClient } = require('../src/core/HttpClient');
const { CircuitBreaker } = require('../src/core/CircuitBreaker');
const { HttpError } = require('../src/core/HttpError');
const { Config } = require('../src/core/Config');
const { NotifyClient } = require('../src/core/NotifyClient');

/** A peer that can be told to answer, or to hang up the moment a request arrives. */
async function peer() {
  const state = { requests: 0, connections: 0, mode: 'live', status: 200, body: { ok: true } };
  const server = http.createServer((req, res) => {
    state.requests += 1;
    if (state.mode === 'dead') { req.socket.destroy(); return; }
    res.writeHead(state.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(state.body));
  });
  server.on('connection', () => { state.connections += 1; });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const port = server.address().port;
  return {
    state,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((done) => server.close(done)),
  };
}

function client(peerUrl, opts = {}) {
  return new HttpClient({
    baseUrl: peerUrl, name: 'peer', timeoutMs: 800,
    breaker: new CircuitBreaker({ name: 'peer', threshold: 3, openMs: 15000 }),
    ...opts,
  });
}

test('a lost connection is retried exactly once on a read — two sends, no more', async (t) => {
  const p = await peer();
  t.after(() => p.close());
  p.state.mode = 'dead';
  const peerClient = client(p.url);

  await assert.rejects(peerClient.request('/api/conversations'), HttpError);
  assert.equal(p.state.requests, 2, 'one attempt plus one retry');
  assert.equal(peerClient.stats.retried, 1);
});

test('a POST is never sent twice — the peer may already have acted on it', async (t) => {
  const p = await peer();
  t.after(() => p.close());
  p.state.mode = 'dead';
  const peerClient = client(p.url);

  await assert.rejects(peerClient.post('/api/conversations', { listing: 1 }), HttpError);
  assert.equal(p.state.requests, 1, 'no retry on a mutation');
  assert.equal(peerClient.stats.retried, 0);
});

/** §6: the notice POST is the one call in this service that must never repeat. */
test('a dropped notification engine costs one request, because a second would notify twice', async (t) => {
  const p = await peer();
  t.after(() => p.close());
  p.state.mode = 'dead';
  const notify = new NotifyClient({ config: {
    internalSecret: 'test-secret', urls: { notifyApi: p.url },
    httpTimeoutMs: 800, notifyBellTimeoutMs: 800, breakerThreshold: 3, breakerOpenMs: 15000,
  } });

  const result = await notify.send({ recipient: 7, kind: 'application_accepted' });
  assert.equal(result.ok, false, 'send cannot throw');
  assert.equal(p.state.requests, 1, 'the notice is dropped, not resent');
});

test('after three failures the peer fails fast without opening a socket', async (t) => {
  const p = await peer();
  t.after(() => p.close());
  p.state.mode = 'dead';
  const peerClient = client(p.url);

  for (let i = 0; i < 3; i += 1) await assert.rejects(peerClient.get('/x'));
  const connectionsSoFar = p.state.connections;

  let refusal = null;
  try { await peerClient.get('/x'); } catch (err) { refusal = err; }
  assert.ok(refusal instanceof HttpError, 'the fourth call rejected');
  assert.equal(refusal.status, 502);
  assert.match(refusal.message, /circuit breaker open/);
  assert.equal(p.state.connections, connectionsSoFar, 'the fourth call never left the process');
  assert.equal(peerClient.breaker.state, 'open');
  assert.equal(peerClient.stats.refused, 1);
});

test('an HTTP status is not a breaker failure — an answer proves the peer is alive', async (t) => {
  const p = await peer();
  t.after(() => p.close());
  const peerClient = client(p.url);

  for (const status of [500, 404, 503, 400, 500]) {
    p.state.status = status;
    const res = await peerClient.get('/x');
    assert.equal(res.status, status, 'the caller still sees the real code');
    assert.equal(res.ok, false);
  }
  assert.equal(peerClient.breaker.state, 'closed');
  assert.equal(peerClient.breaker.stats.failures, 0);
  assert.equal(p.state.requests, 5, 'no retry either: the peer answered');
});

test('a recovered peer closes the breaker again', async (t) => {
  const p = await peer();
  t.after(() => p.close());
  p.state.mode = 'dead';
  const peerClient = client(p.url);
  const breaker = peerClient.breaker;

  for (let i = 0; i < 3; i += 1) await assert.rejects(peerClient.get('/x'));
  assert.equal(breaker.state, 'open');

  p.state.mode = 'live';
  breaker.openedAt = Date.now() - 20000; // the cool-off window has passed
  const res = await peerClient.get('/x');
  assert.equal(res.ok, true);
  assert.equal(breaker.state, 'closed');
  assert.equal(breaker.stats.trips, 1);
});

test('health() names the peer that an open breaker is now failing fast on', async (t) => {
  const p = await peer();
  t.after(() => p.close());
  p.state.mode = 'dead';
  const peerClient = client(p.url, { retries: 0 });

  for (let i = 0; i < 3; i += 1) await assert.rejects(peerClient.get('/x'));
  const health = peerClient.health();
  assert.equal(health.name, 'peer');
  assert.equal(health.timeout_ms, 800);
  assert.equal(health.breaker.state, 'open');
  assert.match(health.breaker.last_problem, /peer service is not responding/);
});

test('a peer that accepts but never answers costs the timeout, not the request path', async (t) => {
  const state = { sockets: [] };
  const server = http.createServer(() => { /* hold it open, never reply */ });
  server.on('connection', (s) => state.sockets.push(s));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    state.sockets.forEach((s) => s.destroy());
    return new Promise((d) => server.close(d));
  });

  const peerClient = new HttpClient({
    baseUrl: `http://127.0.0.1:${server.address().port}`, name: 'slow', timeoutMs: 250, retries: 0,
  });
  const started = Date.now();
  await assert.rejects(peerClient.get('/x'), HttpError);
  const took = Date.now() - started;
  assert.ok(took < 1500, `gave up after ${took}ms, expected ~250ms`);

  // A replay would still fit under the bound above, so the counter is the proof: our own
  // deadline is not a connection error, and the default retry must not spend it twice.
  const withRetry = new HttpClient({
    baseUrl: `http://127.0.0.1:${server.address().port}`, name: 'slow-again', timeoutMs: 250,
  });
  await assert.rejects(withRetry.get('/x'), HttpError);
  assert.equal(withRetry.health().retried, 0, 'a timeout has already spent the budget it was given');
});

test('the default timeout is a page render, not a queue', () => {
  const peerClient = new HttpClient({ baseUrl: 'http://127.0.0.1:1', name: 'x' });
  assert.equal(peerClient.timeoutMs, 2000, 'CF_HTTP_TIMEOUT_MS default (§9.1.2 caps request-path peers at 2s)');
});

test('a timeout below the floor is raised rather than left to fire mid-handshake', () => {
  const peerClient = new HttpClient({ baseUrl: 'http://127.0.0.1:1', name: 'x', timeoutMs: 1 });
  assert.equal(peerClient.timeoutMs, 200);
});

/** The new keys have to exist, or every peer would build a NaN breaker. */
test('config exposes the §9.1.2 knobs within the caps that section sets', () => {
  const config = Config.load(path.join(__dirname, '..'));
  assert.ok(Number.isFinite(config.httpTimeoutMs) && config.httpTimeoutMs <= 2000,
    `peer timeout ${config.httpTimeoutMs} must stay under the 2s request-path cap`);
  assert.ok(config.breakerThreshold >= 1, 'breaker threshold');
  assert.ok(config.breakerOpenMs >= 1000, 'breaker cool-off window');
  assert.ok(config.auth.timeoutMs <= config.httpTimeoutMs, 'account is a request-path peer too');
});
