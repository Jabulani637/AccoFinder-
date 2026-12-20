'use strict';

/**
 * The response says what the transport policy is.
 *
 * Measured on the live estate on 2026-12-20 (`.scratch/qa/20-header-shapes.log`): `http://www.accofinder.com/`
 * answers `301 → https://www.accofinder.com/`, and the https page carries CSP, X-Frame-Options, Referrer-Policy
 * and Permissions-Policy — and **no `Strict-Transport-Security` anywhere in the estate**, on any of the ten
 * desks. So every visit that begins as a typed bare host or an `http://` link makes one plain-text request
 * before the redirect happens, and nothing in the answer teaches the browser to stop doing that next time.
 *
 * Two things are pinned here, and the second is the one a reviewer should push on. The header has to exist in
 * production, and it must NOT exist locally: this desk is developed over `http://localhost:3020`, and a browser
 * that learned an HSTS pin for localhost would refuse the very URL the runbook tells the next person to open.
 * The value is one day rather than a year because the estate shipped an http-scheme defect in its redirect
 * chain on 2026-12-14 (§11K); a year-long pin turns the next one of those into an unreachable site.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const SecurityHeaders = require('../src/middleware/SecurityHeaders');

const run = (overrides = {}) => {
  const config = Object.assign({
    isProduction: true,
    hasBrowserMap: false,
    chatPublicUrl: 'https://chat.accofinder.com',
    publicUrl: 'https://www.accofinder.com',
  }, overrides);
  const res = { headers: {}, setHeader(name, value) { this.headers[name.toLowerCase()] = value; } };
  let called = 0;
  new SecurityHeaders({ config }).middleware()({}, res, () => { called += 1; });
  return { headers: res.headers, next: called };
};

test('a production response pins the host to https for a day', () => {
  const { headers } = run();
  assert.equal(headers['strict-transport-security'], 'max-age=86400',
    'the redirect from http is already in place, so the browser can be told to skip it');
});

test('a local desk is never pinned, because the runbook says to open http://localhost:3020', () => {
  const { headers } = run({ isProduction: false });
  assert.equal(headers['strict-transport-security'], undefined,
    'an HSTS pin learned from a development host would block the development URL');
});

test('the pin names one host, not the whole zone', () => {
  const { headers } = run();
  assert.doesNotMatch(headers['strict-transport-security'], /includesubdomains/i,
    'every desk is its own hostname on its own certificate, so each earns its own pin');
  assert.doesNotMatch(headers['strict-transport-security'], /preload/i,
    'preload is a permanent, hard-to-undo listing, and it is not a decision for today');
});

test('the headers that were already there survive the change', () => {
  const { headers, next } = run();
  assert.equal(next, 1, 'the middleware still calls next exactly once');
  assert.match(headers['content-security-policy'], /^default-src 'self'/);
  assert.match(headers['content-security-policy'], /frame-ancestors 'self'/);
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['x-frame-options'], 'SAMEORIGIN');
  assert.equal(headers['referrer-policy'], 'strict-origin-when-cross-origin');
  assert.match(headers['permissions-policy'], /camera=\(\)/);
});

test('the policy stays narrow when there is no browser map, and widens only for the map', () => {
  const noMap = run({ hasBrowserMap: false });
  assert.doesNotMatch(noMap.headers['content-security-policy'], /mapbox/,
    'without a key the server-built panel is used, so the CDN hosts are not in the policy at all');
  const withMap = run({ hasBrowserMap: true });
  assert.match(withMap.headers['script-src'] || withMap.headers['content-security-policy'], /api\.mapbox\.com/);
  assert.match(withMap.headers['content-security-policy'], /worker-src 'self' blob:/,
    'Mapbox builds its parsing worker from a blob, so blob is allowed only alongside the map');
});
