'use strict';

/**
 * `NotifyAuth.holdsRole` / `denialFor` — the bell is for everyone, the premium channel is for owners (#59, brief §3
 * + §11.4).
 *
 * The engine's rules were written as role lists in Config — `ownerRoles: ['landlord','admin']`, the accounts the
 * premium notices are billed to — and §3 turned those words into grants a member can hold next to others. So the
 * list is translated into capability tokens (`NotifyAuth.ROLE_CAPABILITY`) and asked of
 * `core/IdentityClient.capabilities()`, which is where the pre-§3 fallback lives.
 *
 * The old shape was `caps.length ? … : roles.includes(user.role)`. The else-arm is where this desk leaked: a member
 * whose host desk was revoked arrives as `capabilities: []` — no length — and the stale word on their row kept the
 * premium toggle on for them (§11.4). A `staff`/`admin` account is the documented exception: those two tokens have
 * no column, so their word *is* their grant and the fold carries it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { NotifyAuth } = require('../src/core/NotifyAuth');

const OWNER_ROLES = ['landlord', 'admin'];

function auth() {
  return new NotifyAuth({
    config: { ownerRoles: OWNER_ROLES, cookieName: 'cf_session' },
    identity: { validate: async () => null },
    contacts: { remember: async () => true },
    logger: null,
  });
}

test('the two words the owner list names still answer, through their grants', () => {
  assert.equal(auth().holdsRole({ id: 9, role: 'landlord', can_host: true, capabilities: ['host'] }, OWNER_ROLES), true);
  assert.equal(auth().holdsRole({ id: 9, role: 'admin', capabilities: ['staff', 'admin'] }, OWNER_ROLES), true);
});

test('a revoked host loses the premium channel with the word still on the row', () => {
  /* The leak: `capabilities: []` has no length, so the old else-arm read `roles.includes(user.role)` and answered
     "owner" for a member the register had just withdrawn. An emptied list is the revocation speaking. */
  const revoked = { id: 9, role: 'landlord', can_host: false, capabilities: [] };
  assert.equal(auth().holdsRole(revoked, OWNER_ROLES), false);
  const denial = auth().denialFor(revoked, { roles: OWNER_ROLES });
  assert.equal(denial.status, 403);
  assert.equal(denial.code, 'wrong_role');
});

test('a payload from before the grant columns is still answered from its word', () => {
  // Deploy-order safety, carried by the fold rather than copied here.
  assert.equal(auth().holdsRole({ id: 9, role: 'landlord' }, OWNER_ROLES), true);
  assert.equal(auth().holdsRole({ id: 9, role: 'admin' }, OWNER_ROLES), true);
});

test('the host grant reaches the premium card even when the mirror never changed', () => {
  /* holdsRole's reason to exist: `RoleApplicationService.grant()` deliberately leaves `role` alone for an account
     that already has a word, so a building manager approved to host is an owner and the word would say otherwise. */
  const manager = { id: 9, role: 'manager', can_host: true, capabilities: ['ops', 'host'] };
  assert.equal(auth().holdsRole(manager, OWNER_ROLES), true);
});

test('a provider, a seeker and a plain staff account are not owners of the premium channel', () => {
  assert.equal(auth().holdsRole({ id: 9, role: 'provider', can_provider: true, capabilities: ['provider'] }, OWNER_ROLES),
    false, 'a tradesperson is billed for the trades desk, not this one');
  assert.equal(auth().holdsRole({ id: 9, role: 'seeker', capabilities: [] }, OWNER_ROLES), false);
  assert.equal(auth().holdsRole({ id: 9, role: 'manager', capabilities: ['ops'] }, OWNER_ROLES), false,
    'reading a building is not holding a property');
});

test('a caller that already speaks in grants gets the same answer', () => {
  assert.equal(auth().holdsRole({ id: 9, role: 'landlord', can_host: true, capabilities: ['host'] }, ['host']), true);
  assert.equal(NotifyAuth.tokensFor(OWNER_ROLES).join(','), 'host,staff');
  assert.equal(NotifyAuth.tokensFor(['landlord', 'landlord']).length, 1, 'a repeated word is one question');
});

test('the inbox belongs to every signed-in account: no list, no denial', () => {
  const seeker = { id: 9, role: 'seeker', capabilities: [] };
  assert.equal(auth().denialFor(seeker), null, 'a seeker gets application updates too');
  /* An empty list is not "no rule": it is an allow-list with nothing on it, and it denies. That is how this method
     answered before the sweep and it answers the same way after it — a caller with no roles to ask passes `null`. */
  assert.equal(auth().denialFor(seeker, { roles: [] }).code, 'wrong_role');
  assert.equal(auth().holdsRole(seeker, null), false, 'and a decoration that has nothing to ask reads as no');
});

test('suspension is its own answer, ahead of the role rule', () => {
  const suspended = { id: 9, role: 'landlord', can_host: true, capabilities: ['host'], is_suspended: true };
  const denial = auth().denialFor(suspended, { roles: OWNER_ROLES });
  assert.equal(denial.code, 'suspended');
  assert.equal(auth().denialFor(null, { roles: OWNER_ROLES }), null);
});
