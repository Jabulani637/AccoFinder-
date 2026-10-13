'use strict';

/**
 * Placing a pin on L3 (brief: "the landlord will create a listing, geocoding connects the
 * address to latitude and longitude").
 *
 * Three things are under test and none of them is a real map: which lookup answers first,
 * what happens when the map service is not there, and what a landlord's browser is allowed
 * to see. The vendor's own answers are not facts about this codebase, so every case uses a
 * stand-in.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { MapsClient } = require('../src/core/MapsClient');
const { PropertyGeocode } = require('../src/core/PropertyGeocode');
const { PropertyController } = require('../src/controllers/PropertyController');

const ADDRESS = { address: '14 Klipfontein Road', suburb: 'Observatory', city: 'Cape Town', postal_code: '7925' };

function cfg(overrides = {}) {
  return {
    internalSecret: 'token-for-test',
    geocode: { url: 'https://geocoder.test/search', userAgent: 'AccoFinder/1.0', timeoutMs: 4000, ...(overrides.geocode || {}) },
    maps: { internalUrl: overrides.mapsUrl === undefined ? 'http://maps.internal.test' : overrides.mapsUrl, timeoutMs: 5000 },
  };
}

/** A map service stand-in that records the route and headers and answers however the case says. */
function mapsStandIn(answer) {
  const seen = [];
  const http = {
    request: async (route, opts) => {
      seen.push({ route, headers: opts.headers });
      return typeof answer === 'function' ? answer(route) : answer;
    },
  };
  return { seen, client: new MapsClient({ config: cfg(), http, logger: null }) };
}

const json = (status, data) => ({ status, ok: status >= 200 && status < 300, data });

/* ---------- which lookup answers ---------- */

test('the map service places the pin, and the free geocoder is never dialled', async () => {
  const asked = [];
  globalThis.fetch = async () => { asked.push('nominatim'); throw new Error('the fallback must not run'); };
  const maps = mapsStandIn(json(200, { placed: true, lat: -33.9245, lng: 18.4702, label: '14 Klipfontein Road, Observatory', provider: 'mapbox' }));
  const geo = new PropertyGeocode(cfg(), { maps: maps.client });

  const out = await geo.locate(ADDRESS);
  assert.equal(out.placed, true);
  assert.equal(out.lat, -33.9245);
  assert.match(out.message, /Pinned from “14 Klipfontein Road/, 'the landlord is told which address was pinned');
  assert.deepEqual(asked, [], 'and the second lookup was not asked the same question');
  assert.equal(maps.seen[0].route, '/api/geocode?query=14+Klipfontein+Road%2C+Observatory%2C+Cape+Town%2C+7925');
  assert.equal(maps.seen[0].headers['x-internal-token'], 'token-for-test', 'over the internal token, never from a browser');
});

test('“no such place” from the map service is the answer, not a reason to ask twice', async () => {
  const asked = [];
  globalThis.fetch = async () => { asked.push('nominatim'); throw new Error('a second vendor call costs money and gives the same nothing'); };
  const maps = mapsStandIn(json(404, { placed: false, error: { code: 'map_no_answer', message: 'Nothing was found at that address' } }));
  const out = await new PropertyGeocode(cfg(), { maps: maps.client }).locate(ADDRESS);
  assert.equal(out.placed, false);
  assert.equal(out.reason, 'no_answer');
  assert.match(out.message, /Nothing was found at that address/);
  assert.match(out.message, /save anyway/, 'and the save is still on the table with an empty pin');
  assert.deepEqual(asked, []);
});

test('a map service that is down falls back to the address lookup the build always had', async () => {
  const rows = [{ lat: '-33.9245', lon: '18.4702', display_name: '14 Klipfontein Road, Observatory' }];
  globalThis.fetch = async (url) => {
    assert.match(String(url), /geocoder\.test/, 'the fallback is the direct lookup');
    return { ok: true, status: 200, json: async () => rows };
  };
  const maps = mapsStandIn(json(503, { error: { message: 'no vendor configured' } }));
  const out = await new PropertyGeocode(cfg(), { maps: maps.client }).locate(ADDRESS);
  assert.equal(out.placed, true, 'the landlord still gets a pin');
  assert.equal(out.lat, -33.9245);
});

test('a build with no map service at all just uses the old path', async () => {
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    json: async () => [{ lat: '-33.92', lon: '18.47', display_name: 'Observatory' }],
  });
  const maps = new MapsClient({ config: cfg({ mapsUrl: '' }), http: { request: async () => { throw new Error('must not be reached'); } }, logger: null });
  assert.equal(maps.enabled, false);
  const out = await new PropertyGeocode(cfg(), { maps }).locate(ADDRESS);
  assert.equal(out.placed, true);
});

test('the map client never lets a failure reach the form', async () => {
  const broken = new MapsClient({
    config: cfg(),
    logger: null,
    http: { request: async () => { throw new Error('connect ECONNREFUSED'); } },
  });
  assert.equal(await broken.geocode('anywhere'), null);
  assert.equal(await broken.places('anywhere'), null);
});

/* ---------- what a browser may ask for ---------- */

function jsonRes() {
  const out = { status: 200, body: null };
  const res = {
    json(payload, code) { out.body = payload; if (code) out.status = code; return res; },
    status(code) { out.status = code; return res; },
  };
  return { res, out };
}

async function search(query, maps) {
  const controller = new PropertyController({ config: cfg(), maps });
  const { res, out } = jsonRes();
  await controller.addressSearch({ query: { q: query } }, res);
  return out;
}

test('a two-letter hunt for a place is refused before a vendor is asked', async () => {
  const err = await search('ct', mapsStandIn(json(200, { places: [] })).client).catch((e) => e);
  assert.equal(err.status, 422);
  assert.match(err.message, /three letters/);
});

test('a place list is trimmed before a page prints it', async () => {
  const maps = mapsStandIn(json(200, {
    places: [
      { label: 'L'.repeat(400), kind: 'k'.repeat(90), lat: -33.92, lng: 18.47 },
      { label: 'Nowhere', kind: 'suburb' },
      { label: 'Seven places', kind: 'x', lat: 1, lng: 2 },
    ],
  })).client;
  const out = await search('klipfontein', maps);
  assert.equal(out.body.places.length, 2, 'a place without usable coordinates is not a place to pin');
  assert.equal(out.body.places[0].label.length, 160);
  assert.equal(out.body.places[0].kind.length, 40);
});

test('a dead map service says so, and says the button that still works', async () => {
  const err = await search('klipfontein', mapsStandIn(null).client).catch((e) => e);
  assert.equal(err.status, 502);
  assert.match(err.message, /Use this address/, 'one cause, and the path that is still open');
});
