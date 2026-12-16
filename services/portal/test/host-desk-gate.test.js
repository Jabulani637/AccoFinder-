'use strict';

/**
 * `SessionAuth.holdsHost` — who may open the Host Portal (#59, roles brief §3 + §11.4).
 *
 * The desk used to be opened by `account.users.role === 'landlord'`. That column is now a mirror: registration
 * makes a plain account, an approved application writes `can_host`, and the same member may hold the provider
 * desk at the same time. The gate asks the `host` grant of `core/IdentityClient.capabilities()`, which is the one
 * place that carries both arms of the rule — grants when the payload states them, the word only for a payload
 * from an identity service older than 2026-12-15-role-grants.sql.
 *
 * The case the earlier draft got wrong is written first: `capabilities: []` with a stale `role: 'landlord'` is a
 * revocation, and a check that read an empty list as "nothing said" fell through to the word and reopened the desk.
 *
 * No database, no Express, no identity call: the gate is a pure function of the payload, so it is driven directly.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { SessionAuth } = require('../src/core/SessionAuth');

/** The minimum a `SessionAuth` needs to answer its own rule; nothing here reaches the network. */
function auth(over = {}) {
  return new SessionAuth({
    config: { auth: { role: 'landlord', cacheMs: 60000, ...over.auth } },
    cookies: { session: () => null },
    identity: { validate: async () => null },
  });
}

test('a member approved to host reaches the desk even while the mirror says seeker', () => {
  const granted = { id: 41, role: 'seeker', can_host: true, capabilities: ['host'] };
  assert.equal(auth().holdsHost(granted), true, 'the grant opened the desk, the label did not');
  assert.equal(auth().denialFor(granted), null);
});

test('a revoked host is turned away even though the role word survived the decision', async () => {
  /* The whole point of #59 on this desk: ops withdraws the desk by writing grants, and `users.role` is documented
     as the field that may lag (brief §3). "Empty list" is an answer, not silence (§11.4). */
  const revoked = { id: 41, role: 'landlord', can_host: false, capabilities: [] };
  assert.equal(auth().holdsHost(revoked), false);
  const denial = auth().denialFor(revoked);
  assert.equal(denial.status, 403);
  assert.equal(denial.reason, 'role');
});

test('a payload from before the grant columns still gets its desk', () => {
  // Deploy-order safety: an account service that publishes neither `capabilities` nor the columns is answered from
  // the word — inside the fold, once, rather than as a second copy in the gate that could disagree with it.
  const legacy = { id: 41, role: 'landlord' };
  assert.equal(auth().holdsHost(legacy), true, 'no landlord on the platform is locked out by a deploy order');
});

test('holding the provider desk does not replace the host desk, and holding both opens both', () => {
  // Brief §3: a member may be seeker, host and provider at once. One capability is never answered with another.
  const both = { id: 41, role: 'provider', can_host: true, can_provider: true, capabilities: ['host', 'provider'] };
  assert.equal(auth().holdsHost(both), true);
  const tradesOnly = { id: 41, role: 'provider', can_provider: true, capabilities: ['provider'] };
  assert.equal(auth().holdsHost(tradesOnly), false, 'a plumber is not thereby a landlord');
});

test('the configured word is not an authority of its own', () => {
  /* `Config.auth.role` is the literal 'landlord' with no `CF_` setting behind it. Left as documentation of the old
     door, but pointing it somewhere else must not move the door: the answer comes from the grant list. */
  const seeker = { id: 41, role: 'seeker', capabilities: [] };
  assert.equal(auth({ auth: { role: 'seeker' } }).holdsHost(seeker), false);
});

test('a platform account does not borrow the host desk from its own word', () => {
  for (const user of [{ id: 1, role: 'admin' }, { id: 1, role: 'staff' }, { id: 1, role: 'manager' }]) {
    assert.equal(auth().holdsHost(user), false, `${user.role} reads the register, it does not manage listings`);
  }
  // Unless the register actually granted it: staff can host, and then the desk is open like anyone else's.
  assert.equal(auth().holdsHost({ id: 1, role: 'staff', can_host: true, capabilities: ['staff', 'host'] }), true);
});

test('suspension is answered before the grant, and reads as its own reason', () => {
  const suspended = { id: 41, role: 'landlord', can_host: true, capabilities: ['host'], is_suspended: true };
  const denial = auth().denialFor(suspended);
  assert.equal(denial.status, 403);
  assert.equal(denial.code, 'suspended');
  assert.equal(denial.reason, 'suspended');
});

test('no session has no denial: the caller redirects to sign-in instead', () => {
  assert.equal(auth().denialFor(null), null, 'CONTRACTS §2 — anonymous is 302, not 403');
  assert.equal(auth().holdsHost(null), false);
  assert.equal(auth().holdsHost(undefined), false);
});
