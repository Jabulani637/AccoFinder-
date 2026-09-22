'use strict';

/**
 * ARCHITECTURE §9.1.2 for services/staff. The client is the only way this service reaches
 * account, notify and the market API, so these four assertions are the whole containment
 * contract: one retry for a read, none for a write, none after our own deadline, and a
 * breaker that stops dialling a dead peer.
 *
 * A fake fetch is used rather than a socket because what is under test is which outcome
 * the client acts on, and only a fake can hand back an AbortError on cue.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Config } = require('../src/core/Config');
const { HttpClient } = require('../src/core/HttpClient');

function client(overrides = {}) {
  return new HttpClient({
    baseUrl: 'http://peer.test',
    name: 'account',
    timeoutMs: 200,
    ...overrides,
  });
}

/** Records every dial, then answers however `reply` says. */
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

/** A peer that accepts and never answers: the client's own signal is what ends it. */
function silentPeer() {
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

test('a read that hits a hung-up peer is dialled exactly once more', async () => {
  const fetchImpl = scriptedFetch(hungUp);
  const http = client({ fetchImpl });

  await assert.rejects(http.request('GET', '/api/x'), /not reachable|not responding/);
  assert.equal(fetchImpl.calls.length, 2, 'one retry, and only one');
  assert.equal(http.calls.retried, 1);
  assert.equal(http.calls.sent, 2);
});

test('a write is never sent twice — the peer may already have acted on it', async () => {
  const fetchImpl = scriptedFetch(hungUp);
  const http = client({ fetchImpl });

  await assert.rejects(http.request('POST', '/api/notify', { body: { kind: 'flagged' } }));
  assert.equal(fetchImpl.calls.length, 1, 'a repeated POST would tell the member twice');
  assert.equal(http.calls.retried, 0);
});

test('our own timeout is not replayed: the budget is already spent', async () => {
  const fetchImpl = silentPeer();
  const http = client({ fetchImpl });

  const started = Date.now();
  await assert.rejects(http.request('GET', '/api/x'), /not reachable/);
  const elapsed = Date.now() - started;
  assert.equal(fetchImpl.calls.length, 1, 'a second dial would double the wait the cap exists for');
  assert.ok(elapsed < 900, `the call cost ${elapsed}ms, not the 200ms it was given`);
  assert.equal(http.breaker.failures, 1, 'a timeout is still a transport failure');
});

test('three lost peers open the breaker and the fourth call never leaves the process', async () => {
  const fetchImpl = scriptedFetch(hungUp);
  const http = client({ fetchImpl, threshold: 3, openMs: 15000 });

  for (let i = 0; i < 3; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(http.request('POST', '/api/x', { body: { a: 1 } }));
  }
  assert.equal(http.breaker.state, 'open');

  const dialsSoFar = fetchImpl.calls.length;
  let refusal = null;
  try {
    await http.request('GET', '/api/x');
  } catch (err) {
    refusal = err;
  }
  assert.equal(fetchImpl.calls.length, dialsSoFar, 'the breaker refused before a socket existed');
  assert.match(refusal.message, /not responding/);
  assert.equal(http.calls.refused, 1);
});

test('a request-path peer gets the 2 s cap by default', () => {
  // A directory with no .env, so this reads the code's defaults rather than the dev file.
  const bare = new Config({ rootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'acco-staff-cfg-')) });
  assert.equal(bare.peerTimeoutMs, 2000, '§9.1.2: a request-path call may not exceed 2 s');
  assert.equal(bare.identityTimeoutMs, 2000);
});
