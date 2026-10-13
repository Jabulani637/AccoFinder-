'use strict';

/**
 * Test doubles for the map service.
 *
 * Nothing in this repo's tests may reach a map vendor: the answers are scripted here,
 * and the recorded request list is how a test proves which vendor was asked, in what
 * order, with what query. Same stand-in shape services/portal uses for its geocoder.
 */
const realFetch = globalThis.fetch;

function cfg(overrides = {}) {
  const base = {
    service: 'maps',
    env: 'development',
    isProd: false,
    port: 3600,
    host: '127.0.0.1',
    internalSecret: 'test-secret',
    mapboxToken: '',
    googleKey: '',
    providerPreference: 'auto',
    focusCountry: 'za',
    nominatimSearchUrl: 'https://nominatim.openstreetmap.org/search',
    nominatimOrigin: 'https://nominatim.openstreetmap.org',
    nominatimUserAgent: 'accofinder-test/1.0',
    upstreamTimeoutMs: 3000,
    cacheTtlMs: 60000,
    cacheMaxEntries: 20,
    maxPlaces: 8,
    mapboxBaseUrl: 'https://api.mapbox.com',
    googleBaseUrl: 'https://maps.googleapis.com',
    logLevel: 'error',
  };
  return { ...base, ...overrides };
}

/** A vendor that answered. */
function json(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return body; } };
}

/** The vendor reached its API, understood the call, and has no answer for it. */
function noAnswer(vendor = 'mapbox') {
  return vendor === 'nominatim' ? json([]) : json({ features: [] });
}

/**
 * @param {(url: string, attempt: number) => object} reply  a response, or an Error to fake an outage
 * @returns {{calls: Array<{url:string, headers:object, attempt:number}>, restore: () => void}}
 */
function installFetch(reply) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const recorded = { url: String(url), headers: opts.headers || {}, attempt: calls.length + 1 };
    calls.push(recorded);
    const out = reply(recorded.url, recorded.attempt, recorded);
    // Throwing here is how a test fakes an outage: Upstream catches it and turns it into
    // a reason, exactly as it would for a socket that never opened.
    if (out instanceof Error) throw out;
    return out;
  };
  return { calls, restore: () => { globalThis.fetch = realFetch; } };
}

/**
 * A Mapbox Search API v6 feature, copied from a live response: the coordinate is in
 * BOTH `geometry.coordinates` and `properties.coordinates`, as [lng, lat].
 */
function mapboxFeature(label, lng, lat) {
  return {
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [lng, lat] },
    properties: {
      mapbox_id: 'dXJuOm1ieHBsYzpBdStzL2c',
      feature_type: 'address',
      name: label,
      full_address: label,
      coordinates: { longitude: lng, latitude: lat },
    },
  };
}

/** A point of interest: the panel should show "UCT Rondebosch", not its postal address. */
function mapboxPoiFeature(name, fullAddress, lng, lat) {
  const feature = mapboxFeature(fullAddress, lng, lat);
  feature.properties.feature_type = 'poi';
  feature.properties.name = name;
  return feature;
}

/** The older shape the same API has answered in — the parser has to keep reading it. */
function mapboxLegacyFeature(label, lng, lat) {
  return { properties: { name: label, geography: { type: 'Point', center: [lng, lat] } } };
}

/** How a test measures a feature it handed the provider, without depending on the parser. */
function centerOf(feature) {
  const [lng, lat] = feature.geometry.coordinates;
  return { lat, lng };
}

/**
 * Nominatim row — note `lon`, which is the reason Geo.coordinate exists. `extra` carries
 * what jsonv2 only adds for a real place: the name it is known by and its OSM type.
 */
function nominatimRow(label, lat, lon, extra = {}) {
  return { lat: String(lat), lon: String(lon), display_name: label, ...extra };
}

module.exports = { cfg, json, noAnswer, installFetch, mapboxFeature, mapboxPoiFeature, mapboxLegacyFeature, centerOf, nominatimRow };
