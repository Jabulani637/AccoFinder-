'use strict';

/**
 * L7 — the application review page (design package 2-screens/02 §L7, 5-delta-vs-portal-today line
 * for `/applications/:id`).
 *
 * L7 exists because a landlord cannot see two facts at once today: the day an applicant asked for,
 * and what their own calendar has drawn over that day. The page must therefore get the verdict from
 * AvailabilityService's chain (the same maths the calendar and the seeker filter run), must put the
 * unit and building in the header, and must not show one more field of personal data than the list
 * page already showed — the rental details stay behind the applicant's disclosure token.
 *
 * No test here touches Postgres (the portal convention): the services are fakes that return the
 * shapes the real ones return, the SQL the row comes from is asserted on its text, and the real
 * numbers are proven by the dev fixture on the running portal.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { PageController } = require('../src/controllers/PageController');
const { ApplicationController } = require('../src/controllers/ApplicationController');
const { ApplicationService } = require('../src/services/ApplicationService');
const { AvailabilityService } = require('../src/services/AvailabilityService');
const { ApplicationRepository } = require('../src/repositories/ApplicationRepository');
const { HttpError } = require('../src/core/HttpError');

const LANDLORD = '3';
const TODAY = '2026-10-12';
const realToday = AvailabilityService.today;
AvailabilityService.today = () => TODAY;
test.after(() => { AvailabilityService.today = realToday; });

/** Flat 3 (listing 9) in Klipfontein Court, blocked for renovation across the whole of November. */
const BLOCKS = [{ id: '2', starts_on: '2026-11-01', ends_on: '2026-11-30', reason: 'renovation', note: 'Damp in the bedroom' }];
const CALENDAR = {
  listing: { id: '9', title: 'Flat 3', status: 'live', property_id: '1', available_from: '2026-10-01' },
  blocks: BLOCKS,
  today: TODAY,
  next_free: '2026-12-01',
  stale_from: null,
  pending: [{ id: '6', applicant_id: '4', move_in_date: '2026-12-05', first_name: 'Demo' }],
};

const applicationRow = (over = {}) => ({
  id: '6',
  listing_id: '9',
  applicant_id: '4',
  status: 'pending',
  message: 'I work at the hospital nearby and can pay the deposit in two instalments.',
  move_in_date: new Date(2026, 11, 5),
  occupants: 2,
  monthly_income: '21000',
  employment: 'employed',
  decision_note: null,
  decision_letter: '',
  disclosure_token: 'tok-6',
  created_at: new Date('2026-10-10T08:00:00Z'),
  decided_at: null,
  listing_title: 'Flat 3',
  listing_city: 'Cape Town',
  listing_status: 'live',
  listing_rent: '7200',
  listing_period: 'month',
  approval_letter: null,
  approval_channels: null,
  property_id: '1',
  property_name: 'Klipfontein Court',
  applicant_name: 'Demo Nkosi',
  applicant_avatar: 'demo',
  applicant_city: 'Cape Town',
  ...over,
});

const IDENTITY = { application_id: '6', available: true, shared_at: '2026-10-10T08:00:00Z', tenant: { first_name: 'Demo' } };

/** The page's two services, as fakes, recording the calls the controller made. */
function world({ identity = IDENTITY, getError = null, row = applicationRow() } = {}) {
  const calls = { identity: [], show: [] };
  const applicationService = {
    get: async (landlordId, applicationId) => {
      if (getError) throw getError;
      assert.equal(String(landlordId), LANDLORD, 'the page reads only through the ownership check');
      calls.get = String(applicationId);
      return row;
    },
    identityFor: async (landlordId, applicationId, cookie) => {
      calls.identity.push({ landlordId: String(landlordId), applicationId: String(applicationId), cookie });
      return identity;
    },
  };
  const availabilityService = {
    show: async (landlordId, listingId) => {
      calls.show.push(String(listingId));
      return CALENDAR;
    },
  };
  const pages = new PageController({ applicationService, availabilityService });
  const rendered = {};
  const res = { render: (view, locals) => { rendered.view = view; Object.assign(rendered, locals); } };
  const req = (query = {}, params = { id: '6' }) => ({
    user: { id: LANDLORD, role: 'landlord' }, params, query, headers: { cookie: 'cf_session=abc' },
  });
  return { pages, req, res, rendered, calls };
}

// ---- the verdict on the move-in day -----------------------------------------------------------

test('a move-in day the calendar has drawn over says which block and until when', () => {
  const verdict = AvailabilityService.moveInOnCalendar('2026-11-15', BLOCKS, TODAY);
  assert.deepEqual(verdict, {
    status: 'blocked', block_id: '2', reason: 'renovation', until: '2026-11-30', next_free: '2026-12-01',
  });
});

test('the last day of a block is still blocked, and the day after it is free', () => {
  assert.equal(AvailabilityService.moveInOnCalendar('2026-11-30', BLOCKS, TODAY).status, 'blocked');
  assert.equal(AvailabilityService.moveInOnCalendar('2026-12-01', BLOCKS, TODAY).status, 'free');
});

test('a chained block reaches the day the unit is actually free again', () => {
  const blocks = [...BLOCKS, { id: '4', starts_on: '2026-12-01', ends_on: '2026-12-09', reason: 'owner_use', note: '' }];
  const verdict = AvailabilityService.moveInOnCalendar('2026-11-05', blocks, TODAY);
  assert.equal(verdict.status, 'blocked');
  assert.equal(verdict.until, '2026-11-30', 'the block covering the day, not the furthest one');
  assert.equal(verdict.next_free, '2026-12-10');
});

test('a day that has gone with nothing standing in it reads as passed, not as blocked', () => {
  assert.deepEqual(AvailabilityService.moveInOnCalendar('2026-09-30', BLOCKS, TODAY), { status: 'passed' });
});

test('an application with no stated date has nothing to check', () => {
  assert.deepEqual(AvailabilityService.moveInOnCalendar(null, BLOCKS, TODAY), { status: 'unknown' });
  assert.deepEqual(AvailabilityService.moveInOnCalendar('', [], TODAY), { status: 'unknown' });
});

test('moveInOnCalendar is not the save gate: it describes a past day instead of refusing it', () => {
  // checkAdvertisedDate answers available_from_in_the_past for the same input, because there the
  // landlord is setting a promise. Here they are reading somebody else's date.
  assert.equal(AvailabilityService.moveInOnCalendar('2026-01-05', [], TODAY).status, 'passed');
});

// ---- the page -------------------------------------------------------------------------------

test('the page is built from the application row and the unit calendar', async () => {
  const w = world();
  await w.pages.application(w.req(), w.res);
  assert.equal(w.rendered.view, 'application');
  assert.equal(w.rendered.active, 'applications');
  assert.deepEqual(w.calls.show, ['9'], 'the calendar is read for the listing this application is on');
  assert.equal(w.rendered.unit.title, 'Flat 3');
  assert.equal(w.rendered.application.property_name, 'Klipfontein Court');
  assert.equal(w.rendered.next_free, '2026-12-01');
  assert.deepEqual(w.rendered.move_in, { status: 'free' }, '2026-12-05 is outside the November block');
  assert.equal(w.rendered.identity, null, 'no ?identity= means the details stay closed');
  assert.deepEqual(w.calls.identity, []);
});

test('the move-in verdict on the page comes from the chain, so it cannot disagree with L5', async () => {
  const w = world({ row: applicationRow({ move_in_date: new Date(2026, 10, 15) }) });
  await w.pages.application(w.req(), w.res);
  assert.equal(w.rendered.move_in.status, 'blocked');
  assert.equal(w.rendered.move_in.until, '2026-11-30');
  assert.equal(w.rendered.move_in.next_free, '2026-12-01');
});

test('?identity= on this application opens the panel, and the cookie is the only thing carried over', async () => {
  const w = world();
  await w.pages.application(w.req({ identity: '6' }), w.res);
  assert.deepEqual(w.calls.identity, [{ landlordId: LANDLORD, applicationId: '6', cookie: 'cf_session=abc' }]);
  assert.equal(w.rendered.identity.available, true);
});

test('?identity= naming a different application reveals nothing on this page', async () => {
  const w = world();
  await w.pages.application(w.req({ identity: '7' }), w.res);
  assert.deepEqual(w.calls.identity, [], 'the grant for another row is not read, let alone rendered');
  assert.equal(w.rendered.identity, null);
});

test('an expired or unreadable grant still leaves the review page standing', async () => {
  for (const reason of ['expired', 'unavailable', 'not_shared']) {
    const w = world({ identity: { application_id: '6', available: false, reason } });
    await w.pages.application(w.req({ identity: '6' }), w.res);
    assert.equal(w.rendered.identity.reason, reason);
    assert.equal(w.rendered.application.status, 'pending', 'a decision must not turn into a 500 page');
    assert.equal(w.rendered.move_in.status, 'free');
  }
});

test('an application that is not on one of this landlord’s listings is the service’s 404', async () => {
  const w = world({ getError: HttpError.notFound('That application is not on one of your listings') });
  await assert.rejects(() => w.pages.application(w.req(), w.res), (err) => err.status === 404);
  assert.deepEqual(w.calls.show, [], 'nothing is read from the calendar for a row that is not yours');
});

test('a typed-in id that is not a number is refused before any service is asked', async () => {
  const w = world();
  await assert.rejects(() => w.pages.application(w.req({}, { id: '7 or 1=1' }), w.res), (err) => err.status === 400);
  assert.equal(w.calls.get, undefined);
});

// ---- what the row and the API carry ---------------------------------------------------------

test('the application row carries the unit’s period, property id and property name', () => {
  const sql = ApplicationRepository.BASE_SQL;
  assert.match(sql, /l\.period AS listing_period/);
  assert.match(sql, /l\.property_id,/);
  assert.match(sql, /SELECT p\.name FROM listings\.property p WHERE p\.id = l\.property_id/);
});

test('toApi gives a phone the same header line L7 shows', () => {
  const svc = new ApplicationService({});
  const api = svc.toApi(applicationRow());
  assert.deepEqual(api.unit, {
    id: '9',
    title: 'Flat 3',
    city: 'Cape Town',
    status: 'live',
    property_id: '1',
    property_name: 'Klipfontein Court',
  });
});

test('an ungrouped unit has no building to name, and the API says so without inventing one', () => {
  const api = new ApplicationService({}).toApi(applicationRow({ property_id: null, property_name: null }));
  assert.equal(api.unit.property_id, null);
  assert.equal(api.unit.property_name, '');
});

/**
 * A DATE column reaches node as a Date at local midnight. Left as it is, JSON turns it into a
 * UTC instant and the ten characters a phone reads off the front name the day before — the one
 * field the whole applicant card is built around.
 */
test('the move-in day a phone reads is the day the portal wrote, not the UTC instant beside it', () => {
  const svc = new ApplicationService({});
  const asDate = svc.toApi(applicationRow({ move_in_date: new Date(2026, 10, 15) }));
  assert.equal(asDate.move_in_date, '2026-11-15');
  assert.equal(JSON.parse(JSON.stringify(asDate)).move_in_date.slice(0, 10), '2026-11-15');
  assert.equal(svc.toApi(applicationRow({ move_in_date: '2026-11-15' })).move_in_date, '2026-11-15');
  assert.equal(svc.toApi(applicationRow({ move_in_date: null })).move_in_date, null);
});

test('the two L7 routes are registered, page and API alike', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'Portal.js'), 'utf8');
  assert.match(src, /pages\('\/applications\/:id', c\.pages, 'application'\)/);
  assert.match(src, /api\('\/api\/applications\/:id', c\.applications, 'show'\)/);
  // Both read the calendar through the one service that owns the maths — a phone renders this
  // verdict, it does not re-derive it from a block list.
  assert.match(src, /availabilityService: this\.services\.availability/);
});

test('GET /api/applications/:id gives a phone the row, the unit and the calendar verdict', async () => {
  const calls = [];
  const controller = new ApplicationController({
    applicationService: {
      get: async () => applicationRow({ move_in_date: new Date(2026, 10, 15) }),
      toApi: (row) => new ApplicationService({}).toApi(row),
    },
    availabilityService: {
      show: async (landlordId, listingId) => {
        assert.equal(String(landlordId), LANDLORD);
        calls.push(String(listingId));
        return CALENDAR;
      },
    },
  });
  let status = 0;
  let body = null;
  const res = { status: (code) => { status = code; return res; }, json: (payload) => { body = payload; } };
  await controller.show({ user: { id: LANDLORD, role: 'landlord' }, params: { id: '6' }, headers: {} }, res);
  assert.equal(status, 200);
  assert.deepEqual(calls, ['9']);
  assert.equal(body.application.id, '6');
  assert.equal(body.application.unit.property_name, 'Klipfontein Court');
  assert.deepEqual(body.move_in, {
    status: 'blocked', block_id: '2', reason: 'renovation', until: '2026-11-30', next_free: '2026-12-01',
  });
  assert.equal(body.unit.next_free, '2026-12-01');
  assert.deepEqual(body.unit.blocks, BLOCKS, 'every day in the payload is a string, not a Date');
  assert.equal(body.identity_shared, true);
});

test('the API answers for the application, never for a row that is not the caller’s', async () => {
  const controller = new ApplicationController({
    applicationService: {
      get: async () => { throw HttpError.notFound('That application is not on one of your listings'); },
    },
    availabilityService: { show: async () => { throw new Error('must not be reached'); } },
  });
  await assert.rejects(
    () => controller.show({ user: { id: LANDLORD }, params: { id: '6' }, headers: {} }, { status: () => {}, json: () => {} }),
    (err) => err.status === 404,
  );
});
