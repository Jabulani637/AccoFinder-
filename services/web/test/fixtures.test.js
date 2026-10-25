'use strict';

/**
 * CF_FIXTURES=1 — the tests that keep a demo flag a demo flag.
 *
 * A fixture listing is a row from `fixtures/listings.json`, not a property anybody owns.
 * Serving one is fine while the listings table is empty; serving one *instead of* real
 * rows means a member applies to a page that cannot hold the application, so the record
 * is filed in this process and gone at the next restart. These tests pin the three doors
 * that lead there: the environment, the boot rule, and the notice a phantom application
 * would otherwise send.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Config = require('../src/core/Config');
const ApplicationService = require('../src/services/ApplicationService');

const FORM = {
  message: 'I work nearby and would like to move in at the start of December.',
  move_in_date: '2026-12-01',
  occupants: 2,
  employment: 'Contracted',
  monthly_income: '18000',
};

const FIXTURE = { id: 9001, title: 'Flat, Observatory', landlordId: 501, isFixture: true };
const REAL = { id: 9002, title: 'Room, Maitland', landlordId: 502, isFixture: false };

/** A service whose every outward door counts, instead of writing. */
function makeService({ listing, calls }) {
  return new ApplicationService({
    applicationRepo: {
      insertIfAbsent: async (row) => { calls.writes.push(row); return { id: 12, ...row }; },
      findForListingAndApplicant: async () => null,
    },
    listingService: { findViewable: async () => ({ listing, fixtures: listing.isFixture }) },
    eventRepo: {
      record: async (type, actor, payload) => { calls.events.push({ type, payload }); return { id: 1 }; },
    },
    profileService: {
      gate: async () => ({ available: false }),
      share: async () => 'disclosure-token',
    },
    notify: { send: async (trigger) => { calls.notices.push(trigger); return { delivered: true }; } },
    logger: null,
    config: { portalUrl: 'http://portal.accofinder.localhost' },
  });
}

const emptyCalls = () => ({ writes: [], events: [], notices: [] });

test('CF_FIXTURES=1 cannot switch on a production host', () => {
  assert.equal(new Config({ CF_ENV: 'production', CF_FIXTURES: '1' }).fixturesEnabled, false);
  assert.equal(new Config({ CF_ENV: 'production', CF_FIXTURES: 'true' }).fixturesEnabled, false);
  // The other spelling of the same host, for the operator who sets one and not the other.
  assert.equal(new Config({ CF_ENV: 'development', NODE_ENV: 'production', CF_FIXTURES: '1' }).fixturesEnabled, false);
});

test('CF_FIXTURES=1 switches on for development and off for anything else', () => {
  assert.equal(new Config({ CF_ENV: 'development', CF_FIXTURES: '1' }).fixturesEnabled, true);
  assert.equal(new Config({ CF_ENV: 'development', CF_FIXTURES: '0' }).fixturesEnabled, false);
  assert.equal(new Config({ CF_ENV: 'development' }).fixturesEnabled, false);
});

test('a fixture application is filed in memory and published to nobody', async () => {
  const calls = emptyCalls();
  const service = makeService({ listing: FIXTURE, calls });

  const out = await service.apply({
    listingId: FIXTURE.id,
    user: { id: 7, fullName: 'Thandi Nkosi' },
    body: FORM,
  });

  assert.equal(out.fixtures, true);
  assert.equal(calls.writes.length, 0, 'no applications.listing row for a listing that has no row');
  assert.equal(calls.events.length, 0, 'no outbox event naming an application that does not exist');
  assert.equal(calls.notices.length, 0, 'no notice to a landlord who does not exist');
  assert.equal(service.fixtureStore.size, 1, 'the member still sees their own demo application');
});

test('a database application still records its event and tells the landlord', async () => {
  const calls = emptyCalls();
  const service = makeService({ listing: REAL, calls });

  const out = await service.apply({
    listingId: REAL.id,
    user: { id: 7, fullName: 'Thandi Nkosi' },
    body: FORM,
  });

  assert.equal(out.fixtures, false);
  assert.equal(calls.writes.length, 1);
  assert.equal(calls.events.length, 1);
  assert.equal(calls.notices.length, 1);
  assert.equal(calls.writes[0].disclosureToken, 'disclosure-token');
});

test('a run with live rows reports fixtures as off, not as on-but-ignored', () => {
  const config = new Config({ CF_ENV: 'development', CF_FIXTURES: '1' });
  assert.equal(config.fixturesEnabled, true);
  config.fixturesSuppressed = true;
  assert.equal(config.fixturesEnabled, false, '/healthz and the demo banner must read one fact');
});

test('the running site drops fixtures as soon as the database has live rows', () => {
  const kernel = fs.readFileSync(path.join(__dirname, '..', 'src', 'Kernel.js'), 'utf8');
  assert.match(kernel, /if \(dbLive > 0\) \{[\s\S]{0,120}fixturesSuppressed = true;[\s\S]{0,120}fixtureLoader\.enabled = false;/,
    'Kernel.start() must suppress fixtures once the database reports live listings');
});
