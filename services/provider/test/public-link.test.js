'use strict';

/**
 * Config.publicLink (design R12/R13): a browser-facing sibling link is only worth printing when the
 * shared session cookie actually travels on it. The cookie belongs to the launch's cookie domain, so
 * a `.localhost` name read from an env file is not a link under a LAN-IP launch — it is a dead button.
 */
const test = require('node:test');
const assert = require('node:assert');

const { Config } = require('../src/core/Config');

function link(cookieDomain, envValue) {
  const c = Object.create(Config.prototype);
  c.env = envValue === null ? {} : { CF_CHAT_PUBLIC: envValue };
  c.cookieDomain = cookieDomain;
  return c.publicLink('CF_CHAT_PUBLIC', 'chat');
}

test('a sibling inside the cookie domain is kept', () => {
  assert.equal(link('.accofinder.localhost', 'http://chat.accofinder.localhost'), 'http://chat.accofinder.localhost');
  assert.equal(link('192.168.0.18', 'http://192.168.0.18:4000'), 'http://192.168.0.18:4000');
});

test('a sibling outside it answers null, not a host the session never reaches', () => {
  // The exact shape of the bug: an env file written for the .localhost topology, launched on a LAN IP.
  assert.equal(link('192.168.0.18', 'http://chat.accofinder.localhost'), null);
  assert.equal(link('.accofinder.localhost', 'http://localhost:4000'), null);
});

test('a suffix match is a subdomain, not any host that ends in the same characters', () => {
  assert.equal(link('.accofinder.localhost', 'http://notaccofinder.localhost'), null,
    '"…notaccofinder.localhost" is a different domain, and a cookie-domain prefix check is how redirects leak');
});

test('with no cookie domain there is nothing to check against, so the value stands', () => {
  assert.equal(link('', 'http://chat.accofinder.localhost'), 'http://chat.accofinder.localhost');
});
