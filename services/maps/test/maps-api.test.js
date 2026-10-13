'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');

const Config = require('../src/core/Config');
const Logger = require('../src/core/Logger');
const { MapsApp } = require('../src/MapsApp');
const { json, noAnswer, installFetch, mapboxFeature } = require('../testing/stubs');

/**
 * The HTTP surface, tested over a real socket. services/web and services/portal call
 * this API; a shape that only works in-process is not the shape they will get.
 *
 * Node's http client is used on purpose: the vendor stand-in owns global fetch, so a
 * fetch-based client would record its own requests as map lookups.
 */
function call(port, method, path, { token = 'test-secret', body = null, query = '' } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: `${path}${query}`,
      method,
      headers: {
        'x-internal-token': token,
        ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { parsed = { raw: text }; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * An empty service root: Config would otherwise read services/maps/.env, which on a
 * developer machine holds a real token, and a test that spends it is a test that bills.
 */
const EMPTY_ROOT = path.join(__dirname, '..', 'testing', 'empty-service-root');
fs.mkdirSync(EMPTY_ROOT, { recursive: true });

function configFor(env) {
  const saved = {};
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  const config = new Config(EMPTY_ROOT);
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return config;
}

async function start(reply) {
  const config = configFor({
    CF_ENV: 'development',
    CF_PORT: '0',
    CF_HOST: '127.0.0.1',
    CF_INTERNAL_SECRET: 'test-secret',
    CF_MAPBOX_ACCESS_TOKEN: 'pk.test',
    CF_GOOGLE_MAPS_API_KEY: '',
    CF_MAPS_TIMEOUT_MS: '3000',
    CF_MAPS_CACHE_TTL_MS: '60000',
    CF_LOG_LEVEL: 'error',
  });
  const double = installFetch(reply);
  const app = new MapsApp({ config, logger: new Logger({ service: 'maps:test', silent: true }) });
  const server = await app.listen();
  return { app, port: server.address().port, double };
}

test('health is open, but every map question needs the internal token', async () => {
  const { app, port, double } = await start(() => json({ features: [mapboxFeature('Somewhere', 18.47, -33.99)] }));
  try {
    const health = await call(port, 'GET', '/api/health', { token: '' });
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.deepEqual(health.body.capabilities.geocode, ['mapbox', 'nominatim'], 'the whole lane, in the order it will be tried');
    assert.equal(health.body.mapbox, true, 'a boolean, never the token');
    assert.equal(JSON.stringify(health.body).includes('pk.test'), false, 'no credential leaves this service');

    const noToken = await call(port, 'POST', '/api/geocode', { token: '', body: { address: '12 Klfontein Road' } });
    assert.equal(noToken.status, 403);
    assert.equal(noToken.body.error.code, 'bad_internal_token');
    assert.equal(double.calls.length, 0, 'a refused caller must not spend vendor quota');

    const wrongToken = await call(port, 'POST', '/api/geocode', { token: 'not-it', body: { address: '12 Klfontein Road' } });
    assert.equal(wrongToken.status, 403);
  } finally {
    await app.close();
    double.restore();
  }
});

test('a landlord POSTs an address and gets a pin back', async () => {
  const { app, port, double } = await start(() => json({ features: [mapboxFeature('12 Klfontein Road, Rondebosch', 18.4702, -33.9921)] }));
  try {
    const out = await call(port, 'POST', '/api/geocode', { body: { address: '12 Klfontein Road', suburb: 'Rondebosch', city: 'Cape Town', postal_code: '7700' } });
    assert.equal(out.status, 200);
    assert.equal(out.body.placed, true);
    assert.equal(out.body.lat, -33.9921);
    assert.equal(out.body.lng, 18.4702);
    assert.equal(out.body.provider, 'mapbox');
    assert.match(out.body.label, /Rondebosch/);
  } finally {
    await app.close();
    double.restore();
  }
});

test('the three kinds of failure answer with three different statuses', async () => {
  
  const { app, port, double } = await start((url, attempt) => {
    if (attempt === 1) return noAnswer();
    return json([]);
  });
  try {
    const nothingTyped = await call(port, 'POST', '/api/geocode', { body: {} });
    assert.equal(nothingTyped.status, 422, 'the caller sent nothing usable');
    assert.equal(nothingTyped.body.error.code, 'map_no_address');

    const notOnTheMap = await call(port, 'POST', '/api/geocode', { body: { address: 'Zxqw Street, Nowhere' } });
    assert.equal(notOnTheMap.status, 404, 'the map works, this address is simply not on it');
    assert.equal(notOnTheMap.body.error.code, 'map_no_answer');
  } finally {
    await app.close();
    double.restore();
  }

  const { app: down, port: downPort, double: downDouble } = await start(() => new Error('socket hang up'));
  try {
    const unreachable = await call(downPort, 'POST', '/api/geocode', { body: { address: '12 Klfontein Road' } });
    assert.equal(unreachable.status, 503, 'a vendor nobody can reach is the third fix');
    assert.equal(unreachable.body.error.code, 'map_unreachable');
    assert.match(unreachable.body.error.message, /could not be reached/);
  } finally {
    await down.close();
    downDouble.restore();
  }
});

test('a body that is not a JSON object is refused before any vendor is asked', async () => {
  const { app, port, double } = await start(() => noAnswer());
  try {
    const broken = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port, path: '/api/geocode', method: 'POST',
        headers: { 'x-internal-token': 'test-secret', 'content-type': 'application/json' },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }));
      });
      req.on('error', reject);
      req.end('{oops');
    });
    assert.equal(broken.status, 400);
    assert.equal(broken.body.error.code, 'bad_request');
    assert.equal(double.calls.length, 0);
  } finally {
    await app.close();
    double.restore();
  }
});

test('the seeker-facing endpoints answer as one shape each', async () => {
  const { app, port, double } = await start((url) => {
    const params = new URL(url).searchParams;
    if (url.includes('/autocomplete')) return json({ features: [mapboxFeature('UCT Rondebosch, Cape Town', 18.4770, -33.9574)] });
    if (params.get('q') === 'university') return json({ features: [mapboxFeature('UCT Rondebosch', 18.4770, -33.9574)] });
    if (params.get('q') === 'Spar') return json({ features: [mapboxFeature('Spar Rondebosch', 18.4725, -33.9890)] });
    if (url.includes('/directions/')) return json({ code: 'Ok', routes: [{ distance: 1200, duration: 900, geometry: { type: 'LineString', coordinates: [[18.4702, -33.9921], [18.4770, -33.9574]] } }] });
    return noAnswer();
  });
  try {
    const typed = await call(port, 'GET', '/api/places/autocomplete', { query: '?q=UCT%20Ronde' });
    assert.equal(typed.status, 200);
    assert.equal(Array.isArray(typed.body.places), true);

    const found = await call(port, 'GET', '/api/places/search', { query: '?q=Spar&near_lat=-33.9921&near_lng=18.4702&radius_km=5' });
    assert.equal(found.status, 200);
    assert.equal(found.body.places[0].label, 'Spar Rondebosch');
    assert.ok(found.body.places[0].km < 5, 'a proximate search says how far it is, not just that it exists');
    assert.deepEqual(found.body.centre, { lat: -33.9921, lng: 18.4702 });

    const nearby = await call(port, 'GET', '/api/places/nearby', { query: '?lat=-33.9921&lng=18.4702&buckets=university&radius_km=8' });
    assert.equal(nearby.status, 200);
    assert.equal(nearby.body.nearby[0].bucket, 'university');
    assert.equal(nearby.body.nearby[0].places[0].label, 'UCT Rondebosch');

    const route = await call(port, 'POST', '/api/route', { body: { from: { lat: -33.9921, lng: 18.4702 }, to: { lat: -33.9574, lng: 18.4770 }, modes: 'walking' } });
    assert.equal(route.status, 200);
    assert.equal(route.body.routes.walking.km, 1.2);
    assert.equal(route.body.routes.walking.minutes, 15);
    assert.deepEqual(route.body.routes.walking.geometry.coordinates[0], [18.4702, -33.9921]);
  } finally {
    await app.close();
    double.restore();
  }
});

test('a route nobody can find is a 404 with one sentence, not an empty polyline', async () => {
  const { app, port, double } = await start(() => json({ code: 'Ok', routes: [] }));
  try {
    const out = await call(port, 'GET', '/api/route', { query: '?from_lat=-33.99&from_lng=18.47&to_lat=-33.95&to_lng=18.48&modes=walking' });
    assert.equal(out.status, 404);
    assert.equal(out.body.error.code, 'map_no_answer');
    assert.match(out.body.error.message, /route/i);
  } finally {
    await app.close();
    double.restore();
  }
});

test('an unknown path is a 404 that names the path', async () => {
  const { app, port, double } = await start(() => noAnswer());
  try {
    const out = await call(port, 'GET', '/api/maps/route');
    assert.equal(out.status, 404);
    assert.match(out.body.error.message, /\/api\/maps\/route/);
  } finally {
    await app.close();
    double.restore();
  }
});
