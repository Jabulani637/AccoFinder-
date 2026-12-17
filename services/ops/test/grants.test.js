'use strict';

/**
 * `core/Grants.js` — the one answer to "does this account hold this tier?" (#59, roles brief §3 + §11.4).
 *
 * Five services and three router doors used to spell the same question five ways, and two of them spelled it as a
 * comparison against `account.users.role`. That mirror is what the brief says may lag: it can still say `landlord`
 * after the platform withdrew the host desk, and it can still say `seeker` on an account the register granted
 * yesterday. These cases pin the rule the whole console now shares, including the case a plain
 * "use the list when it is not empty" check gets wrong — an account whose list came back **empty because the grant
 * was taken**, with a stale word still sitting in `role`.
 *
 * No database, no Express: this is the vocabulary, so it is driven directly.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { Grants, DEFAULTS } = require('../src/core/Grants');

/** A shipped-shaped config, so a case can show a deployment overriding one vocabulary and nothing else. */
function config(over = {}) {
  return {
    opsCapabilities: ['host', 'ops', 'staff', 'admin'],
    opsRoles: ['landlord', 'manager', 'housekeeper', 'admin', 'agency'],
    backOfficeCapabilities: ['staff', 'admin'],
    backOfficeRoles: ['staff', 'admin'],
    adminCapabilities: ['admin'],
    adminRoles: ['admin'],
    ...over,
  };
}

test('staff and admin are the two tokens whose word is the grant, until the register has a column for them', () => {
  /* There is no `can_staff` column: `IdentityClient.capabilities()` derives those two tokens from the role, so an
     account labelled `admin` does hold the write tier — the documented design (core/IdentityClient.js), not a leak.
     Removing an administrator is therefore a `set-role` write to the identity service, which moves the word along
     with it, and the only window left is ops' 60-second session cache. What the list *can* do is say more than the
     word does, which is the case a `role === 'admin'` compare had no way to express at all. */
  const demoted = { id: 7, role: 'staff', capabilities: ['staff'] };
  assert.equal(Grants.administrator(demoted, config()), false, 'a reviewer is not an administrator');
  assert.equal(Grants.board(demoted, config()), true, 'and he still reads the register');

  const promoted = { id: 7, role: 'staff', capabilities: ['staff', 'admin'] };
  assert.equal(Grants.administrator(promoted, config()), true, 'the list wins where it says more than the word');
});

test('the two desks with columns of their own answer to the columns', () => {
  // `can_host` / `can_provider` are the grants the account service really stores, so where the payload states one the
  // column answers and the surviving label cannot contradict it (brief §3, §11.4).
  const granted = { id: 7, role: 'seeker', can_host: true, capabilities: ['host'] };
  assert.equal(Grants.desk(granted, config()), true, 'a fresh grant is not refused by a lagging label');
  assert.equal(Grants.hostDesk(granted), true);
});

test('a payload that states grants and states none is refused, not defaulted to its word', () => {
  /* The hole this closes: `capabilities: []` is an answer, not silence. `IdentityClient.capabilities()` folds the
     word in only where the payload says nothing about that desk, so an emptied list folds to an empty list — and a
     check that reads "empty" as "nothing said" would fall through to `role: landlord` and hand the host desk back
     to a member the platform just revoked (brief §11.4). */
  const revoked = { id: 7, role: 'landlord', can_host: false, capabilities: [] };
  assert.equal(Grants.holds(revoked, ['host'], ['landlord']), false);
  assert.equal(Grants.desk(revoked, config()), false);
  assert.equal(Grants.hostDesk(revoked), false);

  // The same account before the decision, stated honestly: the grant is there, so the door is open.
  assert.equal(Grants.desk({ id: 7, role: 'seeker', can_host: true, capabilities: ['host'] }, config()), true);
});

test('a word-only payload still opens its door, which is what an older identity service sends', () => {
  // No `capabilities` array and no grant columns: the word is the only evidence there is, and refusing here would
  // lock every administrator out of the register for the length of a deploy order (§3 "may remain temporarily").
  for (const [word, tier] of [['admin', 'administrator'], ['staff', 'board'], ['landlord', 'desk'], ['agency', 'desk']]) {
    assert.equal(Grants[tier]({ id: 1, role: word }, config()), true, `${word} reaches the ${tier} tier`);
  }
  assert.equal(Grants.board({ id: 1, role: 'landlord' }, config()), false);
  assert.equal(Grants.administrator({ id: 1, role: 'staff' }, config()), false);
});

test('an empty configured vocabulary closes the door even for an account that holds the token', () => {
  // A deployment that clears CF_OPS_ADMIN_CAPABILITIES has closed the write tier. Falling back to the role word
  // would reopen it by accident, which is the opposite of what setting it to nothing means.
  assert.equal(Grants.administrator({ id: 1, role: 'admin', capabilities: ['admin'] }, config({ adminCapabilities: [] })), false);
});

test('the fallbacks are the shipped Config defaults, not a second policy', () => {
  // `config` is optional everywhere because these services get a partial one in tests and in the composition root.
  assert.equal(Grants.administrator({ id: 1, role: 'admin' }), true);
  assert.equal(Grants.board({ id: 1, role: 'staff' }), true);
  assert.equal(Grants.desk({ id: 1, role: 'housekeeper' }), true);
  assert.equal(Grants.desk({ id: 1, role: 'seeker', capabilities: [] }), false);
  assert.deepEqual(DEFAULTS.admin.capabilities, ['admin']);
  assert.deepEqual(DEFAULTS.board.roles, ['staff', 'admin']);
});

test('nothing is granted to an account that is not there', () => {
  for (const user of [null, undefined, {}]) {
    assert.equal(Grants.desk(user, config()), false);
    assert.equal(Grants.board(user, config()), false);
    assert.equal(Grants.administrator(user, config()), false);
    assert.equal(Grants.hostDesk(user), false);
  }
});

/**
 * The sweep itself, read as text: #59 is "no access decision is answered by the mirror", and the way that quietly
 * comes back is a new `user.role === 'admin'` in a service that re-checks authority. Comments are stripped first
 * because these files *explain* the word they no longer read.
 */
test('no operations service answers a tier question with the role word', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const SRC = path.join(__dirname, '..', 'src');
  const files = [
    'core/Grants.js', 'core/SessionAuth.js',
    'services/AgencyService.js', 'services/ApplicationQueueService.js', 'services/DeskSyncService.js',
    'services/LeadService.js', 'services/ListingReviewService.js', 'services/MembershipService.js',
    'services/ProviderBoardService.js', 'services/StatementService.js', 'services/SupportService.js',
    'services/UserAdminService.js',
    'controllers/AgencyController.js', 'controllers/StatementController.js', 'controllers/SupportController.js',
    'controllers/UserAdminController.js',
  ];
  // What is forbidden: a tier decided from `role`. What is allowed and stays: a member row's own role inside one
  // building (`r.role === 'housekeeper'`), the words a register lists, and Grants' documented fallback.
  const TIER_FROM_WORD = /\buser\.role\s*[!=]==|\badminUser\.role\s*[!=]==|includes\(\s*\w+\.role\s*\)/;
  for (const file of files) {
    const code = fs.readFileSync(path.join(SRC, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const hits = code.split('\n').filter((line) => TIER_FROM_WORD.test(line));
    assert.deepEqual(hits, [], `${file} must ask Grants, not the mirror:\n${hits.join('\n')}`);
  }
});
