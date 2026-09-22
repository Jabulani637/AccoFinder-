'use strict';

/**
 * ARCHITECTURE §9.1.2 for services/web: every internal call carries a short timeout,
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

const HttpClient = require('../src/core/HttpClient');
const { CircuitBreaker } = require('../src/core/CircuitBreaker');
const ServiceUnavailableError = require('../src/core/ServiceUnavailableError');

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

test('a lost connection is retried exactly once on a read', async (t) => {
  const p = await peer();
  t.after(() => p.close());
  p.state.mode = 'dead';
  const http1 = client(p.url);

  await assert.rejects(http1.get('/api/anything'), ServiceUnavailableError);
  assert.equal(p.state.requests, 2, 'one attempt plus one retry');
  assert.equal(http1.stats.retried, 1);
});

test('a POST is never sent twice — the peer may already have acted on it', async (t) => {
  const p = await peer();
  t.after(() => p.close());
  p.state.mode = 'dead';
  const http1 = client(p.url);

  await assert.rejects(http1.post('/api/apply', { listing: 1 }), ServiceUnavailableError);
  assert.equal(p.state.requests, 1, 'no retry on a mutation');
  assert.equal(http1.stats.retried, 0);
});

test('after three failures the peer fails fast without opening a socket', async (t) => {
  const p = await peer();
  t.after(() => p.close());
  p.state.mode = 'dead';
  const http1 = client(p.url);

  for (let i = 0; i < 3; i += 1) await assert.rejects(http1.get('/x'));
  const connectionsSoFar = p.state.connections;

  let refusal = null;
  try { await http1.get('/x'); } catch (err) { refusal = err; }
  assert.ok(refusal instanceof ServiceUnavailableError, 'the fourth call rejected');
  assert.match(refusal.causeMessage, /circuit breaker open/);
  assert.equal(p.state.connections, connectionsSoFar, 'the fourth call never left the process');
  assert.equal(http1.breaker.state, 'open');
  assert.equal(http1.stats.refused, 1);
});

test('an HTTP status is not a breaker failure — an answer proves the peer is alive', async (t) => {
  const p = await peer();
  t.after(() => p.close());
  const http1 = client(p.url);

  for (const status of [500, 404, 503, 400, 500]) {
    p.state.status = status;
    const res = await http1.get('/missing');
    assert.equal(res.status, status, 'the caller still sees the real code');
    assert.equal(res.ok, false);
  }
  assert.equal(http1.breaker.state, 'closed');
  assert.equal(http1.breaker.stats.failures, 0);
  assert.equal(p.state.requests, 5, 'no retry either: the peer answered');
});

test('a recovered peer closes the breaker again', async (t) => {
  const p = await peer();
  t.after(() => p.close());
  p.state.mode = 'dead';
  const http1 = client(p.url);
  const breaker = http1.breaker;

  for (let i = 0; i < 3; i += 1) await assert.rejects(http1.get('/x'));
  assert.equal(breaker.state, 'open');

  p.state.mode = 'live';
  breaker.openedAt = Date.now() - 20000; // the cool-off window has passed
  const res = await http1.get('/x');
  assert.equal(res.ok, true);
  assert.equal(breaker.state, 'closed');
  assert.equal(breaker.stats.trips, 1);
});

test('a peer that accepts but never answers costs the timeout, not the request path', async (t) => {
  const state = { sockets: [] };
  const server = http.createServer(() => { /* hold it open, never reply */ });
  server.on('connection', (s) => state.sockets.push(s));
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => { state.sockets.forEach((s) => s.destroy()); return new Promise((d) => server.close(d)); });

  const http1 = new HttpClient({
    baseUrl: `http://127.0.0.1:${server.address().port}`, name: 'slow', timeoutMs: 250, retries: 0,
  });
  const started = Date.now();
  await assert.rejects(http1.get('/x'), ServiceUnavailableError);
  const took = Date.now() - started;
  assert.ok(took < 1500, `gave up after ${took}ms, expected ~250ms`);

  // The rule that matters is on the *default* budget: our own deadline is not a
  // connection error, so the one retry the client carries must not double the wait.
  const http2 = new HttpClient({
    baseUrl: `http://127.0.0.1:${server.address().port}`, name: 'slow-again', timeoutMs: 250,
  });
  const started2 = Date.now();
  await assert.rejects(http2.get('/x'), ServiceUnavailableError);
  const took2 = Date.now() - started2;
  assert.equal(http2.stats.retried, 0, 'a timeout has already spent the budget it was given');
  assert.ok(took2 < 1500, `a replayed timeout cost ${took2}ms, expected ~250ms`);
});

test('the default timeout is a page render, not a queue', () => {
  const http1 = new HttpClient({ baseUrl: 'http://127.0.0.1:1', name: 'x' });
  assert.equal(http1.timeoutMs, 2000, 'CF_HTTP_TIMEOUT_MS default (§9.1.2 caps request-path peers at 2s)');
});
