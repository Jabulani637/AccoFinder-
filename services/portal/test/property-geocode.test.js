'use strict';

/**
 * L3's `Use this address` (design package 2-screens/02 §L3, 3-states/01 §Error — geocode).
 *
 * The lookup talks to an outside service, so every case here is proven against a local stand-in for
 * `fetch` rather than the public geocoder: what is under test is this module's own decisions — the
 * request it builds, the coordinates it accepts, and the failure it turns into a sentence instead of
 * an exception. Which address the real service returns for 14 Klipfontein Road is not a fact about
 * this codebase.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { PropertyGeocode } = require('../src/core/PropertyGeocode');
const { PropertyController } = require('../src/controllers/PropertyController');
const { HttpError } = require('../src/core/HttpError');

const LANDLORD = '3';

const realFetch = globalThis.fetch;
test.after(() => { globalThis.fetch = realFetch; });

function cfg(overrides = {}) {
  return {
    geocode: {
      url: 'https://geocoder.test/search',
      userAgent: 'AccoFinder-portal/1.0 (landlord address lookup)',
      timeoutMs: 4000,
      ...overrides,
    },
  };
}

/** Records the request and answers with whatever the case needs. */
function standIn(handler) {
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), init });
    return handler(url, init);
  };
  return seen;
}

const ok = (body) => async () => ({ ok: true, status: 200, json: async () => body });

const ADDRESS = {
  name: 'Klipfontein Court', address: '14 Klipfontein Road', suburb: 'Glenhaven',
  city: 'Cape Town', postal_code: '7700', kind: 'block_of_flats', notes: '',
};

test('the query is the address the landlord typed, and blank parts leave no stray commas', () => {
  assert.equal(PropertyGeocode.query(ADDRESS), '14 Klipfontein Road, Glenhaven, Cape Town, 7700');
  assert.equal(PropertyGeocode.query({ address: '  7 Kotze Street ', city: '  ', suburb: '' }), '7 Kotze Street');
});

test('a placed address becomes two numbers and the label it was answered with', async () => {
  const seen = standIn(ok([{ lat: '-33.92488', lon: '18.42406', display_name: '14 Klipfontein Road, Cape Town' }]));
  const out = await new PropertyGeocode(cfg()).locate(ADDRESS);
  assert.equal(out.placed, true);
  assert.equal(out.lat, -33.92488);
  assert.equal(out.lng, 18.42406, 'the geocoder spells it lon; the column is lng and the mapping is here');
  assert.match(out.message, /^Pinned from/);
  const url = new URL(seen[0].url);
  assert.equal(url.searchParams.get('format'), 'jsonv2');
  assert.equal(url.searchParams.get('q'), '14 Klipfontein Road, Glenhaven, Cape Town, 7700');
  assert.equal(url.searchParams.get('limit'), '1');
  assert.equal(seen[0].init.headers['user-agent'], 'AccoFinder-portal/1.0 (landlord address lookup)');
});

test('no geocoder configured is said plainly, and nothing is dialled', async () => {
  const seen = standIn(async () => { throw new Error('must not be called'); });
  const out = await new PropertyGeocode(cfg({ url: '' })).locate(ADDRESS);
  assert.equal(seen.length, 0);
  assert.equal(out.placed, false);
  assert.equal(out.reason, 'not_configured');
  assert.match(out.message, /CF_GEOCODE_URL is empty/);
  assert.match(out.message, /You can save anyway/);
});

test('an addressless card is refused before the network, naming that one cause', async () => {
  const out = await new PropertyGeocode(cfg()).locate({ address: '', city: '' });
  assert.equal(out.placed, false);
  assert.equal(out.reason, 'no_address');
});

test('a lookup that answers nothing keeps the pin empty and quotes what was searched', async () => {
  standIn(ok([]));
  const out = await new PropertyGeocode(cfg()).locate(ADDRESS);
  assert.equal(out.placed, false);
  assert.equal(out.reason, 'no_answer');
  assert.match(out.message, /Nothing was found at “14 Klipfontein Road, Glenhaven, Cape Town, 7700”/);
});

test('a refused request says the status it was answered with', async () => {
  standIn(async () => ({ ok: false, status: 403, text: async () => 'blocked' }));
  const out = await new PropertyGeocode(cfg()).locate(ADDRESS);
  assert.equal(out.reason, 'refused');
  assert.match(out.message, /answered 403/);
});

test('an unreachable geocoder names the transport failure, not a mystery', async () => {
  standIn(async () => { throw new Error('ECONNREFUSED 127.0.0.1'); });
  const out = await new PropertyGeocode(cfg()).locate(ADDRESS);
  assert.equal(out.reason, 'unreachable');
  assert.match(out.message, /ECONNREFUSED/);
});

test('a geocoder that never answers is a timeout at its own configured budget', async () => {
  standIn((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const err = new Error('This operation was aborted');
      err.name = 'AbortError';
      reject(err);
    });
  }));
  const out = await new PropertyGeocode(cfg({ timeoutMs: 25 })).locate(ADDRESS);
  assert.equal(out.reason, 'timeout');
  assert.match(out.message, /did not answer within 25 ms/, 'a sub-second budget is not shown as “0 s”');
});

test('coordinates that are not coordinates are refused rather than stored', async () => {
  standIn(ok([{ lat: 'not-a-number', lon: '18.4' }]));
  const out = await new PropertyGeocode(cfg()).locate(ADDRESS);
  assert.equal(out.placed, false);
  assert.equal(out.reason, 'bad_answer');

  standIn(ok([{ lat: '91', lon: '18.4' }]));
  assert.equal((await new PropertyGeocode(cfg()).locate(ADDRESS)).reason, 'bad_answer',
    'a latitude past the pole is not a place');
});

// ---- the controller: a lookup that writes nothing, and a pin a failed lookup cannot clear --------

function card(deps) {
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
  const writes = [];
  const controller = new PropertyController({
    propertyService: {
      async find(landlordId, id) {
        if (String(id) === '999999') throw HttpError.notFound('You have no property with that id');
        return { id: String(id), name: 'Klipfontein Court', lat: -33.9, lng: 18.4 };
      },
      async overview() { return { options: [{ city: 'Cape Town' }] }; },
      async create() { writes.push('create'); throw new Error('must not run'); },
      async update() { writes.push('update'); throw new Error('must not run'); },
    },
    // The card now offers a map, so its controller reads the public token the way Config would.
    config: { mapbox: { forBrowser: false, accessToken: '', style: 'mapbox://styles/mapbox/outdoors-v12' } },
    ...deps,
  });
  return { req, res, out, controller, writes };
}

const located = (outcome) => ({ async locate() { return outcome; } });

test('a phone asks for a pin and gets one, and no building row is written', async () => {
  const lane = card({ geocoder: located({ placed: true, lat: -33.92, lng: 18.42, label: '14 Klipfontein Road', message: 'Pinned.' }) });
  lane.req.isApi = true;
  lane.req.body = ADDRESS;
  await lane.controller.geocode(lane.req, lane.res);
  assert.deepEqual(lane.writes, [], 'Use this address looks, it does not save');
  assert.equal(lane.out.json.placed, true);
  assert.equal(lane.out.json.lat, -33.92);
  assert.equal(lane.out.json.label, '14 Klipfontein Road');
});

test('a browser retry keeps every field that was typed and shows the answer beside the pin', async () => {
  const lane = card({ geocoder: located({ placed: true, lat: -33.92, lng: 18.42, label: 'x', message: 'Pinned from “x”.' }) });
  lane.req.body = ADDRESS;
  await lane.controller.geocode(lane.req, lane.res);
  assert.equal(lane.out.status, null, 'this is the card, not an error page');
  assert.equal(lane.out.rendered.view, 'property-form');
  assert.equal(lane.out.rendered.locals.values.name, 'Klipfontein Court', 'the typed name survived the lookup');
  assert.equal(lane.out.rendered.locals.values.lat, -33.92);
  assert.equal(lane.out.rendered.locals.pinNote.ok, true);
  assert.equal(lane.out.rendered.locals.formAction, '/properties', 'the retry still saves as a new building');
});

test('a failed lookup on a pinned building leaves that building’s pin alone', async () => {
  const lane = card({ geocoder: located({ placed: false, reason: 'no_answer', message: 'Nothing was found. You can save anyway.' }) });
  lane.req.params = { id: '1' };
  // Exactly what the card posts: the stored pin in the two hidden fields, plus the typed address.
  lane.req.body = { ...ADDRESS, lat: '-33.9', lng: '18.4' };
  await lane.controller.geocode(lane.req, lane.res);
  assert.equal(lane.out.rendered.locals.values.lat, -33.9, 'a lookup that found nothing cannot wipe a pin');
  assert.equal(lane.out.rendered.locals.values.lng, 18.4);
  assert.equal(lane.out.rendered.locals.pinNote.ok, false);
  assert.equal(lane.out.rendered.locals.formAction, '/properties/1/save', 'the retry still saves the same building');
});

test('a lookup is not refused for a name the landlord has not typed yet', async () => {
  const lane = card({ geocoder: located({ placed: false, reason: 'no_answer', message: 'no' }) });
  lane.req.body = { address: '14 Klipfontein Road', city: 'Cape Town' };
  await lane.controller.geocode(lane.req, lane.res);
  assert.equal(lane.out.rendered.locals.errors.name, undefined);
});

test('an address below the portal’s floor is refused on that one field, same as a save', async () => {
  const lane = card({ geocoder: located({ placed: true, lat: 1, lng: 1, message: 'no' }) });
  lane.req.body = { ...ADDRESS, address: '7' };
  await assert.rejects(
    () => { lane.req.isApi = true; return lane.controller.geocode(lane.req, lane.res); },
    (err) => err.status === 422 && err.details.address && !err.details.name,
  );
});

test('a building that is not yours does not get looked up for you', async () => {
  const lane = card({ geocoder: located({ placed: true, lat: 1, lng: 1, message: 'no' }) });
  lane.req.isApi = true;
  lane.req.params = { id: '999999' };
  lane.req.body = ADDRESS;
  await assert.rejects(() => lane.controller.geocode(lane.req, lane.res), (err) => err.status === 404);
});
