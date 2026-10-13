'use strict';

/**
 * The amenity cache — the difference between a panel and a vendor bill.
 *
 * `applications.listing_nearby_cache` exists because a free geocoder answers about one
 * request per second and a five-bucket sweep is twenty of them. So the questions these
 * tests ask are the ones that matter: is a stored sweep re-used, is it re-used *only* for
 * the same question, and what does a seeker see when the sweep is a day old or the map
 * service is dead?
 *
 * No Postgres here. The repository is tested against a stand-in that records the SQL it
 * was handed, because what is under test is the freshness rule and the shapes, not the
 * storage engine.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const NearbyCache = require('../src/repositories/NearbyCache');
const MapsController = require('../src/controllers/MapsController');
const Listing = require('../src/models/Listing');

/** A db that behaves like `Db` and remembers what it was asked. */
function fakeDb(row = null, failWith = null) {
  const seen = [];
  return {
    seen,
    async one(sql, params) {
      seen.push(['one', sql, params]);
      if (failWith) throw new Error(failWith);
      return row;
    },
    async query(sql, params) { seen.push(['query', sql, params]); if (failWith) throw new Error(failWith); return { rows: [] }; },
  };
}

function cache(row, opts = {}) {
  const db = fakeDb(row, opts.failWith);
  return { db, cache: new NearbyCache({ db, logger: null, ttlMs: opts.ttlMs || 86400000 }) };
}

const PINNED = new Listing({ id: 7, title: 'Flat 1', lat: -33.9921, lng: 18.4702, suburb: 'Glenhaven', city: 'Cape Town' });

function sweep(overrides = {}) {
  return {
    listing_id: 7,
    buckets: ['university', 'transport', 'shops'],
    radius_km: 10,
    centre: { lat: -33.9921, lng: 18.4702 },
    nearby: [{ bucket: 'shops', label: 'Shops', provider: 'nominatim', places: [{ label: 'Spar', lat: -33.99, lng: 18.47, km: 0.42 }] }],
    ...overrides,
  };
}

/** The controller with a recorder standing where the map service would be. */
function controllerWith(nearbyCache, recorder, mapsAnswer = null) {
  const maps = {
    nearby: async (r) => {
      recorder.push(r);
      return mapsAnswer || {
        ok: true,
        radius_km: 10,
        nearby: [{ bucket: 'shops', label: 'Shops', provider: 'nominatim', places: [{ label: 'Spar', lat: -33.99, lng: 18.47, km: 0.42 }] }],
      };
    },
  };
  return new MapsController({
    config: {}, logger: null, urls: null,
    mapsClient: maps,
    listingService: { findViewable: async () => ({ listing: PINNED, fixtures: false }) },
    nearbyCache,
  });
}

function response() {
  const out = { status: 200, body: null };
  const res = {
    headersSent: false,
    status(code) { out.status = code; return res; },
    json(payload) { out.body = payload; return res; },
  };
  return { res, out };
}

test('a stored sweep answers the next seeker without a vendor being asked', async () => {
  const stored = sweep();
  const { cache: nearby } = cache({ payload: stored, fetched_at: new Date() });
  const asked = [];
  const controller = controllerWith(nearby, asked);

  const first = response();
  await controller.nearby({ params: { id: '7' }, query: {} }, first.res);
  assert.equal(first.out.body.cached, true, 'the page is told it is reading a stored answer');
  assert.equal(first.out.body.nearby[0].places[0].label, 'Spar');
  assert.deepEqual(asked, [], 'and not one question reached the map service');
});

test('a different question is not answered from a different sweep', async () => {
  const { cache: nearby } = cache({ payload: sweep(), fetched_at: new Date() });
  const asked = [];
  const controller = controllerWith(nearby, asked);

  const wider = response();
  await controller.nearby({ params: { id: '7' }, query: { radius_km: '20' } }, wider.res);
  assert.equal(wider.out.body.cached, false, '20 km is not the 10 km that was stored');
  assert.equal(asked.length, 1, 'so the vendor is asked, once');
  assert.equal(asked[0].radius_km, 20);

  const other = response();
  await controller.nearby({ params: { id: '7' }, query: { buckets: 'school' } }, other.res);
  assert.equal(other.out.body.cached, false, 'and a school sweep is not a shop sweep');

  const renamed = response();
  await controller.nearby({ params: { id: '7' }, query: { buckets: 'shops,transport,university' } }, renamed.res);
  assert.equal(renamed.out.body.cached, true, 'the same three buckets in another order IS the same question');
});

test('a landlord moving the pin invalidates the sweep without anyone deleting it', async () => {
  const asked = [];
  const { cache: nearby } = cache({ payload: sweep(), fetched_at: new Date() });
  // The same listing, three metres down the road: the numbers stored against the old pin
  // would still be printed as if they measured from the new one.
  const moved = new Listing({ id: 7, title: 'Flat 1', lat: -33.99213, lng: 18.4702, suburb: 'Glenhaven', city: 'Cape Town' });
  const controller = new MapsController({
    config: {}, logger: null, urls: null,
    mapsClient: { nearby: async (r) => { asked.push(r); return { ok: true, radius_km: 10, nearby: [] }; } },
    listingService: { findViewable: async () => ({ listing: moved, fixtures: false }) },
    nearbyCache: nearby,
  });
  const out = response();
  await controller.nearby({ params: { id: '7' }, query: {} }, out.res);
  assert.equal(out.out.body.cached, false, 'a different centre is a different question');
  assert.equal(asked.length, 1, 'so it is measured again, from the pin the seeker is looking at');
});

test('a sweep older than the day is not an answer', async () => {  const yesterday = new Date(Date.now() - 25 * 60 * 60 * 1000);
  const { cache: nearby } = cache({ payload: sweep(), fetched_at: yesterday });
  const asked = [];
  const controller = controllerWith(nearby, asked);
  const out = response();
  await controller.nearby({ params: { id: '7' }, query: {} }, out.res);
  assert.equal(out.out.body.cached, false, 'a stale row is re-fetched, not printed');
  assert.equal(asked.length, 1);
});

test('a stored answer is reached before the vendor, so a dead map service still leaves a panel', async () => {
  const down = { ok: false, problem: 'maps is not reachable right now', nearby: [] };

  const stored = new NearbyCache({ db: fakeDb({ payload: sweep(), fetched_at: new Date() }), logger: null, ttlMs: 86400000 });
  const asked = [];
  const controller = controllerWith(stored, asked, down);
  const out = response();
  await controller.nearby({ params: { id: '7' }, query: {} }, out.res);
  assert.equal(out.out.status, 200, 'the seeker still sees what is around the place');
  assert.equal(out.out.body.nearby[0].places[0].label, 'Spar');
  assert.equal(out.out.body.cached, true, 'and the page is told it came from the store, not a measurement');
  assert.ok(out.out.body.cached_at, 'with the time it was measured');
  assert.deepEqual(asked, [], 'the vendor was never dialled, so its being down is not even noticed');

  const expired = new NearbyCache({
    db: fakeDb({ payload: sweep(), fetched_at: new Date(Date.now() - 25 * 60 * 60 * 1000) }),
    logger: null, ttlMs: 86400000,
  });
  const failed = response();
  await controllerWith(expired, [], down).nearby({ params: { id: '7' }, query: {} }, failed.res);
  assert.equal(failed.out.status, 503, 'a day and an hour old is not worth printing as news, so it is re-asked — and there is nobody to ask');
  assert.match(failed.out.body.problem, /not reachable/, 'and the panel names the one cause');

  const bare = response();
  await controllerWith(null, [], down).nearby({ params: { id: '7' }, query: {} }, bare.res);
  assert.equal(bare.out.status, 503, 'and a listing with nothing stored says the same');
});

test('a sweep is stored once it has an answer, and never on a failure', async () => {
  const { db, cache: nearby } = cache(null);
  const asked = [];
  const controller = controllerWith(nearby, asked);

  await controller.nearby({ params: { id: '7' }, query: {} }, response().res);
  const written = db.seen.filter((row) => row[0] === 'query');
  assert.equal(written.length, 1, 'one upsert for one sweep');
  assert.match(written[0][1], /ON CONFLICT \(listing_id\) DO UPDATE/, 're-running replaces, never duplicates');
  assert.equal(JSON.parse(written[0][2][1]).radius_km, 10, 'the question is stored with the answer');

  const broken = controllerWith(nearby, [], { ok: false, problem: 'no vendor', nearby: [] });
  db.seen.length = 0;
  const out = response();
  await broken.nearby({ params: { id: '7' }, query: {} }, out.res);
  assert.equal(out.out.status, 503);
  assert.deepEqual(db.seen.filter((row) => row[0] === 'query'), [], 'a failure is not cached as an answer');
});

test('a cache that cannot be written does not cost the seeker the page', async () => {
  const nearby = new NearbyCache({ db: fakeDb(null, 'permission denied for applications.listing_nearby_cache'), logger: null });
  const asked = [];
  const controller = controllerWith(nearby, asked);
  const out = response();
  await controller.nearby({ params: { id: '7' }, query: {} }, out.res);
  assert.equal(out.out.status, 200, 'the sweep still answers, even though nothing was stored');
  assert.equal(out.out.body.nearby[0].places.length, 1);

  const read = await nearby.read(7);
  assert.equal(read, null, 'and a read that throws is simply "nothing stored"');
  assert.equal(await nearby.write(7, sweep()), false);
  assert.equal(await nearby.write(0, sweep()), false, 'a fixture listing has no row to write to');
});

test('a listing prints stored groups the way the panel reads them', () => {
  const listing = new Listing({ id: 7, lat: 1, lng: 2, nearby: sweep().nearby });
  const groups = listing.nearbyGroups;
  assert.equal(groups.length, 1);
  assert.equal(groups[0].label, 'Shops');
  assert.equal(groups[0].places[0].distance, '420 m', 'the same rounding the marker and the card use');
  assert.equal(listing.nearbyPlaces[0].label, 'Spar');
  assert.equal(listing.hasNearby, true);

  const empty = new Listing({ id: 8, lat: 1, lng: 2, nearby: [{ bucket: 'shops', label: 'Shops', places: [] }] });
  assert.deepEqual(empty.nearbyGroups, [], 'a bucket with nothing in it is not a heading with no answer');
  assert.equal(empty.hasNearby, false);
  assert.deepEqual(new Listing({ id: 9 }).nearbyGroups, [], 'and nothing fetched is nothing printed');
});
