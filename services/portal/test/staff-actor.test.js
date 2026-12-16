'use strict';

/**
 * The host desk's three back-office rules, asked of the grants and of ownership (#59, brief §3).
 *
 * `ListingService.submit` decides whether a saved listing publishes or waits in the review queue, `ListingService.save`
 * decides what reason a rent move is recorded under, and `NegotiationService.savePricing` decides whose verification it
 * can see. All three read `actor.role === 'staff'` until this change, which answered two questions wrongly the moment an
 * account could hold more than one desk: an administrator whose row reads `admin` published a colleague's listing
 * unreviewed, and a member who works the console and rents out their own flat had their own post sent for review.
 *
 * The rule needs both halves, so it is one function: `holds('staff' | 'admin')` says who the account is, and the id
 * comparison says whose row this is. Pinning the pair in one place is the point — three call sites that each spelled it
 * out would be three chances to get one of them wrong.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { IdentityClient } = require('../src/core/IdentityClient');

const SRC = path.join(__dirname, '..', 'src');

/** The internal §8.3 shape: a back-office actor named by a desk, not by a session. */
const INTERNAL = (id) => ({ id, role: 'staff', capabilities: ['staff'] });

test("the desk question is the grant, and 'admin' is one of the answers", () => {
  assert.equal(IdentityClient.holds({ role: 'admin' }, 'staff', 'admin'), true);
  assert.equal(IdentityClient.holds({ role: 'staff', capabilities: [] }, 'staff', 'admin'), true,
    'staff/admin have no column to withdraw, so the word is the grant — the caveat ops/test/grants.test.js pins');
  assert.equal(IdentityClient.holds({ id: 4, role: 'landlord', can_host: true }, 'staff', 'admin'), false,
    'a host is not back office because they hold a desk');
  assert.equal(IdentityClient.holds(null, 'staff'), false);
  assert.equal(IdentityClient.holds({}, 'staff', 'admin'), false);
});

test('a back-office account on somebody else’s row is a staff action', () => {
  // The §8.3 call: staff adding a unit for a member. This is the case that must stay queued (§5).
  assert.equal(IdentityClient.actsAsStaff(INTERNAL('41'), 9), true);
  assert.equal(IdentityClient.actsAsStaff({ id: '41', role: 'staff', capabilities: ['staff'] }, 9), true);
  // The word alone used to miss this: an administrator whose row reads `admin` took the owner's branch and
  // published without a second pair of eyes.
  assert.equal(IdentityClient.actsAsStaff({ id: '41', role: 'admin' }, 9), true);
});

test('an actor the calling desk names but does not identify is still back office', () => {
  // `by` is optional on POST /internal/listings; without an id there is no ownership to check, and the token that
  // reached the route is the claim. Falling through to the landlord branch here would publish the row.
  assert.equal(IdentityClient.actsAsStaff(INTERNAL(undefined), 9), true);
  assert.equal(IdentityClient.actsAsStaff(INTERNAL(null), 9), true);
});

test('a member who works the console still publishes their own flat themselves', () => {
  const hostOfficer = { id: '9', role: 'staff', capabilities: ['host', 'staff'], can_host: true };
  assert.equal(IdentityClient.actsAsStaff(hostOfficer, 9), false,
    'it is their accommodation and their call — §5\'s own sentence');
  assert.equal(IdentityClient.actsAsStaff(hostOfficer, '9'), false, 'the ids are compared as the strings they arrive as');
  assert.equal(IdentityClient.actsAsStaff(hostOfficer, 12), true,
    'on somebody else\'s row the same account is the back office');
});

test('an account with no staff grant is not back office however it is labelled', () => {
  assert.equal(IdentityClient.actsAsStaff({ id: '3', role: 'landlord', can_host: true }, 9), false);
  assert.equal(IdentityClient.actsAsStaff({ id: '3', role: 'provider', can_provider: true }, 9), false);
  /* An Operations reviewer is not the platform's own staff. #65 split those tiers on purpose — an ops account reads the
     queues, only staff/admin act as the back office — so `ops` alone must not take the staff path on this desk. */
  assert.equal(IdentityClient.actsAsStaff({ id: '3', role: 'manager', capabilities: ['ops'] }, 9), false);
  assert.equal(IdentityClient.actsAsStaff(null, 9), false);
  assert.equal(IdentityClient.actsAsStaff(undefined, 9), false);
  // A revoked host whose label survives is not a host here either, and never was a staff member.
  assert.equal(IdentityClient.actsAsStaff({ id: '3', role: 'landlord', can_host: false, capabilities: [] }, 9), false);
});

test('the ownership half is asked of the row, at every call site', () => {
  const read = (rel) => fs.readFileSync(path.join(SRC, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '');
  const listing = read(path.join('services', 'ListingService.js'));
  const pricing = read(path.join('services', 'NegotiationService.js'));

  assert.match(listing, /const byStaff = IdentityClient\.actsAsStaff\(actor, landlordId\)/,
    'the publish-vs-queue branch names the row it is asking about');
  assert.match(listing, /IdentityClient\.actsAsStaff\(actor, landlordId\) \? 'staff' : 'landlord'/,
    'the rent-history reason is the same question');
  assert.match(pricing, /const isStaff = IdentityClient\.actsAsStaff\(actor, landlordId\)/,
    'Premium\'s unreadable-verification path is the same question');

  // And the word is gone from the rules. `actor_role: actor?.role` stays on purpose: that column is a snapshot of the
  // label the account carried when the row moved, which is a fact about the write, not an authority.
  for (const [name, src] of [['ListingService', listing], ['NegotiationService', pricing]]) {
    assert.doesNotMatch(src, /actor\.role\s*===/, `${name} no longer decides anything from the actor's word`);
  }
});
