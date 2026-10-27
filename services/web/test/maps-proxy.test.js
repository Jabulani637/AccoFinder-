'use strict';

/**
 * The map proxy: services/web → services/maps → a vendor, and back to a seeker's page.
 *
 * Three rules hold this together and each is tested against a real socket, because the
 * thing under test is what happens when a peer answers wrongly or does not answer at all:
 *  - the internal token goes out and no vendor token comes back in (§7),
 *  - a dead map service is a missing pin, never a failed search (§9.1 rule 3),
 *  - a route may not spend the platform's metered quota on demand from a browser.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const MapsClient = require('../src/core/MapsClient');
const RequestBudget = require('../src/middleware/RequestBudget');
const MapsController = require('../src/controllers/MapsController');
const HttpError = require('../src/core/HttpError');

/** A map service that answers what it is told to, and remembers every question it was asked. */
async function fakeMaps(handler = null) {
  const state = { requests: [], answer: handler || defaultAnswer };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://maps.internal');
    state.requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams.entries()), token: req.headers['x-internal-token'] || '' });
    const out = state.answer(url.pathname);
    // "The peer hung up mid-request" is the only failure a retry is *not* safe against on a
    // write, and the only one a breaker exists for, so it is the one this stand-in has to speak.
    if (out.hangUp) { req.socket.destroy(); return; }
    res.writeHead(out.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(out.body));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => server.close(done)),
  };
}

function defaultAnswer(path) {
  if (path === '/api/places/search') {
    return { status: 200, body: { places: [{ label: 'Rondebosch', lat: -33.9659, lng: 18.4772, km: 1.49, kind: 'suburb' }], provider: 'nominatim' } };
  }
  if (path === '/api/places/nearby') {
    return { status: 200, body: { nearby: [{ bucket: 'shops', label: 'Shops', provider: 'nominatim', places: [{ label: 'Spar', lat: -33.99, lng: 18.47, km: 0.42 }] }], radius_km: 8 } };
  }
  if (path === '/api/route') {
    return { status: 200, body: { routes: { walking: { ok: true, km: 4.72, minutes: 56 }, driving: { ok: true, km: 5.14, minutes: 15 } } } };
  }
  if (path === '/api/geocode') {
    return { status: 200, body: { placed: true, lat: -33.9249, lng: 18.4241, label: '88 Lower De Villiers Road, Gardens', provider: 'mapbox' } };
  }
  return { status: 404, body: { error: { code: 'not_found', message: 'no such endpoint' } } };
}

function configOf(url) {
  return {
    mapsInternalUrl: url, mapsTimeoutMs: 400, mapsSweepTimeoutMs: 600,
    internalSecret: 'dev-secret', breakerThreshold: 2, breakerOpenMs: 15000,
  };
}

test('every map call carries the internal token and returns only the trimmed answer', async (t) => {
  const peer = await fakeMaps();
  t.after(() => peer.close());
  const maps = new MapsClient({ config: configOf(peer.url) });

  const found = await maps.places({ q: 'Rondebosch', lat: -33.95, lng: 18.47, radius_km: 5, limit: 8 });
  assert.equal(found.ok, true);
  assert.equal(found.provider, 'nominatim', 'which vendor answered is part of the answer, not a detail');
  assert.equal(found.places[0].label, 'Rondebosch');
  const asked = peer.state.requests[0];
  assert.equal(asked.token, 'dev-secret', 'CONTRACTS §8: loopback caller, shared secret');
  assert.equal(asked.path, '/api/places/search');
  assert.equal(asked.query.lat, '-33.95', 'the pin travels, so results come back nearest-first');
  assert.equal(asked.query.radius_km, '5');

  const around = await maps.nearby({ lat: -33.99, lng: 18.47, buckets: ['shops'], radius_km: 8 });
  assert.equal(around.ok, true);
  assert.equal(around.nearby[0].bucket, 'shops');
  assert.equal(peer.state.requests[1].query.buckets, 'shops', 'a list travels as a comma string');

  const route = await maps.route({ from: { lat: -33.9921, lng: 18.4702 }, to: { lat: -33.9567, lng: 18.4675 } });
  assert.equal(route.routes.walking.km, 4.72);
  assert.equal(peer.state.requests[2].query.from_lat, '-33.9921');

  const pin = await maps.geocode({ q: '88 Lower De Villiers Road' });
  assert.deepEqual({ ok: pin.ok, lat: pin.lat }, { ok: true, lat: -33.9249 });
});

test('a map that cannot answer costs a pin, not a page', async (t) => {
  const peer = await fakeMaps((path) => (path === '/api/places/search'
    ? { status: 503, body: { error: { code: 'map_not_configured', message: 'No map provider is configured' } } }
    : defaultAnswer(path)));
  t.after(() => peer.close());
  const maps = new MapsClient({ config: configOf(peer.url) });

  const out = await maps.places({ q: 'somewhere' });
  assert.equal(out.ok, false, 'the vendor said no — that is a degraded panel, not a crash');
  assert.match(out.problem, /No map provider is configured/, 'and the reason the vendor gave is the reason printed');

  const down = new MapsClient({ config: configOf('http://127.0.0.1:1') });
  const nothing = await down.nearby({ lat: 1, lng: 2 });
  assert.equal(nothing.ok, false);
  assert.deepEqual(nothing.nearby, [], 'a caller can render an empty panel without a try/catch');
});

test('a map service that keeps failing is stopped being asked (§9.1.2)', async (t) => {
  const peer = await fakeMaps(() => ({ status: 0, body: null, hangUp: true }));
  t.after(() => peer.close());
  const down = new MapsClient({ config: configOf(peer.url) });
  let dialed = 0;
  for (let i = 0; i < 4; i += 1) {
    await down.places({ q: 'somewhere' }).catch(() => {});
    dialed = peer.state.requests.length;
    if (down.peerStatus().maps !== 'ok') break;
  }
  assert.match(down.peerStatus().maps, /circuit_open/, 'a peer that hung up twice stops being dialled (threshold 2)');
  await down.places({ q: 'somewhere' }).catch(() => {});
  assert.equal(peer.state.requests.length, dialed, 'and the answer comes from the breaker, not the socket');
});

test('a metered proxy gives one caller a minute of lookups, no more', () => {
  let now = 0;
  const budget = new RequestBudget({ name: 'maps', requests: 3, windowMs: 60000, now: () => now });
  assert.equal(budget.take('1.2.3.4').allowed, true);
  assert.equal(budget.take('1.2.3.4').allowed, true);
  assert.equal(budget.take('1.2.3.4').allowed, true);
  const refused = budget.take('1.2.3.4');
  assert.equal(refused.allowed, false, 'the fourth in a minute is the one that costs the vendor nothing');
  assert.equal(refused.retry_after_s, 60, 'and it says when to come back');
  assert.equal(budget.take('9.9.9.9').allowed, true, 'a different caller is not punished for it');

  now = 59000;
  assert.equal(budget.take('1.2.3.4').allowed, false, 'the window has not turned yet');
  now = 60001;
  assert.equal(budget.take('1.2.3.4').allowed, true, 'a minute later the allowance is whole again');
  assert.deepEqual(budget.stats, { allowed: 5, refused: 2 }, 'five passes and two refusals, counted');
});

test('the budget answers 429 in the envelope the page already reads', () => {
  const budget = new RequestBudget({ requests: 1, windowMs: 60000 });
  const headers = {};
  let nextErr = null;
  const res = { set: (k, v) => { headers[k] = v; } };
  const req = { ip: '41.1.2.3', headers: {} };
  budget.middleware()(req, res, (err) => { nextErr = err; });
  assert.equal(nextErr, undefined, 'the first call passes through');
  assert.equal(headers['x-ratelimit-remaining'], '0');
  budget.middleware()(req, res, (err) => { nextErr = err; });
  assert.ok(nextErr instanceof HttpError);
  assert.equal(nextErr.status, 429);
  assert.equal(nextErr.code, 'map_budget_exceeded');
  assert.equal(headers['retry-after'], '60');
});

/** A listing whose pin is the search's, and a map service that records what was asked. */
function controllerWith(listing, recorder) {
  const maps = {
    places: async (r) => { recorder.push(['places', r]); return { ok: true, places: [{ label: 'CT', lat: 1, lng: 2, km: 3, kind: 'city' }], provider: 'nominatim' }; },
    nearby: async (r) => { recorder.push(['nearby', r]); return { ok: true, nearby: [{ bucket: 'shops', label: 'Shops', provider: null, places: [{ label: 'Spar', lat: 1, lng: 2, km: 0.4 }] }], radius_km: 8 }; },
    route: async (r) => { recorder.push(['route', r]); return { ok: true, routes: { walking: { ok: true, km: 1 } } }; },
  };
  const controller = new MapsController({
    config: {}, logger: null, urls: null,
    mapsClient: maps,
    listingService: { findViewable: async () => ({ listing, fixtures: false }) },
  });
  return controller;
}

function response() {
  const out = { status: 200, body: null };
  const res = {
    json(payload, code) { out.body = payload; if (code) out.status = code; return res; },
    status(code) { out.status = code; return res; },
  };
  return { res, out };
}

test('a seeker asks about a listing by id, and the pin comes from the database', async () => {
  const recorder = [];
  const listing = Object.assign(new (require('../src/models/Listing'))({
    id: 7, title: 'Flat 1', lat: -33.9921, lng: 18.4702, suburb: 'Klipfontein', city: 'Cape Town',
  }), {});
  const controller = controllerWith(listing, recorder);

  const nearby = response();
  await controller.nearby({ params: { id: '7' }, query: { radius_km: '8', buckets: 'shops,not-a-bucket' } }, nearby.res);
  assert.equal(nearby.out.status, 200);
  assert.deepEqual(nearby.out.body.centre, { lat: -33.9921, lng: 18.4702 }, 'the listing\'s own pin, not one typed into a URL');
  assert.deepEqual(recorder[0][1].buckets, ['shops'], 'an unknown bucket is dropped rather than asked for');
  assert.equal(nearby.out.body.nearby[0].places[0].label, 'Spar');

  const routing = response();
  await controller.route({ params: { id: '7' }, query: { to_lat: '-33.9567', to_lng: '18.4675' } }, routing.res);
  assert.deepEqual(routing.out.body.from, { lat: -33.9921, lng: 18.4702 });
  assert.deepEqual(routing.out.body.to, { lat: -33.9567, lng: 18.4675 }, 'the destination is the seeker\'s');

  const bad = await controller.route({ params: { id: '7' }, query: {} }, response().res).catch((err) => err);
  assert.equal(bad.status, 422, 'a route with nowhere to go says so, and says only that');
});

test('a listing with no pin is refused before the vendor is asked', async () => {
  const recorder = [];
  const unpinned = new (require('../src/models/Listing'))({ id: 8, title: 'Room', lat: null, lng: null });
  const controller = controllerWith(unpinned, recorder);
  const err = await controller.nearby({ params: { id: '8' }, query: {} }, response().res).catch((e) => e);
  assert.equal(err.status, 409);
  assert.equal(err.code, 'listing_has_no_pin');
  assert.match(err.message, /no map pin/, 'one cause, named');
  assert.deepEqual(recorder, [], 'and nothing was spent asking');
});

test('the three buckets a panel opens with are the three the brief names', () => {
  assert.deepEqual(MapsController.buckets(''), ['university', 'transport', 'shops']);
  assert.deepEqual(MapsController.buckets('school'), ['school'], 'but a seeker can ask for another');
  assert.deepEqual(MapsController.buckets('school,health,university,transport'), ['school', 'health', 'university'], 'and only three at a time');
  assert.deepEqual(MapsController.buckets('pizza,<script>'), ['university', 'transport', 'shops'], 'nothing that is not a bucket reaches the vendor');
});

test('a place list is trimmed to what a popup can render', () => {
  const place = MapsController.place({ label: 'A'.repeat(400), lat: -33.9, lng: 18.4, km: '1.49', kind: 'x'.repeat(90), city: 'Cape Town' });
  assert.equal(place.label.length, 160, 'a vendor display_name is not pasted into a popup');
  assert.equal(place.kind.length, 40);
  assert.equal(place.km, 1.49, 'a distance from pg or a vendor string is a number by the time it is printed');
  assert.equal(MapsController.place({ label: 'X', lat: 1, lng: 2, km: null }).km, null, 'and no pin, no distance');
});

test('a two-letter search is not worth a vendor call', async () => {
  const controller = controllerWith(new (require('../src/models/Listing'))({ id: 1, lat: 1, lng: 2 }), []);
  const err = await controller.places({ query: { q: 'a' } }, response().res).catch((e) => e);
  assert.equal(err.status, 422);
  assert.equal(err.code, 'map_query_needed');
});

test('when the map service is down the proxy says so in the shape the page expects', async () => {
  const recorder = [];
  const controller = controllerWith(new (require('../src/models/Listing'))({ id: 7, lat: -33.99, lng: 18.47 }), recorder);
  controller.maps.nearby = async () => ({ ok: false, problem: 'maps is not reachable right now', nearby: [] });
  const res = response();
  await controller.nearby({ params: { id: '7' }, query: {} }, res.res);
  assert.equal(res.out.status, 503);
  assert.deepEqual(res.out.body.nearby, [], 'the panel renders "no answer" from the same field it renders answers from');
  assert.match(res.out.body.problem, /not reachable/);
});
test('the Find map asks what is around the area it is showing', async () => {
  const recorder = [];
  const controller = controllerWith(new (require('../src/models/Listing'))({ id: 7, lat: -33.99, lng: 18.47 }), recorder);

  const res = response();
  await controller.aroundPin({ query: { lat: '-33.9248', lng: '18.4241', buckets: 'health' } }, res.res);
  assert.equal(res.out.status, 200);
  assert.deepEqual(recorder[0][1], { lat: -33.9248, lng: 18.4241, buckets: ['health'], radius_km: 10, limit: 6 },
    'the point the seeker is looking at, one bucket, the panel\'s own radius');
  assert.deepEqual(res.out.body.centre, { lat: -33.9248, lng: 18.4241 });
  assert.equal(res.out.body.radius_km, 8, 'the radius the answer was measured at is the one printed');
  assert.deepEqual(res.out.body.nearby[0].places.map((p) => p.label), ['Spar']);

  const four = response();
  await controller.aroundPin({ query: { lat: '-33.9', lng: '18.4', buckets: 'school,health,university,transport' } }, four.res);
  assert.deepEqual(recorder[1][1].buckets, ['school', 'health', 'university'], 'still three buckets per sweep');

  const err = await controller.aroundPin({ query: { lng: '18.4' } }, response().res).catch((e) => e);
  assert.equal(err.status, 422);
  assert.equal(err.code, 'map_centre_needed', 'no coordinates is not the same as an empty neighbourhood');

  const down = response();
  controller.maps.nearby = async () => ({ ok: false, problem: 'maps is not reachable right now', nearby: [] });
  await controller.aroundPin({ query: { lat: '-33.9', lng: '18.4', buckets: 'shops' } }, down.res);
  assert.equal(down.out.status, 503);
  assert.deepEqual(down.out.body.nearby, []);
  assert.match(down.out.body.problem, /not reachable/);
});
