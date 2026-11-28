'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { MapsService, AMENITY_QUERIES } = require('../src/MapsService');
const { Geo } = require('../src/core/Geo');
const { REASONS } = require('../src/core/Upstream');
const { cfg, json, noAnswer, installFetch, mapboxFeature, mapboxPoiFeature, mapboxLegacyFeature, centerOf, nominatimRow } = require('../testing/stubs');

function service(overrides, reply) {
  const double = installFetch(reply);
  return { svc: new MapsService({ config: cfg(overrides) }), double };
}

test('the map lane is built from what is actually configured', () => {
  const none = new MapsService({ config: cfg() });
  assert.deepEqual(none.lane('geocode'), ['nominatim'], 'a keyless geocoder keeps address lookup alive');
  assert.deepEqual(none.lane('route'), [], 'routing has no free fallback — a route needs a vendor');

  const mapbox = new MapsService({ config: cfg({ mapboxToken: 'pk.test' }) });
  assert.deepEqual(mapbox.lane('geocode'), ['mapbox', 'nominatim']);
  assert.deepEqual(mapbox.lane('route'), ['mapbox']);

  const both = new MapsService({ config: cfg({ mapboxToken: 'pk.test', googleKey: 'gk.test' }) });
  assert.deepEqual(both.lane('places'), ['google', 'mapbox', 'nominatim'], 'the brief gives Google address search and discovery');
  assert.deepEqual(both.lane('route'), ['mapbox', 'google'], 'Mapbox keeps routing so the line matches the basemap');
  assert.deepEqual(both.capabilities().route, ['mapbox', 'google'], 'health names the whole lane, not the vendor that might not answer');

  const forced = new MapsService({ config: cfg({ mapboxToken: 'pk.test', googleKey: 'gk.test', providerPreference: 'mapbox' }) });
  assert.deepEqual(forced.lane('places'), ['mapbox', 'google', 'nominatim'], 'an operator can pin one vendor during an incident');
});

test('a landlord address becomes a pin, and the vendor is asked in our own country', async () => {
  const { svc, double } = service({ mapboxToken: 'pk.test' }, () => json({ features: [mapboxFeature('12 Klfontein Road, Rondebosch, Cape Town', 18.4702, -33.9921)] }));
  const out = await svc.geocode({ address: '12 Klfontein Road', suburb: 'Rondebosch', city: 'Cape Town', postal_code: '7700' });

  assert.equal(out.placed, true);
  assert.equal(out.lat, -33.9921);
  assert.equal(out.lng, 18.4702);
  assert.equal(out.provider, 'mapbox');
  assert.match(out.label, /Rondebosch/);

  const url = new URL(double.calls[0].url);
  assert.equal(url.pathname, '/search/geocode/v6/forward');
  assert.equal(url.searchParams.get('q'), '12 Klfontein Road, Rondebosch, Cape Town, 7700');
  assert.equal(url.searchParams.get('country'), 'za');
  assert.equal(url.searchParams.get('limit'), '1');
  assert.ok(url.searchParams.get('access_token').length > 0, 'the token travels on the server call only');
});

test('every coordinate shape Mapbox has answered in becomes the same pin', async () => {
  // A live probe of this account's token answered with `geometry.coordinates`, not the
  // `properties.geography.center` this class was first written against. Either shape
  // missing means every lookup looks like "no such place" and the lane silently degrades.
  const SHAPES = {
    'properties.coordinates': mapboxFeature('12 Klfontein Road, Rondebosch', 18.4702, -33.9921),
    'geometry.coordinates': { type: 'Feature', geometry: { type: 'Point', coordinates: [18.4702, -33.9921] }, properties: { full_address: '12 Klfontein Road, Rondebosch' } },
    'geography.center (older)': mapboxLegacyFeature('12 Klfontein Road, Rondebosch', 18.4702, -33.9921),
  };
  for (const [shape, feature] of Object.entries(SHAPES)) {
    const { svc } = service({ mapboxToken: 'pk.test' }, () => json({ features: [feature] }));
    const out = await svc.geocode({ address: '12 Klfontein Road, Rondebosch' });
    assert.equal(out.placed, true, `${shape} must be readable`);
    assert.equal(out.lat, -33.9921, shape);
    assert.equal(out.lng, 18.4702, shape);
    assert.equal(out.provider, 'mapbox', `${shape} must not fall through to another vendor`);
  }

  const poi = mapboxPoiFeature('UCT', 'University of Cape Town, Rondebosch, 7700', 18.4770, -33.9574);
  const { svc } = service({ mapboxToken: 'pk.test' }, () => json({ features: [poi] }));
  const found = await svc.places({ query: 'university', lat: -33.99, lng: 18.47, radius_km: 10 });
  assert.equal(found.places[0].label, 'UCT', 'a place is named, an address is spelled out');
});

test('a vendor that refuses does not blank the pin: the next one in the lane answers', async () => {
  const { svc, double } = service({ mapboxToken: 'pk.test' }, (url) => (
    url.includes('mapbox.com')
      ? { ok: false, status: 401, async json() { return {}; } }
      : json([nominatimRow('12 Klfontein Road, Cape Town', '-33.9921', '18.4702')])
  ));
  const out = await svc.geocode({ address: '12 Klfontein Road, Cape Town' });

  assert.equal(out.placed, true);
  assert.equal(out.provider, 'nominatim', 'the floor is what a fresh clone runs on');
  assert.equal(out.lng, 18.4702, 'lon is renamed lng before anything else sees it');
  assert.equal(double.calls.length, 2);
});

test('an unusable request and an empty map are different answers', async () => {
  const nothing = new MapsService({ config: cfg({ mapboxToken: 'pk.test' }) });
  const blank = await nothing.geocode({});
  assert.equal(blank.placed, false);
  assert.equal(blank.reason, REASONS.NO_QUERY);

  const { svc } = service({ mapboxToken: 'pk.test' }, () => noAnswer());
  const missed = await svc.geocode({ address: 'Somewhere That Does Not Exist' });
  assert.equal(missed.placed, false);
  assert.equal(missed.reason, REASONS.NO_ANSWER, 'the vendor works, this address is simply not on it');
});

test('with no credential anywhere, the error names the one thing to set', async () => {
  const svc = new MapsService({ config: cfg() });
  const out = await svc.route({ from: { lat: -33.99, lng: 18.47 }, to: { lat: -33.92, lng: 18.6 }, mode: 'walking' });
  assert.equal(Object.keys(out.routes).length, 0);
  assert.equal(out.reason, REASONS.NOT_CONFIGURED);
  assert.match(out.message, /CF_MAPBOX_ACCESS_TOKEN/);
  assert.match(out.message, /CF_GOOGLE_MAPS_API_KEY/);
});

test('several failures collapse to the cause an operator can act on', () => {
  assert.equal(MapsService.worst([]).reason, REASONS.NOT_CONFIGURED);
  assert.equal(
    MapsService.worst([{ reason: REASONS.TIMEOUT, message: 'timed out' }, { reason: REASONS.NO_ANSWER, message: 'not on the map' }]).reason,
    REASONS.NO_ANSWER,
    'a vendor that answered is not an outage',
  );
  assert.equal(
    MapsService.worst([{ reason: REASONS.REFUSED, message: '401' }, { reason: REASONS.UNREACHABLE, message: 'socket' }]).reason,
    REASONS.REFUSED,
  );
});

test('the amenities panel is real places, nearest first, inside the radius', async () => {
  const home = { lat: -33.9921, lng: 18.4702 };
  const NEAR = '18.4702,-33.9921';
  // Each bucket asks several names in turn ("shopping centre", then "supermarket"), so a
  // canned answer may only go to the question it belongs to — otherwise the second ask
  // would inherit the first one's places.
  const SCRIPT = [
    { asks: /university|campus/i, features: [mapboxFeature('CTU Blocks campus', 18.4702, -34.0331), mapboxFeature('UCT Rondebosch', 18.4770, -33.9574)] },
    { asks: /supermarket/i, features: [] },
    { asks: /shopping centre/i, features: [mapboxFeature('Mall 60 km away', 19.06, -33.55)] },
    { asks: /shopping mall/i, features: [mapboxFeature('Spar Rondebosch', 18.4725, -33.9890)] },
    { asks: /railway station/i, features: [] },
    { asks: /taxi rank/i, features: [mapboxFeature('Rondebosch taxi rank', 18.4715, -33.9885)] },
  ];
  const { svc, double } = service({ mapboxToken: 'pk.test' }, (url) => {
    const params = new URL(url).searchParams;
    if (params.get('proximity') !== NEAR) return noAnswer();
    const step = SCRIPT.find((s) => s.asks.test(String(params.get('q'))));
    if (!step) return noAnswer();
    const inRadius = step.features.filter((f) => Geo.haversineKm(home, centerOf(f)) <= 5);
    // Deliberately the vendor's own order, which puts the farther campus first: the
    // panel must re-sort on true distance rather than trust it.
    return json({ features: inRadius });
  });

  const out = await svc.nearby({ lat: home.lat, lng: home.lng, buckets: 'university,transport,shops', radius_km: 5, limit: 2 });

  const university = out.nearby.find((g) => g.bucket === 'university');
  assert.equal(university.places[0].label, 'UCT Rondebosch', 'sorted by distance, not by the order the vendor answered in');
  assert.equal(university.places.length, 2, 'both campuses are inside 5 km');
  assert.ok(university.places.every((p) => p.km <= 5), 'nothing outside the radius reaches the panel');

  const shops = out.nearby.find((g) => g.bucket === 'shops');
  assert.equal(shops.places[0].label, 'Spar Rondebosch', 'the only mall is 60 km off, so the next name in the bucket is asked');

  const transport = out.nearby.find((g) => g.bucket === 'transport');
  assert.equal(transport.places[0].label, 'Rondebosch taxi rank', 'no station nearby, so the rank stands in');

  const mapboxCalls = double.calls.filter((call) => call.url.includes('mapbox.com'));
  assert.ok(mapboxCalls.length >= 5, 'every name asked of Mapbox');
  assert.ok(mapboxCalls.every((call) => call.url.includes(`proximity=${encodeURIComponent(NEAR)}`)), 'every lookup is centred on the pin');
  assert.ok(double.calls.some((call) => call.url.includes('nominatim') && call.url.includes('viewbox=')), 'a bucket Mapbox has no answer for falls through to the open-data map');
  assert.deepEqual(Object.keys(AMENITY_QUERIES).slice(0, 3), ['university', 'transport', 'shops']);
});

test('an amenity is asked of the places endpoint, never of the geocoder that answers with a street', async () => {
  // Live probe: this account's token has no POI layer, and its geocoder answers
  // "train station" with Station Road in a different suburb. Taken as an answer, that
  // street would stop the lane and the panel would show a road as if it were a station.
  const home = { lat: -33.9687, lng: 18.4881 };
  const { svc, double } = service({ mapboxToken: 'pk.test' }, (url) => {
    const asked = new URL(url);
    if (asked.pathname === '/search/geocode/v6/forward') return json({ features: [mapboxFeature('Station Road, Athlone', 18.5090, -33.9870)] });
    if (asked.pathname === '/search/searchbox/v1/forward') {
      assert.equal(asked.searchParams.get('types'), 'poi', 'a place question asks for places, not addresses');
      return json({ features: [] });
    }
    if (asked.hostname === 'nominatim.openstreetmap.org') {
      return json([nominatimRow('Rondebosch, Station Road, Cape Town Ward 57, Cape Town, City of Cape Town, Western Cape, 7700, South Africa', -33.9890, 18.4846, { name: 'Rondebosch', type: 'station' })]);
    }
    return noAnswer();
  });

  const out = await svc.places({ query: 'train station', lat: home.lat, lng: home.lng, radius_km: 5, limit: 3 });

  assert.equal(out.provider, 'nominatim', 'Mapbox had no place to offer, so the open-data map answers');
  assert.equal(out.places[0].label, 'Rondebosch', 'the name the place carries, not its postal address');
  assert.equal(out.places[0].kind, 'station', 'and the reader is told what kind of place it is');
  assert.ok(!double.calls.some((call) => new URL(call.url).pathname === '/search/geocode/v6/forward'), 'the geocoder is not asked for amenities');

  const openData = new URL(double.calls.find((call) => call.url.includes('nominatim')).url).searchParams;
  assert.equal(openData.get('countrycodes'), 'za', 'a seeker is never offered a place in another country');
  const [x1, y1, x2, y2] = openData.get('viewbox').split(',').map(Number);
  assert.equal(Math.abs(y2 - y1).toFixed(2), '0.09', 'the search box is the caller\'s own 5 km radius, not a fixed one');
  assert.equal(openData.get('bounded'), '1');
});

test('a bucket nobody defined is still a question the map can answer', async () => {
  const { svc } = service({ mapboxToken: 'pk.test' }, () => json({ features: [mapboxFeature('Afledge Clinic', 18.48, -33.98)] }));
  const out = await svc.nearby({ lat: -33.99, lng: 18.47, buckets: 'clinic', radius_km: 10 });
  assert.equal(out.nearby.length, 1);
  assert.equal(out.nearby[0].label, 'Clinic');
  assert.equal(out.nearby[0].places[0].label, 'Afledge Clinic');
});

test('walking and driving are two answers, and a line is only drawn when there is one', async () => {
  const { svc, double } = service({ mapboxToken: 'pk.test' }, (url) => {
    if (!url.includes('/directions/')) return noAnswer();
    const walking = url.includes('/walking/');
    return json({
      code: 'Ok',
      routes: [{
        distance: walking ? 1200 : 3400,
        duration: walking ? 900 : 300,
        geometry: { type: 'LineString', coordinates: [[18.4702, -33.9921], [18.4710, -33.9900], [18.4770, -33.9574]] },
      }],
    });
  });

  const out = await svc.route({ from: { lat: -33.9921, lng: 18.4702 }, to: { lat: -33.9574, lng: 18.4770 } });
  assert.deepEqual(Object.keys(out.routes).sort(), ['driving', 'walking'], 'both modes by default, so the panel can compare them');
  assert.equal(out.routes.walking.km, 1.2);
  assert.equal(out.routes.walking.minutes, 15);
  assert.equal(out.routes.driving.km, 3.4);
  assert.equal(out.routes.driving.geometry.coordinates.length, 3);
  assert.deepEqual(out.routes.driving.geometry.coordinates[0], [18.4702, -33.9921], 'GeoJSON is lng-first for the map');
  assert.ok(double.calls.some((call) => call.url.includes('/directions/v5/mapbox/walking/')));
});

test('a route that does not exist says so instead of drawing a straight line', async () => {
  const { svc } = service({ mapboxToken: 'pk.test' }, () => json({ code: 'Ok', routes: [] }));
  const out = await svc.route({ from: { lat: -33.99, lng: 18.47 }, to: { lat: -33.95, lng: 18.48 }, mode: 'walking' });
  assert.equal(out.routes.walking.ok, false);
  assert.equal(out.routes.walking.reason, REASONS.NO_ANSWER);
});

test('the same question is only asked once', async () => {
  const { svc, double } = service({ mapboxToken: 'pk.test' }, () => json({ features: [mapboxFeature('Same answer', 18.47, -33.99)] }));
  const first = await svc.geocode({ address: '12 Klfontein Road, Cape Town' });
  const second = await svc.geocode({ address: '12 Klfontein Road, Cape Town' });
  assert.deepEqual(second, first);
  assert.equal(double.calls.length, 1, 'a per-keystroke search must not bill per keystroke');

  const third = await svc.geocode({ address: '12 KLFONTEIN ROAD, CAPE TOWN' });
  assert.equal(third.lat, first.lat, 'case is not a different question');
  assert.equal(double.calls.length, 1);
});

test('a failed lookup is not remembered', async () => {
  let fail = true;
  const { svc, double } = service({ mapboxToken: 'pk.test' }, () => (fail ? noAnswer() : json({ features: [mapboxFeature('Found later', 18.47, -33.99)] })));
  const missed = await svc.geocode({ address: '12 Klfontein Road' });
  assert.equal(missed.placed, false);
  const askedSoFar = double.calls.length;
  fail = false;
  const found = await svc.geocode({ address: '12 Klfontein Road' });
  assert.equal(found.placed, true);
  assert.ok(double.calls.length > askedSoFar, 'an outage or a typo must not be frozen into a permanent empty answer');
});

test('a nearby outage is not remembered for the cache TTL', async () => {
  let fail = true;
  const { svc, double } = service({ mapboxToken: 'pk.test' }, () => {
    if (fail) throw new Error('vendor down');
    return json({ features: [mapboxFeature('Shoprite Cape Town', 18.47, -33.99)] });
  });
  const down = await svc.nearby({ lat: -33.99, lng: 18.47, buckets: 'supermarket', radius_km: 10 });
  assert.equal(down.nearby[0].places.length, 0);
  assert.ok(down.reason, 'an all-vendor outage is reported, not an empty map');
  const askedSoFar = double.calls.length;

  fail = false;
  const recovered = await svc.nearby({ lat: -33.99, lng: 18.47, buckets: 'supermarket', radius_km: 10 });
  assert.equal(recovered.nearby[0].places[0].label, 'Shoprite Cape Town');
  assert.ok(double.calls.length > askedSoFar, 'the next request must reach the vendors, not the cached outage');
});

test('a route outage is not remembered for the cache TTL', async () => {
  let fail = true;
  const { svc, double } = service({ mapboxToken: 'pk.test' }, (url) => {
    if (fail) throw new Error('vendor down');
    return json({
      code: 'Ok',
      routes: [{ distance: 1200, duration: 900, geometry: { type: 'LineString', coordinates: [[18.4702, -33.9921], [18.4770, -33.9574]] } }],
    });
  });
  const request = { from: { lat: -33.9921, lng: 18.4702 }, to: { lat: -33.9574, lng: 18.4770 }, mode: 'walking' };
  const down = await svc.route(request);
  assert.equal(down.routes.walking.ok, false);
  assert.ok(down.routes.walking.reason, 'a failed route carries why, rather than a straight line');
  const askedSoFar = double.calls.length;

  fail = false;
  const recovered = await svc.route(request);
  assert.equal(recovered.routes.walking.km, 1.2);
  assert.ok(double.calls.length > askedSoFar, 'the walking route must be asked again after the vendor returns');
});

test('the maths the whole feature stands on', () => {
  const uct = { lat: -33.9574, lng: 18.4770 };
  const gsc = { lat: -33.9921, lng: 18.4702 };
  const km = Geo.haversineKm(gsc, uct);
  assert.ok(km > 3.8 && km < 4.1, `GSC to UCT is about 3.9 km, got ${km.toFixed(2)}`);

  const box = Geo.bbox(gsc, 5);
  assert.ok(box.minLat < gsc.lat && box.maxLat > gsc.lat);
  assert.ok(box.maxLat - box.minLat > 0.08 && box.maxLat - box.minLat < 0.10, `5 km is about 0.09 degrees of latitude, got ${(box.maxLat - box.minLat).toFixed(3)}`);
  assert.ok(box.maxLng - box.minLng > 0.10 && box.maxLng - box.minLng < 0.12, `the same 5 km is about 0.11 degrees of longitude at this latitude, got ${(box.maxLng - box.minLng).toFixed(3)}`);
  assert.ok((box.maxLng - box.minLng) > (box.maxLat - box.minLat), 'longitude degrees shrink with latitude, so the box must widen to match');

  assert.equal(Geo.coordinate('not a number', 18), null);
  assert.equal(Geo.coordinate(91, 18), null);
  assert.deepEqual(Geo.coordinate(-33.9, 18.4), { lat: -33.9, lng: 18.4 });

  assert.equal(Geo.query(['12 Klfontein Road', '', '  Rondebosch ', null]), '12 Klfontein Road, Rondebosch');

  const decoded = Geo.polylineDecode('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
  assert.deepEqual(decoded[0], [38.5, -120.2]);
  assert.deepEqual(decoded[2], [43.252, -126.453]);
  assert.deepEqual(Geo.lineGeometry([[38.5, -120.2], [40.7, -120.95]]).coordinates, [[-120.2, 38.5], [-120.95, 40.7]]);
  assert.equal(Geo.lineGeometry([[38.5, -120.2]]), null, 'one point is not a route');
});

test('a radius or limit out of range is corrected, not obeyed', () => {
  assert.equal(MapsService.radiusOf({ radius_km: 900 }, 10), 50, 'a continent-wide box is a bug, not a filter');
  assert.equal(MapsService.radiusOf({ radius_km: 0.01 }, 10), 0.2);
  assert.equal(MapsService.radiusOf({ radius_km: 'abc' }, 7), 7);
  assert.equal(MapsService.limitOf({ limit: 400 }, 5), 10);
  assert.equal(MapsService.bucketsOf('university, university,, nonsense').length, 2);
  assert.deepEqual(MapsService.modesOf('flying,walk'), ['walking']);
  assert.deepEqual(MapsService.modesOf(undefined), ['walking', 'driving']);
});

test('a bucket is labelled with what a seeker will find in it, and nothing they will not', () => {
  const buckets = ['university', 'transport', 'shops', 'school', 'health'];
  assert.deepEqual(buckets.map(MapsService.bucketLabel), [
    'Universities and campuses',
    'Taxi, bus and train stops',
    'Shops and malls',
    'Schools',
    'Clinics, hospitals and pharmacies',
  ]);
  // "Shuttle" is a promise only a landlord or a campus can make. OpenStreetMap has no shuttle
  // stand, so a label naming one would put on the map a service nobody measured.
  assert.doesNotMatch(buckets.map(MapsService.bucketLabel).join(' '), /shuttle/i);
  assert.equal(MapsService.bucketLabel('place_of_worship'), 'Place of worship',
    'a bucket the platform never defined still reads as English');
});
