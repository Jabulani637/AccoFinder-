'use strict';

/**
 * `ProviderAuth.holdsProvider` — who may open the tradesperson's desk (#59, roles brief §3 + §6 + §11.4).
 *
 * A provider reaches this desk through an approved `role_application(kind='provider')`, which the account service
 * writes as `maintenance.provider_profile`-adjacent truth and the identity payload publishes as the `provider`
 * capability. `account.users.role` is the mirror that may keep saying `provider` after ops withdraws the desk, so
 * the gate asks the capability and nothing else — the pre-§3 fallback lives inside `core/IdentityClient.capabilities()`
 * so that a desk deployed before the identity service still serves its providers, and a revocation does not.
 *
 * The three answers this desk makes are stacked, and the order is the design: no grant → wrong_role, suspended →
 * suspended, unverified → unverified. A revoked tradesperson must not be able to read the queue of jobs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { ProviderAuth } = require('../src/core/ProviderAuth');

function auth() {
  return new ProviderAuth({
    config: { role: 'provider', cookieName: 'cf_session', port: 3300 },
    identity: { validate: async () => null },
    profiles: { ensure: async () => true },
    logger: null,
  });
}

/** A passed, verified tradesperson — the shape `services/account` publishes for one. */
const passed = (over = {}) => ({
  id: 55, role: 'provider', can_provider: true, capabilities: ['provider'], is_verified: true, ...over,
});

test('an approved tradesperson opens the desk whatever the mirror on their row says', () => {
  // The application was approved after sign-up, so `role` may still read `seeker` until the sync lands (#59).
  assert.equal(auth().holdsProvider(passed({ role: 'seeker' })), true);
  assert.equal(auth().denialFor(passed({ role: 'seeker' })), null);
});

test('a withdrawn provider is turned away with the stale word still on the row', () => {
  /* This is the case the previous draft reopened: `capabilities: []` arrived, `caps.length` was 0, and the gate fell
     through to `role === 'provider'`. An empty list is the revocation talking (§11.4). */
  const revoked = { id: 55, role: 'provider', can_provider: false, capabilities: [], is_verified: true };
  assert.equal(auth().holdsProvider(revoked), false);
  const denial = auth().denialFor(revoked);
  assert.equal(denial.code, 'wrong_role');
  assert.equal(denial.reason, 'role');
});

test('a host who is also a provider holds both desks at once', () => {
  const both = passed({ role: 'landlord', can_host: true, capabilities: ['provider', 'host'] });
  assert.equal(auth().holdsProvider(both), true, 'the host grant does not answer for the provider one, or the reverse');
  assert.equal(auth().holdsProvider(passed({ can_host: true, capabilities: ['provider', 'host'] })), true);
});

test('a host alone is not a provider', () => {
  const hostOnly = { id: 55, role: 'landlord', can_host: true, capabilities: ['host'], is_verified: true };
  assert.equal(auth().holdsProvider(hostOnly), false);
});

test('a payload from before the grant columns still gets its desk', () => {
  assert.equal(auth().holdsProvider({ id: 55, role: 'provider', is_verified: true }), true,
    'an identity service older than 2026-12-15-role-grants.sql must not lock its providers out mid-deploy');
});

test('the desk is refused before verification and before suspension is even asked', () => {
  const unverified = passed({ is_verified: false });
  assert.equal(auth().denialFor(unverified).code, 'unverified');
  const suspended = passed({ is_suspended: true });
  assert.equal(auth().denialFor(suspended).code, 'suspended');
  // Both, and no grant: the desk answer comes first, because it is the reason that matters to a revoked account.
  assert.equal(auth().denialFor({ id: 55, role: 'provider', capabilities: [], is_suspended: true }).code, 'wrong_role');
});

test('the configured role word is not an authority of its own', () => {
  // `Config.role` is the literal 'provider' with no `CF_` setting behind it; it names the old door, it does not open
  // this one. A payload that states no provider grant is refused regardless of what the word says.
  assert.equal(auth().holdsProvider({ id: 55, role: 'provider', capabilities: [] }), false);
  assert.equal(auth().holdsProvider({ id: 55, role: 'provider', can_provider: false }), false);
});

test('no session is no denial: the caller sends the visitor to sign in', () => {
  assert.equal(auth().denialFor(null), null);
  assert.equal(auth().holdsProvider(null), false);
});
