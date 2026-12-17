'use strict';

/**
 * The maths a seeker's "near me" search runs on (task: proximity in the search pipeline).
 *
 * Two of these are the ones a reviewer should not have to take on trust:
 *  - the box must be a hair wider than the circle it contains, or a listing at exactly the
 *    radius vanishes; and its east-west half must grow as the cosine of the latitude shrinks,
 *    or a search in Cape Town is 17% too narrow and quietly hides the whole west side;
 *  - the `$n` numbering must follow whatever the SELECT already holds. Two placeholders in
 *    the distance column are positional in the bound array, so a WHERE that restarts at $1
 *    would bind a city name to a latitude — an error Postgres would raise, not one a test
 *    would invent.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const Proximity = require('../src/core/Proximity');
const SearchQuery = require('../src/models/SearchQuery');
const Listing = require('../src/models/Listing');
const FixtureLoader = require('../src/services/FixtureLoader');
const ListingRepository = require('../src/repositories/ListingRepository');

/** Cape Town to Johannesburg, along a meridian-ish line: the number a traveller recognises. */
const CT = { lat: -33.9249, lng: 18.4241 };
const JHB = { lat: -26.2041, lng: 28.0473 };

test('a pin is a pair of numbers in range, and nothing else', () => {
  assert.deepEqual(Proximity.pair('-33.9921, 18.4702'), { lat: -33.9921, lng: 18.4702 }, 'a query string');
  assert.deepEqual(Proximity.point(CT), CT, 'an object round-trips');
  assert.equal(Proximity.pair('91,10'), null, 'out of the world');
  assert.equal(Proximity.pair('-33.99'), null, 'one number is not a place');
  assert.equal(Proximity.pair('0,0'), null, 'Null Island is not an address');
  assert.equal(Proximity.pair(''), null);
  assert.equal(Proximity.point(null), null);
});

test('haversine measures the distance a traveller would pay', () => {
  // Analytically exact: 1° of latitude is R·π/180, and 1° of longitude is that times the
  // cosine of the latitude. A formula that forgot radians, or used the wrong earth radius,
  // fails these by hundreds of kilometres rather than by rounding.
  const DEG_KM = 6371.0088 * Math.PI / 180;
  assert.ok(Math.abs(Proximity.haversineKm({ lat: -0.5, lng: 20 }, { lat: -1.5, lng: 20 }) - DEG_KM) < 0.01,
    'one degree north-south is a constant');
  const at20 = Proximity.haversineKm({ lat: -20, lng: 20 }, { lat: -20, lng: 21 });
  assert.ok(Math.abs(at20 - DEG_KM * Math.cos(20 * Math.PI / 180)) < 0.01,
    `a degree of longitude at 20° south is shorter (${at20})`);
  assert.ok(Math.abs(Proximity.haversineKm({ lat: -33.9, lng: 18.4 }, { lat: -33.9, lng: 18.4 })) < 1e-9,
    'the same place is 0 km away');

  // The pair a reviewer can eyeball: Cape Town to Johannesburg, checked against a
  // flat-earth estimate from the same coordinates (859 km north, 927 km east ⇒ ~1264 km).
  const km = Proximity.haversineKm(CT, JHB);
  assert.ok(km > 1240 && km < 1280, `Cape Town to Johannesburg should read ~1262 km, got ${km}`);
  assert.equal(Proximity.haversineKm(CT, { lat: NaN, lng: 1 }), null, 'a broken coordinate is no distance');
});

test('the box contains the circle, and widens east-west with the latitude', () => {
  const box = Proximity.box(CT, 10);
  assert.ok(box.maxLat - CT.lat > 10 / 111.32 - 1e-9, 'north is at least the radius');
  assert.ok(box.maxLng - CT.lng > box.maxLat - CT.lat, 'a degree of longitude is shorter, so the box needs more of them');
  assert.equal(Proximity.box(CT, 0), null, 'a radius of zero is not a search');
  assert.equal(Proximity.box(null, 10), null);

  // 10 km at 60° north must reach further in longitude than 10 km at the equator.
  const equator = Proximity.box({ lat: 0, lng: 20 }, 10);
  const north = Proximity.box({ lat: 60, lng: 20 }, 10);
  assert.equal(north.maxLat - north.lat, equator.maxLat - equator.lat, 'a degree of latitude is a degree everywhere');
  const northHalf = north.maxLng - 20;
  const equatorHalf = equator.maxLng - 20;
  assert.ok(northHalf > equatorHalf * 1.9, `at 60° the box must be about twice as wide in degrees (${northHalf} vs ${equatorHalf})`);
});

test('the distance SQL numbers its own params, wherever the WHERE starts', () => {
  const sql = Proximity.distanceSql((i) => `$${i + 1}`);
  assert.match(sql, /sin\(radians\(\$1::float8\)\)/, 'the pin latitude is the first bound value');
  assert.match(sql, /radians\(\$2::float8\)/, 'the pin longitude is the second');
  assert.match(sql, /GREATEST\(-1\.0,/, 'acos must never be handed an impossible number');
  assert.match(sql, /6371\.0088/, 'the same earth radius the panel prints');
  assert.ok((sql.match(/\(/g) || []).length === (sql.match(/\)/g) || []).length, 'every paren closed');

  const held = Proximity.filter(CT, 5);
  assert.equal(held.values.length, 5, 'pin, half-box, radius');
  const fragment = held.sql((i) => `$${i + 3}`);
  assert.match(fragment, /\$3/, 'a WHERE that starts after two held params');
  assert.match(fragment, /ul\.lat BETWEEN/, 'the index-able box comes first');
  assert.match(fragment, /<= \$7/, 'and the exact circle is the last value');
});

test('a search gains a pin, a radius and a distance order — or loses the order', () => {
  const pinned = new SearchQuery({ near: '-33.9921,18.4702', radius: '5', sort: 'distance', place: 'Klipfontein Court' });
  assert.deepEqual(pinned.near, { lat: -33.9921, lng: 18.4702 });
  assert.equal(pinned.radius, 5);
  assert.equal(pinned.sort, 'distance', 'with a pin the distance order is real');
  assert.equal(pinned.sortsByDistance, true);
  assert.equal(pinned.isProximity, true);
  assert.match(pinned.heading, /within 5 km of Klipfontein Court/);
  assert.equal(pinned.asParams().near, '-33.9921,18.4702', 'so page 2 keeps the same centre');
  assert.equal(pinned.asParams().radius, '', 'the default radius is not repeated into every link');
  assert.equal(new SearchQuery({ near: '-33.9921,18.4702', radius: '20' }).asParams().radius, 20, 'one that was chosen is');

  const far = new SearchQuery({ near: '-33.9921,18.4702', radius: '999' });
  assert.equal(far.radius, 50, 'a radius is clamped, not believed');
  const tiny = new SearchQuery({ near: '-33.9921,18.4702', radius: '0.01' });
  assert.equal(tiny.radius, 0.5, 'and the smallest walk round a block is the floor');

  const noPin = new SearchQuery({ sort: 'distance' });
  assert.equal(noPin.sort, 'recent', 'a distance order with nothing to measure from is a lie, so it is demoted');
  assert.equal(noPin.sortsByDistance, false);
  assert.equal(SearchQuery.radius('5', null), null, 'no pin, no radius');

  const typo = new SearchQuery({ near: '-33.99,not-a-number' });
  assert.equal(typo.near, null, 'a broken pin widens the search to everything rather than narrowing it to nothing');
});

test('the repository numbers the pin ahead of every filter', () => {
  const query = new SearchQuery({ near: '-33.9921,18.4702', radius: 10, city: 'Cape Town', sort: 'distance' });
  const select = ListingRepository.selectFor(query);
  assert.match(select, /AS distance_km/, 'the column the ORDER BY reads');
  assert.match(select, /ul\.lat/, 'measured from the unit\'s own pin or its property\'s');

  // paginate() binds the pin itself, so buildWhere is told two params are already held.
  const { sql, params } = ListingRepository.prototype.buildWhere.call({}, query, { statuses: ['live'], firstIndex: 2 });
  assert.deepEqual(params, [['live'], 'Cape Town', -33.9921, 18.4702, params[4], params[5], 10], 'statuses, city, then lat, lng, half-box, radius');
  assert.equal(params[6], 10, 'the radius is the last value bound');
  assert.match(sql, /l\.status = ANY\(\$3::text\[\]\)/, 'a filter never reuses a number the SELECT holds');
  assert.match(sql, /lower\(ul\.city\) = lower\(\$4\)/, 'and the city comes next');
  assert.match(sql, /ul\.lat BETWEEN \$5 - \$7::float8 AND \$5 \+ \$7::float8/, 'the box on lat');
  assert.match(sql, /ul\.lng BETWEEN \$6 - \$8::float8 AND \$6 \+ \$8::float8/, 'the box on lng');
  assert.match(sql, /<= \$9 AND \(CASE/, 'the circle is cut out of what the box returned');

  const noPin = ListingRepository.prototype.buildWhere.call({}, new SearchQuery({ city: 'Cape Town' }), { statuses: ['live'] });
  assert.match(noPin.sql, /l\.status = ANY\(\$1::text\[\]\)/, 'without a pin numbering starts again at $1');
  assert.doesNotMatch(noPin.sql, /BETWEEN/, 'and no box is asked for');
});

test('a row measured by the search prints the same distance the marker does', () => {
  const listing = new Listing({ id: 1, title: 'Flat', lat: -33.9921, lng: 18.4702, distance_km: '0.83', suburb: 'Klipfontein', city: 'Cape Town', postal_code: '7530' });
  assert.equal(listing.distanceKm, 0.83, 'a numeric string from pg becomes a number');
  assert.equal(listing.distanceLabel, '830 m', 'under a kilometre is metres');
  assert.equal(listing.locationLabel, 'Klipfontein, Cape Town', 'the area, not the door');
  assert.equal(listing.toJSON().distance_km, 0.83);

  const far = new Listing({ id: 2, title: 'House', distance_km: '12.4' });
  assert.equal(far.distanceLabel, '12 km');
  const unmeasured = new Listing({ id: 3, title: 'Room' });
  assert.equal(unmeasured.hasDistance, false, 'no pin in the search means no distance claimed');
  assert.equal(unmeasured.distanceLabel, '');
});

test('fixtures filter by distance exactly like the database does', () => {
  const loader = new FixtureLoader({ fixturesDir: require('path').join(__dirname, '..', 'fixtures'), enabled: true });
  const pin = { lat: -33.9921, lng: 18.4702 };
  const near = loader.filter(new SearchQuery({ near: `${pin.lat},${pin.lng}`, radius: 10, sort: 'distance' }));
  assert.ok(near.total > 0, 'the Bellville area has stock in the fixtures');
  const kms = near.rows.map((r) => Number(r.distance_km));
  assert.ok(kms.every((k) => k <= 10), 'nothing outside the circle is offered');
  assert.deepEqual(kms, [...kms].sort((a, b) => a - b), 'and the list is in distance order');

  const empty = loader.filter(new SearchQuery({ near: '-31.0,22.0', radius: 3 }));
  assert.equal(empty.total, 0, 'the Karoo has no stock within 3 km, and an empty answer is not an error');
  const durban = loader.filter(new SearchQuery({ near: '-29.7203,31.0799', radius: 3 }));
  assert.equal(durban.total, 1, 'one Umhlanga listing, and it is the one at that pin');
  assert.equal(Number(durban.rows[0].distance_km), 0);
  const none = loader.filter(new SearchQuery({}));
  assert.ok(none.total > empty.total, 'without a pin the whole market is still there');
});
