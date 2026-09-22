'use strict';

/**
 * ARCHITECTURE §9.1.2 for services/payments — the one service whose outbound calls move
 * money. Its client is the only route to Paystack, the account service and the notify
 * engine, so these assertions are the guard against a duplicated payout transfer, a
 * second notification, or a charge marked billed twice:
 *
 *   - a read gets exactly one retry on a connection error,
 *   - a write is never dialled twice, whatever the reason,
 *   - our own timeout is never replayed (the budget is already spent),
 *   - an open breaker refuses before a socket exists.
 *
 * A fake fetch is enough here: what is under test is which outcome the client repeats,
 * not the socket itself.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { CircuitBreaker } = require('../src/core/CircuitBreaker');
const { HttpClient } = require('../src/core/HttpClient');
const { PeerUnavailableError } = require('../src/core/PeerUnavailableError');

function scriptedFetch(reply) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, method: (init && init.method) || 'GET' });
    return reply(calls.length);
  };
  fn.calls = calls;
  return fn;
}

const hungUp = () => { throw Object.assign(new TypeError('fetch failed'), { code: 'ECONNREFUSED' }); };

/** A peer that accepts the request and then never answers, until we hang up. */
function silentPeer() {
  const calls = [];
  const fn = (url, init) => new Promise((resolve, reject) => {
    calls.push(url);
    const signal = init && init.signal;
    if (signal) {
      signal.addEventListener('abort',
        () => reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })), { once: true });
    }
  });
  fn.calls = calls;
  return fn;
}

function client(fetchImpl, overrides = {}) {
  return new HttpClient({
    baseUrl: 'http://peer.test', name: 'paystack', timeoutMs: 200, fetchImpl, ...overrides,
  });
}

test('a read the gateway never received is asked for once more', async () => {
  const fetchImpl = scriptedFetch(hungUp);
  const breaker = new CircuitBreaker({ name: 'paystack', threshold: 3, openMs: 15000 });
  const http = client(fetchImpl, { breaker });

  await assert.rejects(http.get('/transaction/7'), PeerUnavailableError);
  assert.equal(fetchImpl.calls.length, 2, 'one retry, and only one');
  assert.equal(breaker.failures, 1, 'the peer is reported once per call, not once per dial');
});

test('a write is never sent twice: an initialize may already have happened', async () => {
  const fetchImpl = scriptedFetch(hungUp);
  const http = client(fetchImpl);

  await assert.rejects(http.post('/transfer/initiate', { amount: 50000 }), PeerUnavailableError);
  assert.equal(fetchImpl.calls.length, 1, 'a second dial could pay the provider twice');
});

test('our own timeout is not replayed', async () => {
  const fetchImpl = silentPeer();
  const http = client(fetchImpl);

  const started = Date.now();
  let failure = null;
  try {
    await http.get('/transaction/7');
  } catch (err) {
    failure = err;
  }
  assert.ok(failure instanceof PeerUnavailableError);
  assert.match(failure.cause, /timeout after 200ms/);
  assert.equal(fetchImpl.calls.length, 1, 'a second dial would double the wait the cap exists for');
  assert.ok(Date.now() - started < 900, `the call cost more than the 200ms it was given`);
});

test('while the breaker is open nothing reaches the gateway', async () => {
  const fetchImpl = scriptedFetch(hungUp);
  const breaker = new CircuitBreaker({ name: 'paystack', threshold: 3, openMs: 15000 });
  const http = client(fetchImpl, { breaker });

  for (let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(http.post('/transfer/initiate', { amount: 1000 }), PeerUnavailableError);
  }
  assert.equal(breaker.state, 'open');

  const dialsSoFar = fetchImpl.calls.length;
  let refusal = null;
  try {
    await http.get('/transaction/7');
  } catch (err) {
    refusal = err;
  }
  assert.equal(refusal.breakerOpen, true, '/api/ready can tell an outage from our own refusal');
  assert.equal(fetchImpl.calls.length, dialsSoFar, 'a refused call never opens a socket');
});

test('an HTTP status is the gateway answering, so it is never re-dialled', async () => {
  const fetchImpl = scriptedFetch(() => ({
    status: 502, ok: false, headers: new Map(), text: async () => '{"status":"error"}',
  }));
  const http = client(fetchImpl);

  const res = await http.get('/transaction/7');
  assert.equal(res.status, 502, 'the caller decides what a bad answer means for the ledger');
  assert.equal(fetchImpl.calls.length, 1, 'a status is not a connection error, so nothing repeats');
});
