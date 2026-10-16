'use strict';

/**
 * The landlord portfolio (design package 2-screens/02 §L1/§L2, 1-landlord-experience/02 §4).
 *
 * No portal test has ever touched Postgres and this one does not start now: the numbers under test
 * are what PropertyService does with rows listings.property_rollup already counted, and what it
 * refuses when a row is not the caller's. So the repositories are fakes here, and the SQL itself is
 * checked by the dev fixture on the running portal (db/seeds/landlord.sql).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { PropertyService } = require('../src/services/PropertyService');
const { AvailabilityService } = require('../src/services/AvailabilityService');
const { PropertyController } = require('../src/controllers/PropertyController');
const { HttpError } = require('../src/core/HttpError');

const LANDLORD = '3';
const OTHER = '9';

/** Every derived date in this file is relative to a frozen day, so the suite cannot drift at midnight. */
const TODAY = '2026-10-12';
const realToday = AvailabilityService.today;
AvailabilityService.today = () => TODAY;
test.after(() => { AvailabilityService.today = realToday; });

/** The four units and one building the P0.4 fixture seeds, in the shapes the repositories return. */
const PROPERTY = {
  id: '1', landlord_id: LANDLORD, name: 'Klipfontein Court', address: '14 Klipfontein Road',
  suburb: 'Glenhaven', city: 'Cape Town', postal_code: '7700', lat: null, lng: null,
  kind: 'block_of_flats', notes: 'Gate code 1485#', created_at: new Date('2026-10-01T08:00:00Z'),
  updated_at: new Date('2026-10-01T08:00:00Z'),
  units: 4, live: 3, drafts: 1, deactivated: 0, applicants_waiting: 2,
  earliest_available: new Date(2026, 9, 1),
};

const UNITS = [
  // Flat 1 is occupied right through the day it advertises — the stale case.
  { id: '7', title: 'Flat 1', status: 'live', city: 'Cape Town', address: '14 Klipfontein Road', rent_zar: '6500', period: 'month', available_from: new Date(2026, 9, 1), property_id: '1', cover_path: null, type_name: 'Apartment', applicants_waiting: 1, property_name: 'Klipfontein Court' },
  { id: '8', title: 'Flat 2', status: 'live', city: 'Cape Town', address: '14 Klipfontein Road', rent_zar: '7200', period: 'month', available_from: new Date(2026, 9, 1), property_id: '1', cover_path: 'photos/8.jpg', type_name: 'Apartment', applicants_waiting: 0, property_name: 'Klipfontein Court' },
  { id: '9', title: 'Flat 3', status: 'live', city: 'Cape Town', address: '14 Klipfontein Road', rent_zar: '5800', period: 'month', available_from: new Date(2026, 11, 1), property_id: '1', cover_path: null, type_name: 'Apartment', applicants_waiting: 1, property_name: 'Klipfontein Court' },
  { id: '10', title: 'Room 4', status: 'draft', city: 'Cape Town', address: '14 Klipfontein Road', rent_zar: '4200', period: 'month', available_from: new Date(2026, 9, 12), property_id: '1', cover_path: null, type_name: 'Studio', applicants_waiting: 0, property_name: 'Klipfontein Court' },
];

const BLOCKS = [
  { id: '1', listing_id: '7', starts_on: new Date(2026, 9, 1), ends_on: new Date(2027, 0, 31), reason: 'occupied', note: '' },
  { id: '2', listing_id: '9', starts_on: new Date(2026, 10, 1), ends_on: new Date(2026, 10, 30), reason: 'renovation', note: 'Rewiring' },
  { id: '3', listing_id: '8', starts_on: new Date(2026, 11, 20), ends_on: new Date(2027, 0, 5), reason: 'owner_use', note: '' },
];

function fakeProperties(rows = { properties: [PROPERTY], units: UNITS }) {
  return {
    async list(landlordId) { return String(landlordId) === LANDLORD ? rows.properties : []; },
    async allUnits(landlordId) { return String(landlordId) === LANDLORD ? rows.units : []; },
    async options(landlordId) {
      // The same columns PropertyRepository.options actually selects, because L4's chips read them.
      return String(landlordId) === LANDLORD
        ? rows.properties.map((p) => ({ id: p.id, name: p.name, address: p.address, city: p.city, lat: p.lat, lng: p.lng }))
        : [];
    },
    async find(landlordId, propertyId) {
      const row = rows.properties.find((p) => p.id === String(propertyId));
      return row && String(row.landlord_id) === String(landlordId) ? row : null;
    },
    async units(landlordId, propertyId) {
      return String(landlordId) === LANDLORD
        ? rows.units.filter((u) => String(u.property_id) === String(propertyId)) : [];
    },
    async bare(landlordId, propertyId) {
      const row = rows.properties.find((p) => p.id === String(propertyId));
      return row && String(row.landlord_id) === String(landlordId) ? { id: row.id, name: row.name, city: row.city } : null;
    },
    async setParent(landlordId, listingId, propertyId) {
      if (String(landlordId) !== LANDLORD) return null;
      const unit = rows.units.find((u) => String(u.id) === String(listingId));
      if (!unit) return null;
      unit.property_id = propertyId === null ? null : String(propertyId);
      return { id: unit.id, title: unit.title, status: unit.status, property_id: unit.property_id };
    },
    // ---- L3's writes. `client` is recorded so a test can prove one transaction ran. ------------
    writes: [],
    async create(landlordId, v, client) {
      if (String(landlordId) !== LANDLORD) throw new Error('create ran for a landlord who is not the session’s');
      this.writes.push({ op: 'create', client });
      const id = String(100 + rows.properties.length);
      // Like the real INSERT, the column is the parameter, so a landlord_id in the values has no effect.
      rows.properties.push({
        ...PROPERTY, ...v, landlord_id: landlordId, id, units: 0, live: 0, drafts: 0, deactivated: 0,
        applicants_waiting: 0, earliest_available: null,
      });
      return { id };
    },
    async update(landlordId, propertyId, v, client) {
      this.writes.push({ op: 'update', propertyId: String(propertyId), client });
      const row = rows.properties.find((p) => p.id === String(propertyId));
      if (!row || String(row.landlord_id) !== String(landlordId)) return null;
      Object.assign(row, v);
      return { id: row.id };
    },
    async remove(landlordId, propertyId, client) {
      this.writes.push({ op: 'remove', propertyId: String(propertyId), client });
      const index = rows.properties.findIndex((p) => p.id === String(propertyId) && String(p.landlord_id) === String(landlordId));
      if (index === -1) return null;
      const [gone] = rows.properties.splice(index, 1);
      return { id: gone.id, name: gone.name };
    },
    async liveUnitIds(landlordId, propertyId, client) {
      this.writes.push({ op: 'liveUnitIds', client });
      return rows.units
        .filter((u) => String(u.property_id) === String(propertyId) && u.status === 'live')
        .map((u) => u.id);
    },
    async unitCount(landlordId, propertyId) {
      return rows.units.filter((u) => String(u.property_id) === String(propertyId)).length;
    },
  };
}

function fakeBlocks(rows = BLOCKS) {
  return {
    async forLandlord(landlordId) { return String(landlordId) === LANDLORD ? rows : []; },
    async forListing(landlordId, listingId) { return rows.filter((b) => String(b.listing_id) === String(listingId)); },
  };
}

function portfolio(rows, blocks) {
  return new PropertyService({
    properties: rows || fakeProperties(),
    availability: new AvailabilityService({
      db: {}, blocks: fakeBlocks(blocks), listings: null, properties: null, identity: null,
    }),
    photos: { publicUrl: (key) => `http://portal.test/media/${key}` },
  });
}

test('overview takes its counts from the roll-up row and groups the rest in memory', async () => {
  const out = await portfolio().overview(LANDLORD);
  const property = out.properties[0];

  // Straight off listings.property_rollup, never recounted here.
  assert.equal(property.units, 4);
  assert.equal(property.live, 3);
  assert.equal(property.drafts, 1);
  assert.equal(property.applicants_waiting, 2);

  // Derived from the unit rows this page already lists.
  assert.equal(property.vacant_30, 2, 'Flat 2 and Room 4 free within 30 days; Flat 1 in 2027, Flat 3 on 1 December');
  assert.equal(property.blocked, 1, 'only Flat 1 is occupied on the 12th');
  assert.equal(property.next_free, TODAY, 'the earliest next-free day across the four units');
  assert.equal(property.stale_units, 1);

  assert.deepEqual(out.totals, { properties: 1, units: 4, live: 3, grouped: 4 });
  assert.equal(out.waiting, 2);
  assert.equal(out.stale, 1);
  // Flat 1 and Flat 2 are live and advertise a day behind us; Room 4 is a draft, so it is not a
  // broken promise to anybody.
  assert.equal(out.past_advertised, 2);
  assert.deepEqual(out.unassigned, []);
});

test('the ungrouped units come back with the buildings they can be moved into', async () => {
  const loose = { ...UNITS[0], id: '11', title: 'Garden cottage', property_id: null };
  const rows = fakeProperties({ properties: [PROPERTY], units: [...UNITS, loose] });
  const out = await portfolio(rows).overview(LANDLORD);

  assert.deepEqual(out.unassigned.map((u) => u.title), ['Garden cottage']);
  assert.equal(out.totals.units, 5);
  assert.equal(out.totals.grouped, 4);
  assert.deepEqual(out.options, [{
    id: '1', name: 'Klipfontein Court', address: '14 Klipfontein Road', city: 'Cape Town', lat: null, lng: null,
  }], 'L4 gets each building’s own address, city and pin with the choice, not just its name');
});

test('a unit is described the way L2 shows it: stored date, next free day, and the cover as a URL', async () => {
  const shown = await portfolio().show(LANDLORD, '1');
  const byId = new Map(shown.units.map((u) => [String(u.id), u]));

  assert.equal(shown.property.earliest_available.constructor, Date, 'L2 renders the raw row through fmt.date');
  assert.equal(byId.get('8').available_from, '2026-10-01', 'a DATE read at local midnight stays on its own day');
  assert.equal(byId.get('8').next_free, TODAY, 'its block starts in December, so it is free now');
  assert.equal(byId.get('8').stale_from, null, 'a promise already behind us with nothing in it needs no fix');
  assert.equal(byId.get('8').cover_url, 'http://portal.test/media/photos/8.jpg');
  assert.equal(byId.get('7').stale_from, '2027-02-01', 'occupied through 31 January');
  assert.equal(byId.get('7').next_free, '2027-02-01');
  assert.equal(byId.get('9').next_free, '2026-12-01', 'the renovation ends the day before it is promised');
  assert.equal(byId.get('9').stale_from, null);
});

test('the JSON a page or a phone reads carries strings, not Dates, for every day', async () => {
  const shown = await portfolio().show(LANDLORD, '1');
  const unit = PropertyService.toApiUnit(shown.units[0]);
  const property = PropertyService.toApiProperty(shown.property);

  assert.equal(typeof unit.id, 'string');
  assert.equal(unit.rent_zar, 6500, 'a NUMERIC as a number, not "6500"');
  assert.equal(unit.available_from, '2026-10-01');
  assert.equal(unit.next_free, '2027-02-01');
  assert.equal(unit.blocked_today, true);
  assert.equal(unit.vacant_30, false);
  assert.equal(unit.cover_url, null);
  assert.equal(property.id, '1');
  assert.equal(property.earliest_available, '2026-10-01');
  assert.equal(property.units, 4);
  assert.equal(property.next_free, TODAY);
});

test('a guessed property id is a 404 — not somebody else’s building, and not a 403 either', async () => {
  const service = portfolio();
  for (const landlord of [OTHER, '42']) {
    await assert.rejects(() => service.show(landlord, '1'), (err) => {
      assert.ok(err instanceof HttpError, 'carries an HTTP status');
      assert.equal(err.status, 404);
      assert.equal(err.code, 'not_found');
      return true;
    }, `landlord ${landlord} must not read property 1`);
  }
  // An id that exists nowhere answers the same way, so nothing leaks from the two differing.
  await assert.rejects(() => service.show(LANDLORD, '999999'), (err) => err.status === 404);
});

test('parenting checks the building belongs to the landlord before it touches the unit', async () => {
  const service = portfolio();
  const moved = await service.setParent(LANDLORD, '10', '1');
  assert.equal(moved.property_id, '1');

  await assert.rejects(() => service.setParent(OTHER, '10', '1'), (err) => err.status === 404 && err.code === 'not_found');
  // Un-parenting needs no building, only the unit being yours.
  await assert.rejects(() => service.setParent(OTHER, '10', null), (err) => err.status === 404);
});

test('a foreign landlord’s overview is empty rows, not another portfolio with the names taken off', async () => {
  const out = await portfolio().overview(OTHER);
  assert.deepEqual(out.properties, []);
  assert.deepEqual(out.unassigned, []);
  assert.deepEqual(out.totals, { properties: 0, units: 0, live: 0, grouped: 0 });
  assert.equal(out.waiting, 0);
  assert.equal(out.stale, 0);
});

test('the grouping form’s empty choice means “no property”, and typed text is refused', async () => {
  const calls = [];
  const controller = Object.assign(Object.create(PropertyController.prototype), {
    propertyService: {
      async setParent(landlordId, listingId, propertyId) {
        calls.push({ landlordId, listingId, propertyId });
        return { id: listingId, title: 'Flat 1', status: 'live', property_id: propertyId };
      },
    },
    // The controller answers a JSON call through done(); this stands in for that side only.
    wantsJson: () => true,
    done(req, res, { json }) { res.json(json); return true; },
    fail() { throw new Error('fail() should not run here'); },
  });
  const send = async (propertyId) => {
    const out = {};
    const res = { json: (body) => { out.body = body; return res; }, status: () => res };
    await controller.setParent({ user: { id: LANDLORD }, params: { id: '7' }, body: { property_id: propertyId } }, res);
    return out;
  };

  await send('');
  assert.equal(calls[0].propertyId, null, 'the picker’s first option un-parents');
  await send('none');
  assert.equal(calls[1].propertyId, null);
  const named = await send('1');
  assert.equal(calls[2].propertyId, 1);
  assert.equal(named.body.listing.property_id, '1');

  const req = { user: { id: LANDLORD }, params: { id: '7' }, body: { property_id: 'two' } };
  await assert.rejects(
    () => controller.setParent(req, { json: () => {}, status: () => {} }),
    (err) => err.status === 400 && err.code === 'bad_request',
  );
});

// ---- P3a: L3 writes a building ---------------------------------------------------------------

/** A fresh case each time: these tests change rows, and a changed constant would leak upward. */
function cloneCase() {
  return { properties: [{ ...PROPERTY }], units: UNITS.map((u) => ({ ...u })) };
}

/**
 * The service with the two collaborators a material edit needs: a transaction, and the ListingService
 * that owns the status move. Both record what they were handed, so an assertion can be made about
 * which connection each write ran on rather than about how the code reads.
 */
function writable(kase = null, gallery = []) {
  const store = kase || cloneCase();
  const rows = fakeProperties(store);
  const txClient = { connection: 'the one transaction' };
  const requeued = [];
  // Records the blobs a delete was told to release. A real MediaStore.delete has no return value
  // worth asserting on here — the point of this collaborator is *which paths* the service names.
  const released = [];
  const service = new PropertyService({
    properties: rows,
    availability: new AvailabilityService({
      db: {}, blocks: fakeBlocks(), listings: null, properties: null, identity: null,
    }),
    photos: { remove: async (path) => { released.push(path); return true; } },
    propertyPhotos: { listForProperty: async () => gallery },
    db: { async tx(fn) { return fn(txClient); } },
    listingService: {
      async requeueForPropertyChange(landlordId, listingId, opts) {
        requeued.push({ landlordId: String(landlordId), listingId: String(listingId), ...opts });
        return { listing: { id: listingId, title: `Unit ${listingId}`, status: 'submitted' }, from: 'live', to: 'submitted' };
      },
    },
  });
  return { service, rows, store, txClient, requeued, released };
}

const VALID_PROPERTY = {
  name: 'Kotze House', address: '7 Kotze Street', suburb: 'Observatory', city: 'Cape Town',
  postal_code: '7925', kind: 'house', notes: 'The buzzer is the blue one', lat: null, lng: null,
};

test('L3’s Save files the building under the session’s landlord, never under an id in the body', async () => {
  const w = writable();
  const created = await w.service.create(LANDLORD, { ...VALID_PROPERTY, landlord_id: OTHER }, { actor: { id: '3' } });

  assert.equal(created.landlord_id, LANDLORD, 'the column comes from the session');
  assert.equal(created.name, 'Kotze House');
  assert.equal(created.units, 0, 'a brand new building reads as empty');
  assert.equal(w.rows.writes.filter((x) => x.op === 'create').length, 1);

  // A second landlord cannot read it back.
  await assert.rejects(() => w.service.find(OTHER, created.id), (err) => err.status === 404);
});

test('an address below the portal’s floor is refused, naming that one field', async () => {
  const { Validators } = require('../src/core/Validators');
  const { errors, values } = Validators.property({ ...VALID_PROPERTY, address: '7' });
  assert.match(errors.address, /at least 6 characters/);
  assert.equal(values.address, '7', 'the typed value comes back so the form can re-show it');
  assert.deepEqual(Object.keys(errors), ['address'], 'one field named, not the whole form condemned');

  assert.match(Validators.property({ ...VALID_PROPERTY, postal_code: '79255' }).errors.postal_code, /4 digits/);
  assert.match(Validators.property({ ...VALID_PROPERTY, kind: 'castle' }).errors.kind, /Kind must be one of/);
});

test('changing the city sends this building’s live units back for review, on the same connection as the edit', async () => {
  const w = writable();
  const stored = w.store.properties[0];
  const { property, requeued } = await w.service.update(LANDLORD, '1', { ...stored, city: 'Johannesburg' }, { actor: { id: '3' } });

  assert.deepEqual(requeued.map((u) => u.id).sort(), ['7', '8', '9'],
    'the three live units move; Room 4 is a draft, so no seeker is reading its promise');
  assert.deepEqual(w.requeued.map((c) => c.reason), Array(3).fill('The property’s city changed'),
    'the history line names the field that moved, not a generic edit');
  assert.equal(property.city, 'Johannesburg');

  // Atomicity. If any of these ran on a second connection, a failure halfway would leave the
  // building edited and its units still live.
  const writes = [...w.rows.writes, ...w.requeued];
  assert.equal(writes.length, 5, 'update + liveUnitIds + three requeues');
  for (const write of writes) {
    assert.equal(write.client, w.txClient, `${write.op || 'requeue'} did not ride the transaction`);
  }
});

test('a material edit names both fields when both moved', async () => {
  const w = writable();
  const stored = w.store.properties[0];
  await w.service.update(LANDLORD, '1', { ...stored, address: '88 Nelson Mandela Boulevard', city: 'Durban' }, { actor: { id: '3' } });
  assert.equal(w.requeued[0].reason, 'The property’s street address and city changed');
});

test('retyping the same address, or editing only the notes, moves no listing', async () => {
  const same = writable();
  const stored = same.store.properties[0];
  const untouched = await same.service.update(LANDLORD, '1',
    { ...stored, address: '  14  klipfontein ROAD  ', notes: 'Gate code 1485# · plumber on 021' }, { actor: { id: '3' } });
  assert.deepEqual(untouched.requeued, [], 'case and spacing are not an identity change');
  assert.equal(same.rows.writes.filter((x) => x.op === 'liveUnitIds').length, 0,
    'nothing material moved, so no unit list was even read');
  assert.equal(untouched.property.notes, 'Gate code 1485# · plumber on 021', 'the note still saves');

  // A foreign landlord's write changes zero rows rather than editing somebody else's building.
  const other = writable();
  await assert.rejects(
    () => other.service.update(OTHER, '1', VALID_PROPERTY, { actor: { id: '9' } }),
    (err) => err.status === 404 && err.code === 'not_found',
  );
});

test('a building that still holds units refuses to be deleted, and says what to do about it', async () => {
  const w = writable();
  await assert.rejects(() => w.service.remove(LANDLORD, '1'), (err) => {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 409);
    assert.equal(err.code, 'property_not_empty');
    assert.equal(err.details.units, 4);
    assert.match(err.message, /still has 4 units in it/);
    assert.match(err.message, /Move them to another property or delete them first/);
    return true;
  });
  assert.equal(w.rows.writes.filter((x) => x.op === 'remove').length, 0, 'the refusal wrote nothing');
  assert.equal(w.store.properties.length, 1);
});

test('an empty building deletes, and a wrong id is a 404 rather than a 409', async () => {
  const w = writable({ properties: [{ ...PROPERTY }], units: [] });
  assert.deepEqual(await w.service.remove(LANDLORD, '1'), { id: '1', name: 'Klipfontein Court', photos_removed: 0 });
  assert.deepEqual(w.store.properties, []);

  const empty = writable();
  await assert.rejects(() => empty.service.remove(OTHER, '1'), (err) => err.status === 404);
  await assert.rejects(() => empty.service.remove(LANDLORD, '999999'), (err) => err.status === 404);
});

/**
 * listings.property_photo is ON DELETE CASCADE, which is a database's whole vocabulary: it can drop
 * the rows but not the bytes they name. Without this the landlord's blob store would keep every
 * photo of a building they deleted, charged to them and unreachable from any screen.
 */
test('deleting a building releases the blobs its shared photos pointed at', async () => {
  const gallery = [{ id: '1', path: 'properties/1/a.jpg' }, { id: '2', path: 'properties/1/b.jpg' }];
  const w = writable({ properties: [{ ...PROPERTY }], units: [] }, gallery);
  const gone = await w.service.remove(LANDLORD, '1');

  assert.equal(gone.photos_removed, 2);
  assert.deepEqual(w.released, ['properties/1/a.jpg', 'properties/1/b.jpg']);

  // The rows go first: a delete that fails must not throw away pictures the building still shows.
  const dropFirst = writable({ properties: [{ ...PROPERTY }], units: [] }, [{ id: '1', path: 'properties/1/a.jpg' }]);
  const order = [];
  dropFirst.service.propertyPhotos.listForProperty = async () => [{ id: '1', path: 'properties/1/a.jpg' }];
  const realRemove = dropFirst.service.properties.remove.bind(dropFirst.service.properties);
  dropFirst.service.properties.remove = async (...args) => { order.push('row'); return realRemove(...args); };
  dropFirst.service.photos.remove = async (path) => { order.push(`bytes:${path}`); return true; };
  await dropFirst.service.remove(LANDLORD, '1');
  assert.deepEqual(order, ['row', 'bytes:properties/1/a.jpg']);

  // A refused delete (units still inside) touches nothing.
  const refused = writable(null, gallery);
  await assert.rejects(() => refused.service.remove(LANDLORD, '1'), (err) => err.status === 409);
  assert.deepEqual(refused.released, [], 'a building still standing keeps its photos');
});

/**
 * One controller over one fake service, watching what a browser and a phone each receive from the
 * same handler. `isApi` is how Http marks a /api/* call.
 */
function controllerFor(overrides) {
  const out = { json: null, redirect: null, flash: [], status: null, rendered: null };
  const req = {
    user: { id: LANDLORD, role: 'landlord' }, params: {}, body: {}, method: 'POST',
    headers: { accept: 'text/html' },
    get(name) { return this.headers[String(name).toLowerCase()] || ''; },
    flash: (message, type) => out.flash.push({ message, type }),
  };
  const res = {
    json: (body) => { out.json = body; return res; },
    redirect: (where) => { out.redirect = where; return res; },
    status: (code) => { out.status = code; return res; },
    render: (view, locals) => { out.rendered = { view, locals }; return res; },
  };
  const controller = new PropertyController({
    // L3's card offers a map, so its controller reads the public token the way Config supplies it.
    config: { mapbox: { forBrowser: false, accessToken: '', style: 'mapbox://styles/mapbox/outdoors-v12' } },
    propertyService: {
      async find() { return null; },
      async overview() { return { options: [{ id: '1', name: 'Klipfontein Court', city: 'Cape Town' }] }; },
      ...overrides,
    },
  });
  return { controller, req, res, out };
}

test('a JSON call that fails validation gets the field named, the same 422 a page shows as red text', async () => {
  const { controller, req, res } = controllerFor({ async create() { throw new Error('must not run'); } });
  req.isApi = true;
  req.body = { ...VALID_PROPERTY, address: '7' };

  await assert.rejects(
    () => controller.create(req, res),
    (err) => err.status === 422 && err.code === 'validation_failed'
      && err.details.address && !err.details.name,
  );
});

test('an HTML save that fails re-renders the card with the values the landlord typed', async () => {
  const { controller, req, res, out } = controllerFor({});
  req.body = { ...VALID_PROPERTY, name: '' };

  await controller.create(req, res);
  assert.equal(out.status, 422);
  assert.equal(out.rendered.view, 'property-form');
  assert.ok(out.rendered.locals.errors.name, 'the name field carries its own message');
  assert.equal(out.rendered.locals.values.address, '7 Kotze Street', 'the typed address survives the refusal');
  assert.equal(out.rendered.locals.formAction, '/properties', 'the retry posts to the same place');
  assert.deepEqual(out.rendered.locals.cities, ['Cape Town'], 'the city list is the landlord’s own cities');
});

test('one sentence per write, read the same way by the flash strip and the phone', async () => {
  const created = controllerFor({
    async create(landlordId, values) {
      return { ...PROPERTY, id: '2', ...values, units: 0, live: 0 };
    },
  });
  created.req.isApi = true;
  created.req.body = VALID_PROPERTY;
  await created.controller.create(created.req, created.res);
  assert.equal(created.out.json.message, '“Kotze House” is saved. Add a unit to it whenever you are ready.');
  assert.equal(created.out.json.property.id, '2');

  const moved = controllerFor({
    async find(landlordId, id) { return { ...PROPERTY, id: String(id) }; },
    async update() {
      return {
        property: { ...PROPERTY, city: 'Durban' },
        requeued: [{ id: '7', title: 'Flat 1' }, { id: '8', title: 'Flat 2' }],
      };
    },
  });
  moved.req.isApi = true;
  moved.req.params = { id: '1' };
  moved.req.body = { ...VALID_PROPERTY, city: 'Durban' };
  await moved.controller.update(moved.req, moved.res);
  assert.match(moved.out.json.message, /2 live units are back with AccoFinder for review: “Flat 1”, “Flat 2”/);
  assert.equal(moved.out.json.property.city, 'Durban');
  assert.equal(moved.out.json.requeued.length, 2);
});

test('a browser save lands on the building it just wrote, not back on an empty form', async () => {
  const { controller, req, res, out } = controllerFor({
    async create(landlordId, values) { return { ...PROPERTY, id: '2', ...values, units: 0, live: 0 }; },
  });
  req.body = VALID_PROPERTY;
  await controller.create(req, res);
  assert.equal(out.redirect, '/properties/2');
  assert.equal(out.flash[0].type, 'success');
  assert.match(out.flash[0].message, /Kotze House/);
});

test('the edit form is the same card with the stored row in it', async () => {
  const { controller, req, res, out } = controllerFor({
    async find(landlordId, id) { return { ...PROPERTY, id: String(id) }; },
  });
  req.params = { id: '1' };
  await controller.editForm(req, res);
  assert.equal(out.rendered.view, 'property-form');
  assert.equal(out.rendered.locals.values.city, 'Cape Town');
  assert.equal(out.rendered.locals.formAction, '/properties/1/save');
  assert.equal(out.rendered.locals.property.id, '1', 'the card knows it is editing, for the live-units warning');
});

test('a delete that the service refuses is a flash on L2, not a stack trace', async () => {
  const { controller, req, res, out } = controllerFor({
    async remove() {
      throw new HttpError(409, 'property_not_empty', '“Klipfontein Court” still has 4 units in it.', { units: 4 });
    },
  });
  req.params = { id: '1' };
  await controller.remove(req, res);
  assert.equal(out.redirect, '/properties/1');
  assert.equal(out.flash[0].type, 'error');
  assert.match(out.flash[0].message, /still has 4 units in it/);
});

// ---- P3b: L4 names the building the unit belongs to --------------------------------------------

const { ListingService } = require('../src/services/ListingService');
const { ListingController } = require('../src/controllers/ListingController');
const { ListingRepository } = require('../src/repositories/ListingRepository');

/** Full-mode-valid on purpose: these tests reach the write, so nothing may fail for an unrelated field. */
const VALID_LISTING = {
  type_id: '3', title: 'Room 4, Klipfontein Court', description: 'A quiet room with a shared bathroom and a desk.',
  address: '14 Klipfontein Road', city: 'Cape Town', rooms: 1, bathrooms: 1, capacity: 2, area_sqm: '',
  rent_zar: '4200', deposit_zar: '4200', period: 'month', min_lease_months: 6,
  available_from: '2026-10-12', available_to: '', lat: '', lng: '',
};

const LISTING_ROW = {
  id: '10', landlord_id: LANDLORD, status: 'draft', photo_count: 0, application_count: 0,
  pending_application_count: 0, approval_letter: '', approval_channels: ['inapp'],
  property_id: '1', lat: null, lng: null, area_sqm: null, available_to: null,
};

/**
 * The listing side of L4 with the same kind of fakes the portfolio tests use: one recorded write per
 * save, so the assertions are about what reached the repository rather than about how the code reads.
 * The optional second argument exists for P3d: the material gate needs a config value and the
 * calendar's answer, and both are collaborators the real service takes.
 */
function listingWriter(kase = null, { config = {}, availability = null } = {}) {
  const store = kase || cloneCase();
  const properties = fakeProperties(store);
  const writes = [];
  const transitions = [];
  const events = [];
  const listings = {
    found: null,
    async find(landlordId, listingId) {
      return this.found && String(landlordId) === String(this.found.landlord_id)
        && String(listingId) === String(this.found.id) ? this.found : null;
    },
    async insert(landlordId, values) {
      writes.push({ op: 'insert', values });
      this.found = { ...LISTING_ROW, ...VALID_LISTING, ...values, landlord_id: landlordId };
      return this.found;
    },
    async update(landlordId, listingId, values) {
      writes.push({ op: 'update', listingId: String(listingId), values });
      this.found = { ...LISTING_ROW, ...VALID_LISTING, ...this.found, ...values };
      return this.found;
    },
    // Mirrors ListingRepository.recordRent, which the real save calls inside the same transaction for
    // every rent the save actually moved. Recorded as a write, so a test can assert the price history
    // row exists with the reason the platform claims, rather than trusting that something was called.
    async recordRent(listingId, { fromRent, rent, reason, note, by }) {
      writes.push({ op: 'rent_history', listingId: String(listingId), fromRent, rent, reason, note, by });
      return { listing_id: String(listingId), rent_zar: rent, reason };
    },
    // Mirrors ListingRepository.transition:147 — read the row, refuse when its status is not one of
    // the `from` states, then move it. That refusal is the reason a save issues one transition, not
    // one per cause: the second call would find the row already `submitted` and throw.
    async transition(landlordId, listingId, { from, to, reason = null, byUserId = null } = {}) {
      const row = this.found;
      if (!row || String(listingId) !== String(row.id) || String(landlordId) !== String(row.landlord_id)) {
        throw HttpError.notFound('You have no listing with that id');
      }
      if (from && !from.includes(row.status)) {
        throw HttpError.conflict(`A listing that is ${row.status} cannot be moved to ${to}`);
      }
      const previous = row.status;
      row.status = to;
      transitions.push({ listingId: String(listingId), from: previous, to, reason, byUserId });
      return { listing: row, from: previous, history: { listing_id: row.id, from_status: previous, to_status: to, reason } };
    },
  };
  const service = new ListingService({
    db: { async tx(fn) { return fn('the transaction'); } },
    listings,
    photos: { countForListing: async () => 0 },
    taxonomy: {
      async assertType() {},
      async resolveAmenities() { return { ids: [], unknown: [] }; },
    },
    events: {
      async record(name, actor, payload) { events.push({ name, actor, payload }); return { id: String(events.length) }; },
    },
    identity: {},
    config,
    availability,
    properties,
  });
  return { service, listings, writes, store, properties, transitions, events };
}

test('the listing JSON a landlord reads names the building the unit lives in', () => {
  // The write path accepts property_id, so the read has to show it: a client that moves a unit
  // between buildings first has to know which one it is in.
  const api = new ListingService({}).toApi({ ...LISTING_ROW, ...VALID_LISTING });
  assert.equal(api.property_id, '1');

  const loose = new ListingService({}).toApi({ ...LISTING_ROW, ...VALID_LISTING, property_id: null });
  assert.equal(loose.property_id, null, 'un-parented reads as null, never as the string "null"');
});

test('L4’s select parents the unit it names, in the same save as the rest of the row', async () => {
  const w = listingWriter();
  const { listing } = await w.service.save(LANDLORD, { ...VALID_LISTING, property_id: '1' }, { mode: 'full' });

  assert.equal(w.writes.length, 2, 'the row and the first line of its price history, in one save');
  assert.equal(w.writes[0].values.property_id, 1, 'a BIGINT as a number, ready for the column');
  assert.equal(w.writes[1].op, 'rent_history', 'and §3\u2019s "genuinely charged before" starts being provable now');
  assert.equal(w.writes[1].reason, 'listed', 'a first price is listed, not edited');
  assert.equal(w.writes[1].fromRent, null, 'there is nothing it moved from');
  assert.equal(listing.property_id, 1);
});

test('a building that is not the landlord’s is refused on that field, and nothing is written', async () => {
  const w = listingWriter();
  const out = await w.service.save(LANDLORD, { ...VALID_LISTING, property_id: '2' }, { mode: 'full' });

  assert.equal(out.listing, null);
  assert.deepEqual(Object.keys(out.errors), ['property_id'], 'one field named, the rest of the form kept');
  assert.match(out.errors.property_id, /your own properties/);
  assert.equal(w.writes.length, 0, 'the refusal reached no repository');
});

test('Unassigned posts an empty value and the column goes null', async () => {
  const w = listingWriter();
  const { listing } = await w.service.save(LANDLORD, { ...VALID_LISTING, property_id: '' }, { mode: 'full' });
  assert.equal(w.writes[0].values.property_id, null);
  assert.equal(listing.property_id, null);

  // The same words the grouping picker uses, so both entry points agree about what blank means.
  const { Validators } = require('../src/core/Validators');
  assert.equal(Validators.propertyRef('none'), null);
  assert.equal(Validators.propertyRef('0'), null);
  assert.equal(Validators.propertyRef('7'), 7);
  assert.equal(Validators.propertyRef('two'), undefined, 'typed text is a refusal, never a silent un-group');
});

test('a body that says nothing about the property leaves the column alone', async () => {
  const w = listingWriter();
  w.listings.found = { ...LISTING_ROW, ...VALID_LISTING, id: '10', landlord_id: LANDLORD };
  const payload = { ...ListingController.formToPayload(w.listings.found), rent_zar: '4600' };
  delete payload.property_id;

  const out = await w.service.save(LANDLORD, payload, { mode: 'full', listingId: '10' });
  assert.ok(!('property_id' in out.errors || 'property_id' in w.writes[0].values),
    'the validated values carry no property key, so the column is not in the UPDATE at all');
  assert.equal(w.writes[0].op, 'update');
  assert.ok(ListingRepository.COLUMNS.includes('property_id'), 'and the column is writable when it is named');

  // The round trip the other way: a stored row read into the form keeps its building.
  assert.equal(ListingController.formToPayload({ ...LISTING_ROW, ...VALID_LISTING }).property_id, '1');
  assert.equal(ListingController.formToPayload({ ...LISTING_ROW, ...VALID_LISTING, property_id: null }).property_id, '',
    'a unit with no building shows as the picker’s first option, not as a blank choice');
});

test('the form context hands L4 the buildings with the identity a unit inherits', async () => {
  const w = listingWriter();
  const propertyService = portfolio(w.properties);
  const availabilityService = {
    async show() { return { today: TODAY, next_free: '2027-02-01' }; },
  };

  const fresh = await ListingController.formExtras({ propertyService }, LANDLORD);
  assert.equal(fresh.next_free, null, 'a unit that does not exist yet has no calendar to read');
  assert.equal(fresh.today, TODAY, 'and its date field is bounded by today');
  assert.deepEqual(fresh.properties[0], {
    id: '1', name: 'Klipfontein Court', address: '14 Klipfontein Road', city: 'Cape Town', lat: null, lng: null,
  });

  const saved = await ListingController.formExtras(
    { propertyService, availabilityService }, LANDLORD, '7',
  );
  assert.equal(saved.next_free, '2027-02-01', 'the line under Available from is the calendar’s own answer');
});

/** One L4 render, so the re-render after a refusal can be read rather than argued about. */
function formFor({ save, listing = null, submit }) {
  const out = { status: null, rendered: null, redirect: null, json: null, flash: [] };
  const req = {
    user: { id: LANDLORD, role: 'landlord' }, params: { id: '10' }, body: {}, headers: { accept: 'text/html' },
    get(name) { return this.headers[String(name).toLowerCase()] || ''; },
    flash: (message, type) => out.flash.push({ message, type }),
  };
  const res = {
    json: (body) => { out.json = body; return res; },
    redirect: (where) => { out.redirect = where; return res; },
    status: (code) => { out.status = code; return res; },
    render: (view, locals) => { out.rendered = { view, locals }; return res; },
  };
  const controller = new ListingController({
    config: { uploads: { maxPerListing: 20 } },
    listingService: {
      async get() { return listing; },
      toApi(row) { return { id: row.id, title: row.title, status: row.status }; },
      save,
      submit,
    },
    taxonomyService: { async tree() { return { categories: [], amenities: [] }; } },
    propertyService: { async selectOptions() { return [{ id: '1', name: 'Klipfontein Court', address: '14 Klipfontein Road', city: 'Cape Town', lat: null, lng: null }]; } },
    availabilityService: { async show() { return { today: TODAY, next_free: TODAY }; } },
  });
  return { controller, req, res, out };
}

test('a refused save re-renders L4 with the building still chosen and the calendar still read', async () => {
  const stored = { ...LISTING_ROW, ...VALID_LISTING, id: '10', landlord_id: LANDLORD };
  const { controller, req, res, out } = formFor({
    listing: stored,
    async save() { return { listing: null, errors: { property_id: 'Choose one of your own properties, or Unassigned' }, warnings: {}, review: null, mode: 'full' }; },
  });
  req.body = { ...VALID_LISTING, property_id: '2' };

  await controller.update(req, res);
  assert.equal(out.status, 422);
  assert.equal(out.rendered.view, 'listing-form');
  assert.equal(out.rendered.locals.errors.property_id, 'Choose one of your own properties, or Unassigned');
  assert.equal(out.rendered.locals.values.property_id, '2', 'the typed choice stays on screen for the fix');
  assert.equal(out.rendered.locals.properties.length, 1, 'the select is still filled with the landlord’s own buildings');
  assert.equal(out.rendered.locals.next_free, TODAY, 'the availability line is not lost on the retry');
});

test('L3’s second button opens the unit editor with the building already picked', async () => {
  const { controller, req, res, out } = controllerFor({
    async create(landlordId, values) { return { ...PROPERTY, id: '2', ...values, units: 0, live: 0 }; },
  });
  req.body = { ...VALID_PROPERTY, action: 'unit' };
  await controller.create(req, res);

  assert.equal(out.redirect, '/listings/new?property_id=2');
  assert.match(out.flash[0].message, /the building is already picked for you/);

  // The plain Save still lands on the building it wrote.
  const plain = controllerFor({
    async create(landlordId, values) { return { ...PROPERTY, id: '3', ...values, units: 0, live: 0 }; },
  });
  plain.req.body = VALID_PROPERTY;
  await plain.controller.create(plain.req, plain.res);
  assert.equal(plain.out.redirect, '/properties/3');
});

// ---- P3d: a material edit on a live unit goes back for review (03-rules §edits) -----------------

/**
 * The rule under test is the listing's half of 1-landlord-experience/03-rules-and-permissions.md
 * §edits: rent up more than the deployment's tolerance, rooms, bathrooms, the sleeps count, the
 * type, the street address or the city changed on a `live` row means a shortlisted seeker is no
 * longer looking at what they shortlisted, so the unit returns to `submitted`. Everything else —
 * the description, a price cut, a later date, a photo — stays live.
 */

/** A live flat at R 6 500, in the shape ListingRepository returns (NUMERIC arrives as a string). */
const liveUnit = (over = {}) => ({
  ...LISTING_ROW, ...VALID_LISTING, id: '10', landlord_id: LANDLORD, status: 'live',
  rent_zar: '6500', ...over,
});

/** The same unit edited: every stored field replays, so only what `over` names can differ. */
const editOf = (over) => ({ ...VALID_LISTING, rent_zar: '6500', ...over });

const EDIT = { mode: 'full', listingId: '10', actor: { id: LANDLORD, role: 'landlord' } };

function liveEditor({ config = {}, availability = null, stored = {} } = {}) {
  const w = listingWriter(null, { config, availability });
  w.listings.found = liveUnit(stored);
  return w;
}

test('the rent rule is a rise past the tolerance, and nothing else about a price', () => {
  const stored = { rent_zar: '6500', rooms: 2 };
  // 6500 × 1.20 = 7800: the threshold itself is the allowance, not a breach.
  assert.deepEqual(ListingService.materialChanges(stored, { rent_zar: 7800 }), []);
  assert.deepEqual(ListingService.materialChanges(stored, { rent_zar: 7799.99 }), []);
  assert.deepEqual(ListingService.materialChanges(stored, { rent_zar: 4200 }), [], 'cheaper is never a promise broken');
  assert.deepEqual(ListingService.materialChanges(stored, {}), [], 'a save that writes no rent cannot be a rent change');
  assert.deepEqual(ListingService.materialChanges(stored, { rooms: 2 }), [], 'the same number in a different type is the same value');

  const rise = ListingService.materialChanges(stored, { rent_zar: 7865 });
  assert.equal(rise.length, 1);
  assert.deepEqual(rise[0], { field: 'rent_zar', label: 'the rent', from: 6500, to: 7865 },
    'the numbers the history line prints, read straight off the change');
});

test('a live unit whose rent rises 21 % is saved and then sent back for review', async () => {
  const w = liveEditor();
  const out = await w.service.save(LANDLORD, editOf({ rent_zar: '7865' }), EDIT);

  assert.equal(w.writes.length, 2, 'the edit itself is written, not refused — and its history moves with it');
  assert.equal(w.writes[0].op, 'update');
  assert.equal(w.writes[1].op, 'rent_history');
  assert.equal(w.writes[1].fromRent, 6500, 'the figure a seeker was shortlisted on is kept');
  assert.equal(w.writes[1].rent, 7865);
  assert.equal(w.writes[1].reason, 'landlord', 'who moved the price is on the row, not only in the review reason');
  assert.equal(w.listings.found.rent_zar, 7865);
  assert.equal(w.listings.found.status, 'submitted', 'and the row moved');

  assert.equal(out.requeued.from, 'live');
  assert.equal(out.requeued.to, 'submitted');
  assert.deepEqual(out.requeued.fields, ['the rent']);
  assert.equal(out.requeued.reason, 'Material change: rent_zar R6500 → R7865',
    'staff read the field and both numbers in the history line');
  assert.equal(
    out.requeued.message,
    'Saved — but the rent changed on a live listing, so it goes back to AccoFinder for review. Seekers stop seeing it until staff approve it.',
  );

  assert.equal(w.transitions.length, 1);
  assert.equal(w.transitions[0].to, 'submitted');
  assert.equal(w.transitions[0].byUserId, LANDLORD, 'the move is credited to the landlord who saved it');
});

test('a rise of 19 %, of exactly 20 %, or a price cut leaves the unit live', async () => {
  for (const rent of ['7735', '7800', '6000']) {
    const w = liveEditor();
    const out = await w.service.save(LANDLORD, editOf({ rent_zar: rent }), EDIT);
    assert.equal(out.requeued, null, `R6500 → R${rent} is inside the tolerance`);
    assert.equal(w.transitions.length, 0);
    assert.equal(w.listings.found.status, 'live');
    assert.equal(w.listings.found.rent_zar, Number(rent), 'the price still saves');
  }
});

test('the five other fields each pull a live unit back, and a retype of the same place does not', async () => {
  const cases = [
    [{ rooms: 3 }, ['rooms']],
    [{ bathrooms: 2 }, ['bathrooms']],
    [{ capacity: 4 }, ['the sleeps count']],
    [{ type_id: '5' }, ['the property type']],
    [{ address: '88 Nelson Mandela Boulevard' }, ['the street address']],
    [{ city: 'Durban' }, ['the city']],
  ];
  for (const [over, fields] of cases) {
    const w = liveEditor();
    const out = await w.service.save(LANDLORD, editOf(over), EDIT);
    assert.deepEqual(out.requeued.fields, fields, `${Object.keys(over)[0]} is material`);
    assert.equal(w.transitions.length, 1, 'exactly one transition per save');
    assert.match(w.transitions[0].reason, /^Material change: /);
  }

  // The reading PropertyService.identityChanged uses: what a landlord retyped is not what changed.
  for (const over of [{ address: '  14  klipfontein ROAD  ' }, { city: '  cape town ' }, { rooms: '1' }]) {
    const quiet = liveEditor();
    const same = await quiet.service.save(LANDLORD, editOf(over), EDIT);
    assert.equal(same.requeued, null, `${JSON.stringify(over)} describes the same unit`);
    assert.equal(quiet.transitions.length, 0, 'not even a failed transition attempt');
  }
});

test('the edits a landlord makes every day keep the unit live', async () => {
  const w = liveEditor();
  const out = await w.service.save(LANDLORD, editOf({
    description: 'A quiet room with a shared bathroom, a desk, and a view over the courtyard.',
    title: 'Room 4, Klipfontein Court — now with a study desk',
    approval_letter: 'Thanks — your application came through, please pay the deposit this week.',
    available_from: '2026-11-01',
  }), EDIT);
  assert.equal(out.requeued, null, 'a title, a longer description, the letter wording and a LATER date');
  assert.equal(w.transitions.length, 0);
  assert.equal(w.listings.found.title, 'Room 4, Klipfontein Court — now with a study desk');
});

test('a save silent about the rent writes no rent, so it cannot be a rent change', async () => {
  const w = liveEditor();
  const payload = editOf();
  delete payload.rent_zar;
  const out = await w.service.save(LANDLORD, payload, { mode: 'draft', listingId: '10', actor: { id: LANDLORD } });
  assert.equal(out.requeued, null);
  assert.ok(!('rent_zar' in w.writes[0].values), 'the column is not in the UPDATE at all');

  // The same row through the controller's merge, which is why a strict PUT is never silent: L4
  // replays the stored rent, and a strict save that left it out is a refusal, not a requeue.
  const merged = liveEditor();
  const fromForm = ListingController.formToPayload(merged.listings.found);
  const kept = await merged.service.save(LANDLORD, fromForm, EDIT);
  assert.equal(kept.requeued, null, 'the merged rent equals the stored rent');
  const missing = liveEditor();
  const stripped = { ...fromForm };
  delete stripped.rent_zar;
  const refused = await missing.service.save(LANDLORD, stripped, EDIT);
  assert.equal(refused.listing, null);
  assert.match(refused.errors.rent_zar, /required/, 'strict mode asks for the rent instead of blanking it');

  // What the same rule catches on the address column: a save that posts an empty address really
  // does wipe it (Validators always writes the column), so the row is no longer the place it was.
  const blanked = liveEditor();
  const wipe = await blanked.service.save(LANDLORD, { ...fromForm, address: '' }, { mode: 'draft', listingId: '10' });
  assert.deepEqual(wipe.requeued.fields, ['the street address']);
  assert.equal(wipe.requeued.reason, 'Material change: address 14 Klipfontein Road → ');
});

test('a unit that is not live cannot be requeued, because nobody is reading its promise', async () => {
  for (const status of ['draft', 'submitted', 'rejected', 'deactivated']) {
    const w = liveEditor({ stored: { status } });
    const out = await w.service.save(LANDLORD, editOf({ rent_zar: '9900', rooms: 3 }), EDIT);
    assert.equal(out.requeued, null, `a ${status} unit saves without a transition`);
    assert.equal(w.transitions.length, 0);
    assert.equal(w.listings.found.status, status, 'and stays where it was');
  }
});

test('CF_PRICE_REVIEW_PCT moves the tolerance, and the same save answers differently', async () => {
  const strict = liveEditor({ config: { review: { priceRisePct: 10 } } });
  const moved = await strict.service.save(LANDLORD, editOf({ rent_zar: '7215' }), EDIT);
  assert.match(moved.requeued.reason, /rent_zar R6500 → R7215/, 'a deployment that allows 10 % sees +11 % as a rise');

  const standard = liveEditor();
  const stays = await standard.service.save(LANDLORD, editOf({ rent_zar: '7215' }), EDIT);
  assert.equal(stays.requeued, null);
  assert.equal(standard.transitions.length, 0);

  // A tolerance nobody configured still behaves like the documented default, and a nonsense value
  // cannot switch the rule off.
  assert.equal(ListingService.materialChanges({ rent_zar: 100 }, { rent_zar: 130 }, 0).length, 1, '0 % means any rise');
  assert.equal(ListingService.priceRiseTolerance('ten'), 20, 'an unparsable CF_PRICE_REVIEW_PCT reads as the default, not as NaN');
  assert.equal(ListingService.materialChanges({ rent_zar: 100 }, { rent_zar: 130 }, 'ten').length, 1, 'and a 130 is still a 30 % rise');
});

test('two causes in one save move the row once and name both', async () => {
  const seen = [];
  const availability = {
    async checkAdvertisedDate(landlordId, listingId, date, { status }) {
      seen.push({ listingId: String(listingId), date, status });
      return { ok: true, needs_review: true, message: null };
    },
  };
  const w = liveEditor({ availability });
  const out = await w.service.save(LANDLORD, editOf({ rent_zar: '7865', available_from: '2026-10-01', confirm_earlier_date: 'post' }), EDIT);

  assert.deepEqual(seen, [{ listingId: '10', date: '2026-10-01', status: 'live' }]);
  assert.equal(w.transitions.length, 1, 'one transition per save: requeue reads from: [live] and a second call would conflict');
  assert.equal(out.requeued.reason, 'Advertised date moved earlier · Material change: rent_zar R6500 → R7865');
  assert.deepEqual(out.requeued.fields, ['the rent', 'the earlier advertised date']);
  assert.match(out.requeued.message, /the rent and the earlier advertised date changed on a live listing/);

  // The date on its own keeps the sentence it has always had.
  const dateOnly = liveEditor({ availability });
  const onlyDate = await dateOnly.service.save(LANDLORD, editOf({ available_from: '2026-10-01', confirm_earlier_date: 'post' }), EDIT);
  assert.equal(onlyDate.requeued.reason, 'Advertised date moved earlier');
  assert.deepEqual(onlyDate.requeued.fields, ['the earlier advertised date']);
  assert.equal(onlyDate.requeued.message, 'Saved — the earlier date you promised is back with AccoFinder for review. Seekers stop seeing it until staff approve it.');

  // And a date the calendar refuses writes nothing at all, material or otherwise.
  const blocked = liveEditor({ availability: { async checkAdvertisedDate() { return { ok: false, message: 'That day is covered by a booking.' }; } } });
  const refused = await blocked.service.save(LANDLORD, editOf({ rent_zar: '7865', available_from: '2026-10-05' }), EDIT);
  assert.equal(refused.listing, null);
  assert.equal(refused.errors.available_from, 'That day is covered by a booking.');
  assert.equal(blocked.writes.length, 0);
});

test('the platform event carries the reason staff read, not a generic edit', async () => {
  const w = liveEditor();
  await w.service.save(LANDLORD, editOf({ rooms: 3, capacity: 4 }), EDIT);

  assert.equal(w.events.length, 1);
  const { name, actor, payload } = w.events[0];
  assert.equal(name, 'listing.status.changed');
  assert.equal(actor, LANDLORD);
  assert.equal(payload.action, 'requeue');
  assert.equal(payload.from, 'live');
  assert.equal(payload.to, 'submitted');
  assert.equal(payload.status, 'submitted');
  assert.equal(payload.listing_id, '10');
  assert.equal(payload.changed_by, LANDLORD);
  assert.equal(payload.actor_role, 'landlord');
  assert.match(payload.reason, /^Material change: rooms 1 → 3, capacity 2 → 4$/, 'both fields, in the order they were checked');
});

/** One unit editor save, answered both to a browser and to a phone. */
function savedVia(save, { action = 'save', api = false } = {}) {
  const f = formFor({ listing: liveUnit(), save });
  f.req.body = { ...editOf({ rent_zar: '7865' }), action };
  f.req.isApi = api;
  return { ...f, call: f.controller.update(f.req, f.res) };
}

test('Save & Post on a unit the gate just requeued does not press publish a second time', async () => {
  const requeued = {
    from: 'live', to: 'submitted', reason: 'Material change: rent_zar R6500 → R7865',
    fields: ['the rent'], message: 'Saved — but the rent changed on a live listing, so it goes back to AccoFinder for review. Seekers stop seeing it until staff approve it.',
  };
  let posted = 0;
  const f = savedVia(async () => ({ listing: { ...liveUnit(), status: 'submitted' }, errors: {}, warnings: {}, review: null, mode: 'full', requeued }), {
    action: 'post',
  });
  f.controller.listingService.submit = async () => {
    posted += 1;
    throw new Error('publish does not read `submitted` as a starting state; this call would be a 409 after a good save');
  };
  await f.call;

  assert.equal(posted, 0, 'the save has already posted the unit as far as it can go');
  assert.equal(f.out.flash[0].message, requeued.message);
  assert.equal(f.out.redirect, '/listings', 'not the photos step: there is nothing left for the landlord to do');

  const phone = savedVia(async () => ({ listing: { ...liveUnit(), status: 'submitted' }, errors: {}, warnings: {}, review: null, mode: 'full', requeued }), {
    action: 'post', api: true,
  });
  phone.controller.listingService.submit = () => { throw new Error('must not run'); };
  await phone.call;
  assert.equal(phone.out.json.posted, false);
  assert.equal(phone.out.json.requeued, requeued);
  assert.equal(phone.out.json.message, requeued.message, 'the phone gets the same one sentence');

  const plain = savedVia(async () => ({ listing: liveUnit({ rent_zar: 7865 }), errors: {}, warnings: {}, review: null, mode: 'draft', requeued }));
  await plain.call;
  assert.equal(plain.out.flash[0].message, requeued.message, 'a quiet Save says the same thing as Save & Post');

  // Positive control: a save that did not move the row still posts, and still lands on the photos step.
  const postedOn = savedVia(async () => ({ listing: liveUnit(), errors: {}, warnings: {}, review: null, mode: 'full', requeued: null }), { action: 'post' });
  postedOn.controller.listingService.submit = async () => ({ listing: liveUnit({ status: 'live' }), from: 'draft', to: 'live', event_id: '99' });
  await postedOn.call;
  assert.match(postedOn.out.flash[0].message, /live on www\.accofinder\.com/);
  assert.equal(postedOn.out.redirect, '/listings/10/photos');
});

