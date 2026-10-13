'use strict';

const test = require('node:test');
const assert = require('node:assert');

const MapsClient = require('../src/core/MapsClient');

/**
 * A map service that answers 404 has finished its job: it asked the vendor and the vendor
 * has no such place. That is a fact to print, not an outage to blame the service for.
 */
function clientWith(status, body) {
  const asked = [];
  const http = {
    breaker: null,
    async get(path, opts) {
      asked.push([path, opts.query]);
      return { ok: status >= 200 && status < 300, status, body };
    },
  };
  return { client: new MapsClient({ config: {}, http }), asked };
}

test('a place the map has never heard of is an empty answer, not a 503', async () => {
  const { client, asked } = clientWith(404, { error: { code: 'map_no_answer', message: 'No place called "roundbosch"' } });
  const out = await client.places({ q: 'roundbosch' });
  assert.equal(out.ok, true, 'the service answered, in full');
  assert.deepEqual(out.places, []);
  assert.equal(out.noAnswer, true);
  assert.equal(client.stats.failed, 0, 'and the failure counter — which feeds /api/ready — stayed shut');
  assert.equal(asked[0][0], '/api/places/search');
});

test('a place search that is actually broken still says so', async () => {
  const { client } = clientWith(503, { error: { code: 'map_unreachable', message: 'nominatim did not answer' } });
  const out = await client.places({ q: 'Cape Town' });
  assert.equal(out.ok, false);
  assert.equal(out.problem, 'nominatim did not answer', 'the vendor\'s one cause, not ours');
  assert.equal(client.stats.failed, 1);
});

test('an empty amenity sweep is a measured nothing, not an outage', async () => {
  const { client } = clientWith(404, { error: { code: 'map_no_answer', message: 'Nothing within 10 km' } });
  const out = await client.nearby({ lat: -33.9, lng: 18.4, buckets: ['shops'], radius_km: 10 });
  assert.equal(out.ok, true);
  assert.deepEqual(out.nearby, []);
  assert.equal(out.radius_km, 10, 'the radius the panel quotes is the one that was searched');
});

test('an address with no pin fails, and names the address as the reason', async () => {
  const { client } = clientWith(404, { error: { code: 'map_no_answer', message: 'No pin for "12 Foo Lane"' } });
  const geo = await client.geocode({ q: '12 Foo Lane' });
  assert.equal(geo.ok, false);
  assert.equal(geo.problem, 'No pin for "12 Foo Lane"');

  const route = await clientWith(404, { error: { code: 'map_no_answer', message: 'No route could be found' } });
  const trip = await route.client.route({ from: { lat: 1, lng: 2 }, to: { lat: 3, lng: 4 } });
  assert.equal(trip.ok, false);
  assert.equal(trip.problem, 'No route could be found', 'a two-point question can still be answered honestly');
});

test('a good answer is passed through untouched', async () => {
  const { client } = clientWith(200, { places: [{ label: 'UCT', lat: -33.9567, lng: 18.4675 }], provider: 'mapbox' });
  const out = await client.places({ q: 'UCT' });
  assert.equal(out.ok, true);
  assert.equal(out.provider, 'mapbox');
  assert.equal(out.places[0].label, 'UCT');
});
