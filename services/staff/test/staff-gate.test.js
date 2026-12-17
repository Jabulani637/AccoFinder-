'use strict';

/**
 * `SessionAuth.isStaff` — who may read the staff desk (#59, roles brief §3 + §8 + §11.4).
 *
 * Brief §8 moved the register off this host and onto Operations, which turns "are you platform staff" from a
 * column a seed row set into a permission the identity service publishes as the `staff` capability token. There is
 * no `can_staff` column, so `core/IdentityClient.capabilities()` still derives `staff`/`admin` from the role word —
 * that derivation lives in the fold and nowhere else.
 *
 * The gate used to add its own second copy of it: `if (caps.length) … else STAFF_ROLES.includes(user.role)`. On the
 * two desks that really have columns — host, provider — that else-arm is a revocation hole, because an empty list
 * falls through to the stale word (§11.4). On this desk it was unreachable: the fold cannot return an empty list for
 * an account labelled `staff`. Asking the capability once is still the point — one rule, in one file — and the case
 * is written out below rather than assumed.
 *
 * Also pinned here: the desk's last raw role comparison — `requireAdminApi`, which guarded the writes §8 moved — is
 * gone rather than converted, so this file cannot grow a second answer to "is this an administrator".
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { SessionAuth } = require('../src/core/SessionAuth');

test('the two words the platform has always used for its own people still open the desk', () => {
  // No column backs these, so the word is the grant and the fold carries it (core/IdentityClient.capabilities()).
  assert.equal(SessionAuth.isStaff({ id: 1, role: 'staff' }), true);
  assert.equal(SessionAuth.isStaff({ id: 1, role: 'admin' }), true);
  assert.deepEqual(SessionAuth.STAFF_ROLES, ['staff', 'admin'], 'the vocabulary stays named, it just does not gate');
});

test('an empty capability list is not how a staff account is demoted, and the gate says so', () => {
  /* The honest reading of this door. There is no `can_staff` column, so `IdentityClient.capabilities()` adds the
     `staff` token straight from the word, without the `says()` guard the two real grant columns get: a payload of
     `capabilities: []` on an account still labelled `staff` folds to `['staff']` and stays on the desk. Removing a
     reviewer is therefore a `set-role` write to the identity service — which is what ops's register does — and the
     window left open is this desk's 60-second session cache, not a hole in the gate. Same finding, same wording, as
     services/ops/test/grants.test.js; the rule is documented in core/IdentityClient.js and is not contradicted here. */
  assert.equal(SessionAuth.isStaff({ id: 1, role: 'staff', capabilities: [] }), true);
  assert.equal(SessionAuth.isStaff({ id: 1, role: 'staff', capabilities: ['host'] }), true,
    'the word stands for staff because nothing else does; the list says only what it says');

  // What the gate did change: the `caps.length ? … : STAFF_ROLES.includes(user.role)` else-arm. After the fold, an
  // empty list can only arrive from an account whose word is not staff/admin, so the arm was unreachable for the
  // one case it claimed to cover and it is gone rather than kept as a second copy of the rule.
  assert.equal(SessionAuth.isStaff({ id: 1, role: 'seeker', capabilities: [] }), false);
  assert.equal(SessionAuth.isStaff({ id: 1, role: 'landlord', capabilities: [] }), false);
});

test('a grant the word does not mention opens the desk anyway', () => {
  // §1: one member, several desks. A host who is also back office is both, and neither answer replaces the other.
  assert.equal(SessionAuth.isStaff({ id: 1, role: 'landlord', capabilities: ['host', 'staff'] }), true);
  assert.equal(SessionAuth.isStaff({ id: 1, role: 'seeker', can_host: true, capabilities: ['host'] }), false,
    'a member approved to host is not thereby platform staff');
});

test('the desks a member may hold for other reasons do not read as staff', () => {
  for (const role of ['landlord', 'provider', 'manager', 'housekeeper', 'agency', 'seeker']) {
    assert.equal(SessionAuth.isStaff({ id: 1, role }), false, `${role} reaches Operations, not this desk`);
  }
  // A building manager holds the `ops` token; that is not the back-office register (§65's tiers on ops).
  assert.equal(SessionAuth.isStaff({ id: 1, role: 'manager', capabilities: ['ops'] }), false);
});

test('no session, no desk', () => {
  assert.equal(SessionAuth.isStaff(null), false);
  assert.equal(SessionAuth.isStaff(undefined), false);
  assert.equal(SessionAuth.isStaff({}), false);
});

test('the admin door this desk no longer mounts is gone, not merely unused', () => {
  assert.equal(SessionAuth.prototype.requireAdminApi, undefined,
    'brief §8 moved the writes to Operations; ops/src/core/SessionAuth.js is the single spelling of that door');
});

test('nothing in the staff source compares a role word any more', () => {
  /* The invariant the sweep was for: `user.role` may still be printed on a page, but no decision on this desk may
     read it. A comparison that comes back is a second answer to a question the capability list already answers. */
  const TIER_FROM_WORD = /\buser\.role\s*[!=]==|includes\(\s*\w*[uU]ser\.role\s*\)/;
  const root = path.join(__dirname, '..', 'src');
  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (full.endsWith('.js')) files.push(full);
    }
  };
  walk(root);
  assert.ok(files.length > 10, `the walk found ${files.length} files — the scan would prove nothing`);
  const offenders = [];
  for (const file of files) {
    const code = fs.readFileSync(file, 'utf8').split('\n')
      .filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line)).join('\n');
    if (TIER_FROM_WORD.test(code)) offenders.push(path.relative(root, file));
  }
  assert.deepEqual(offenders, [], `these files still gate on the role mirror: ${offenders.join(', ')}`);
});
