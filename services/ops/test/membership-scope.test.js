'use strict';

/**
 * The ops scope, resolved from evidence rather than from one word (#59, roles brief §3 + §9).
 *
 * `MembershipService.scopeFor()` used to read `user.role` and query exactly one table: the account mirror decided
 * whether you were an owner, an agency principal, a worker, or nobody. On the roles brief that word is a
 * compatibility mirror that may name one desk while `ops.members` and `ops.agencies` hold another, so a member who
 * owns a cottage and cleans a neighbour's building could be locked out of one of the two by a label. These cases
 * pin both halves of the fix: **a scope the tables prove is always found**, and **the word still decides which
 * probe runs first**, so nothing about a single-desk account's cost or shape changed.
 *
 * No database, no Express: the two repositories are replaced by counters, because the question here is which
 * reads happen and what the resolved scope says — not SQL.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { MembershipService } = require('../src/services/MembershipService');

const OWNED = [{ id: '11', name: 'Cottage', address: '1 Sea Point', suburb: 'Sea Point', city: 'Cape Town' }];
const MEMBERSHIP = [{
  property_id: '22', property_name: 'Flats', address: '2 Long', suburb: 'CBD', city: 'Cape Town',
  landlord_id: '90', role: 'housekeeper', status: 'active', user_id: 5,
}];
const AGENCY = [{ id: '7', name: 'Harbour Lettings', status: 'active' }];
const MANDATE = [{
  id: '33', name: 'Bay House', address: '3 Beach', suburb: 'Blouberg', city: 'Cape Town', landlord_id: '91',
}];

/**
 * Both repos record every call, so a case can assert the *order* as well as the answer.
 * @param {{owned?:object[], memberships?:object[], agencies?:object[], mandates?:object[], agencyUser?:object[]}} rows
 */
function desk(rows = {}) {
  const calls = [];
  const service = new MembershipService({
    org: {
      async propertiesOwnedBy() { calls.push('owner'); return rows.owned || []; },
      async activeMemberships() { calls.push('member'); return rows.memberships || []; },
    },
    agency: rows.agencyless ? null : {
      async agenciesOwnedBy() { calls.push('agency'); return rows.agencies || []; },
      async mandatePropertiesForAgency() { return rows.mandates || []; },
      async mandatePropertiesForUser() { calls.push('agency_user'); return rows.agencyUser || []; },
    },
    identity: {},
    config: {},
    logger: { warn() {}, info() {}, debug() {} },
  });
  return { service, calls };
}

test('the word still comes first: a landlord resolves on one read', async () => {
  const { service, calls } = desk({ owned: OWNED });
  const scope = await service.scopeFor({ id: 5, role: 'landlord' });
  assert.equal(scope.kind, 'owner');
  assert.equal(scope.canManageStaff, true);
  assert.equal(scope.seesOwnerWideDocs, true);
  assert.equal(scope.property.id, 11, 'ids are numbers, as the views read them');
  assert.deepEqual(calls, ['owner'], 'a landlord who owns does not also go looking for a job');
});

test('a worker gets the team scope, and the member row says what they are', async () => {
  const { service, calls } = desk({ memberships: MEMBERSHIP });
  const scope = await service.scopeFor({ id: 5, role: 'housekeeper' });
  assert.equal(scope.kind, 'member');
  assert.equal(scope.isHousekeeper, true, 'read off ops.members, not off the account mirror');
  assert.equal(scope.canManageStaff, false);
  assert.equal(scope.viaAgency, false);
  assert.deepEqual(calls, ['member', 'agency_user']);
});

test('a word that names one desk no longer hides the other', async () => {
  // The defect #59 is about: the mirror says landlord, the databases say he also works a building he does not own.
  const { service, calls } = desk({ owned: [], memberships: MEMBERSHIP });
  const scope = await service.scopeFor({ id: 5, role: 'landlord' });
  assert.equal(scope.kind, 'member', 'the job survives the label');
  assert.equal(scope.property.id, 22);
  assert.deepEqual(calls, ['owner', 'member', 'agency_user']);
});

test('a plain account is read from its grants, not from the word', async () => {
  const { service, calls } = desk({ owned: OWNED });
  const scope = await service.scopeFor({ id: 5, role: 'seeker', capabilities: ['host'] });
  assert.equal(scope.kind, 'owner', 'the roles brief creates exactly this account');
  assert.deepEqual(calls, ['owner']);
});

test('a lagging mirror opens nothing that the grant closed', async () => {
  const { service } = desk({ owned: [], memberships: MEMBERSHIP });
  // Provider word, provider grant, no host desk: the work he was hired for is still his, and no owner row appears.
  const scope = await service.scopeFor({
    id: 5, role: 'provider', can_provider: true, capabilities: ['provider'],
  });
  assert.equal(scope.kind, 'member');
  assert.equal(scope.canManageStaff, false, 'a housekeeper row is not a manager row');
});

test('the owner rows are the member’s own, whatever the word says', async () => {
  const { service } = desk({ owned: OWNED });
  const scope = await service.scopeFor({ id: 5, role: 'landlord', can_host: false, capabilities: [] });
  assert.equal(scope.kind, 'owner');
  assert.equal(scope.landlordId, 5, 'the scope is keyed on the account, so a fall-through cannot reach a stranger');
});

test('an agency principal keeps the mandate scope, and the mandate is the authorisation', async () => {
  const { service } = desk({ agencies: AGENCY, mandates: MANDATE });
  const scope = await service.scopeFor({ id: 5, role: 'agency' });
  assert.equal(scope.kind, 'agency');
  assert.deepEqual(scope.agencyIds, [7]);
  assert.equal(scope.property.id, 33);
  assert.equal(scope.seesOwnerWideDocs, false, 'a mandate is not ownership');

  // Suspension removes it on the next request: no active agency, so no mandate to walk.
  const { service: suspended } = desk({ agencies: [{ id: '7', status: 'suspended' }] });
  const second = await suspended.scopeFor({ id: 5, role: 'agency' });
  assert.equal(second.kind, 'none');
  assert.equal(second.canManageAgency, true, 'the page still opens, on the agency that can no longer work');
});

test('a platform door has no building of its own, and asks no questions', async () => {
  for (const word of ['admin', 'staff']) {
    const { service, calls } = desk({ owned: OWNED, memberships: MEMBERSHIP, agencies: AGENCY });
    const scope = await service.scopeFor({ id: 5, role: word });
    assert.equal(scope.kind, 'none', `${word} is not a landlord`);
    assert.deepEqual(calls, [], `${word} does not go looking through the register`);
  }
});

test('a platform account that really holds the host desk gets its own property', async () => {
  const { service } = desk({ owned: OWNED });
  const scope = await service.scopeFor({ id: 5, role: 'admin', can_host: true });
  assert.equal(scope.kind, 'owner');
  assert.equal(scope.canManageStaff, true);
});

test('nobody is nobody: no rows anywhere answers the empty scope', async () => {
  const { service } = desk({});
  const scope = await service.scopeFor({ id: 5, role: 'seeker' });
  assert.equal(scope.kind, 'none');
  assert.equal(scope.property, null);
  assert.equal(scope.canManageStaff, false);
  assert.equal(scope.canManageAgency, false);
});

test('?property= picks the building inside the scope the account has', async () => {
  const { service } = desk({ owned: [OWNED[0], { ...OWNED[0], id: '12', name: 'Flat 4' }] });
  const scope = await service.scopeFor({ id: 5, role: 'landlord' }, '12');
  assert.equal(scope.property.id, 12);
  assert.equal(scope.properties.length, 2);

  // A building outside the scope must not be selected — the scope is the authorisation.
  const stray = await service.scopeFor({ id: 5, role: 'landlord' }, '999');
  assert.equal(stray.property.id, 11, 'falls back to the first of the member’s own');
});

test('with no agency repository the scope still resolves', async () => {
  const { service } = desk({ owned: OWNED, agencyless: true });
  assert.equal((await service.scopeFor({ id: 5, role: 'agency' })).kind, 'owner');
});
