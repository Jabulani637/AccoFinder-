'use strict';

const { Geo } = require('../core/Geo');
const { Upstream, REASONS } = require('../core/Upstream');

/**
 * GoogleProvider — the lane the brief names for property discovery and address search.
 *
 * It is dormant until `CF_GOOGLE_MAPS_API_KEY` exists; nothing about it is required to
 * run the platform, which is why the service can ship with Mapbox answering. When the
 * key does arrive, place discovery and address search move here automatically, because
 * MapsService prefers a configured discovery provider over a fallback.
 *
 * Google answers 200 with a `status` field for most failures, so a successful transport
 * is not a successful lookup — every method reads `status` before reading results.
 */
const CAPABILITIES = new Set(['geocode', 'reverse', 'autocomplete', 'places', 'route']);
const ROUTE_MODES = { walking: 'walking', driving: 'driving' };

class GoogleProvider {
  /** @param {{config, logger?: object}} deps */
  constructor({ config, logger = null }) {
    this.config = config;
    this.logger = logger;
    this.name = 'google';
    this.base = String(config.googleBaseUrl || 'https://maps.googleapis.com').replace(/\/+$/, '');
    this.key = config.googleKey || '';
  }

  get configured() { return Boolean(this.key); }

  supports(capability) { return CAPABILITIES.has(capability); }

  #get(pathname, params) {
    const url = `${this.base}${pathname}?${Upstream.query({ ...params, key: this.key })}`;
    return Upstream.json(url, { timeoutMs: this.config.upstreamTimeoutMs, logger: this.logger, name: this.name });
  }

  /** Google's own error string is the only useful sentence an operator can act on. */
  static statusFailure(json, what) {
    const status = String((json || {}).status || '');
    if (status === 'OK' || status === 'ZERO_RESULTS') return null;
    if (status === 'REQUEST_DENIED' || status === 'INVALID_REQUEST') {
      return { reason: REASONS.REFUSED, message: `Google refused this ${what} call (${status}: ${(json || {}).error_message || 'check CF_GOOGLE_MAPS_API_KEY and the enabled APIs'})` };
    }
    if (status === 'OVER_QUERY_LIMIT' || status === 'DYNAMIC_NOT_AVAILABLE') {
      return { reason: REASONS.REFUSED, message: `Google has no quota left for this ${what} call (${status})` };
    }
    return { reason: REASONS.BAD_ANSWER, message: `Google answered ${status || 'nothing'} for this ${what} call` };
  }

  async geocode({ query, near = null } = {}) {
    if (!this.configured) return this.#notConfigured();
    const text = String(query || '').trim();
    if (!text) return { placed: false, reason: REASONS.NO_QUERY, message: 'No address to look up', provider: this.name };
    const res = await this.#get('/maps/api/geocode/json', {
      address: text,
      region: this.config.focusCountry,
      ...(near ? { location: `${near.lat},${near.lng}` } : {}),
    });
    if (!res.ok) return { placed: false, reason: res.reason, message: res.message, provider: this.name };
    const bad = GoogleProvider.statusFailure(res.json, 'geocoding');
    if (bad) return { placed: false, ...bad, provider: this.name };
    const one = ((res.json || {}).results || [])[0];
    const point = Geo.coordinate(one && one.geometry && one.geometry.location.lat, one && one.geometry && one.geometry.location.lng);
    if (!point) return { placed: false, reason: REASONS.NO_ANSWER, message: `"${text}" is not on the map`, provider: this.name };
    return { placed: true, lat: point.lat, lng: point.lng, label: String(one.formatted_address || text), provider: this.name };
  }

  async reverse({ lat, lng }) {
    if (!this.configured) return this.#notConfigured();
    const point = Geo.coordinate(lat, lng);
    if (!point) return { placed: false, reason: REASONS.NO_QUERY, message: 'No coordinate to read', provider: this.name };
    const res = await this.#get('/maps/api/geocode/json', { latlng: `${point.lat},${point.lng}`, region: this.config.focusCountry });
    if (!res.ok) return { placed: false, reason: res.reason, message: res.message, provider: this.name };
    const bad = GoogleProvider.statusFailure(res.json, 'reverse geocoding');
    if (bad) return { placed: false, ...bad, provider: this.name };
    const one = ((res.json || {}).results || [])[0];
    if (!one) return { placed: false, reason: REASONS.NO_ANSWER, message: 'Nothing is pinned at that point', provider: this.name };
    return { placed: true, lat: point.lat, lng: point.lng, label: String(one.formatted_address || ''), provider: this.name };
  }

  /**
   * Predictions carry no coordinate — the picked description goes through `geocode`,
   * which is one call per selection rather than one per keystroke.
   */
  async autocomplete({ query, limit = 5 } = {}) {
    if (!this.configured) return this.#listFailure(this.#notConfigured());
    const text = String(query || '').trim();
    if (!text) return { places: [], provider: this.name };
    const res = await this.#get('/maps/api/place/autocomplete/json', {
      input: text,
      components: `country:${this.config.focusCountry}`,
    });
    if (!res.ok) return this.#listFailure(res);
    const bad = GoogleProvider.statusFailure(res.json, 'address search');
    if (bad) return { places: [], ...bad, provider: this.name };
    const places = ((res.json || {}).predictions || [])
      .slice(0, Math.min(10, Math.max(1, Number(limit) || 5)))
      .map((p) => ({ label: String(p.description || '').trim(), lat: null, lng: null }))
      .filter((p) => p.label);
    return { places, provider: this.name };
  }

  async places({ query, near = null, limit = this.config.maxPlaces, radius_km = null } = {}) {
    if (!this.configured) return this.#listFailure(this.#notConfigured());
    const text = String(query || '').trim();
    if (!text) return { places: [], provider: this.name };
    const pathname = near ? '/maps/api/place/nearbysearch/json' : '/maps/api/place/textsearch/json';
    const metres = Math.min(50000, Math.max(200, Math.round((Number(radius_km) || 8) * 1000)));
    const res = await this.#get(pathname, near
      ? { location: `${near.lat},${near.lng}`, radius: metres, keyword: text }
      : { query: text, region: this.config.focusCountry });
    if (!res.ok) return this.#listFailure(res);
    const bad = GoogleProvider.statusFailure(res.json, 'place search');
    if (bad) return { places: [], ...bad, provider: this.name };
    const places = ((res.json || {}).results || [])
      .map((r) => {
        const point = Geo.coordinate(r.geometry && r.geometry.location.lat, r.geometry && r.geometry.location.lng);
        if (!point) return null;
        const types = Array.isArray(r.types) ? r.types : [];
        return {
          label: String(r.name || '').trim() || 'Unnamed place',
          lat: point.lat,
          lng: point.lng,
          kind: types.find((t) => t !== 'point_of_interest') || '',
        };
      })
      .filter(Boolean)
      .slice(0, Math.max(1, Number(limit) || 5));
    return { places, provider: this.name };
  }

  async route({ from, to, mode = 'driving' }) {
    if (!this.configured) return this.#notConfigured();
    const verb = ROUTE_MODES[mode] || ROUTE_MODES.driving;
    const a = Geo.coordinate(from && from.lat, from && from.lng);
    const b = Geo.coordinate(to && to.lat, to && to.lng);
    if (!a || !b) return { ok: false, reason: REASONS.NO_QUERY, message: 'Route needs a start and an end', provider: this.name };
    const res = await this.#get('/maps/api/directions/json', {
      origin: `${a.lat},${a.lng}`,
      destination: `${b.lat},${b.lng}`,
      mode: verb,
    });
    if (!res.ok) return { ok: false, reason: res.reason, message: res.message, provider: this.name };
    const bad = GoogleProvider.statusFailure(res.json, 'routing');
    if (bad) return { ok: false, ...bad, provider: this.name };
    const leg = ((((res.json || {}).routes || [])[0] || {}).legs || [])[0];
    if (!leg) return { ok: false, reason: REASONS.NO_ANSWER, message: `${this.name} found no ${verb} route`, provider: this.name };
    return {
      ok: true,
      mode: verb,
      km: GoogleProvider.roundKm((leg.distance || {}).value),
      minutes: Math.max(1, Math.round(Number((leg.duration || {}).value || 0) / 60)),
      geometry: Geo.lineGeometry(Geo.polylineDecode((((res.json.routes[0] || {}).overview_polyline) || {}).points)),
      provider: this.name,
    };
  }

  static roundKm(metres) {
    const n = Number(metres);
    return Number.isFinite(n) ? Math.round((n / 1000) * 100) / 100 : 0;
  }

  #notConfigured() {
    return { placed: false, ok: false, reason: REASONS.NOT_CONFIGURED, message: 'CF_GOOGLE_MAPS_API_KEY is not set', provider: this.name };
  }

  #listFailure(failure) {
    return { places: [], reason: failure.reason, message: failure.message, provider: this.name };
  }
}

module.exports = { GoogleProvider };
