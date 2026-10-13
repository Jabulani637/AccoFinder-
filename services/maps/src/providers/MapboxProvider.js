'use strict';

const { Geo } = require('../core/Geo');
const { Upstream, REASONS } = require('../core/Upstream');

/**
 * MapboxProvider — the vendor the brief names for the map the seeker looks at.
 *
 * One token covers all of it here: the Search API answers geocoding, reverse
 * geocoding, autocomplete and place-by-proximity, and the Directions API answers
 * walking and driving routes. That is why this service can ship before a Google key
 * exists — although on a token whose POI layer is empty, place-by-proximity correctly
 * returns nothing and the open-data map answers that bucket instead.
 *
 * The Search API has shipped two response shapes, so reading a feature tolerates
 * `geography.center`, `geography.coordinates` and the older `center` — a coordinate
 * that is merely late to the party should not blank a map.
 */
const CAPABILITIES = new Set(['geocode', 'reverse', 'autocomplete', 'places', 'route']);
const ROUTE_MODES = { walking: 'walking', driving: 'driving' };

class MapboxProvider {
  /** @param {{config, logger?: object}} deps */
  constructor({ config, logger = null }) {
    this.config = config;
    this.logger = logger;
    this.name = 'mapbox';
    this.base = String(config.mapboxBaseUrl || 'https://api.mapbox.com').replace(/\/+$/, '');
    this.token = config.mapboxToken || '';
  }

  get configured() { return Boolean(this.token); }

  supports(capability) { return CAPABILITIES.has(capability); }

  #get(pathname, params) {
    const url = `${this.base}${pathname}?${Upstream.query({ ...params, access_token: this.token })}`;
    return Upstream.json(url, { timeoutMs: this.config.upstreamTimeoutMs, logger: this.logger, name: this.name });
  }

  /**
   * The Search API has answered this in three shapes: `properties.coordinates`, a
   * GeoJSON `geometry.coordinates`, and an older `properties.geography.center`. Each
   * is a [lng, lat] pair or an explicit lat/lng object. Reading only one of them turns
   * every lookup into "no answer" and quietly drops the lane to the next vendor — which
   * is exactly what a live probe of this token showed before it was fixed.
   * @returns {{lat:number,lng:number}|null}
   */
  static center(feature) {
    if (!feature) return null;
    const props = feature.properties || {};
    if (props.coordinates && props.coordinates.longitude !== undefined) {
      const point = Geo.coordinate(props.coordinates.latitude, props.coordinates.longitude);
      if (point) return point;
    }
    const geography = props.geography || {};
    const lists = [
      (feature.geometry || {}).coordinates,
      geography.center,
      geography.coordinates,
      feature.center,
    ];
    for (const raw of lists) {
      if (Array.isArray(raw) && raw.length >= 2) {
        const point = Geo.coordinate(raw[1], raw[0]);
        if (point) return point;
      }
    }
    if (geography.latitude !== undefined && geography.longitude !== undefined) {
      return Geo.coordinate(geography.latitude, geography.longitude);
    }
    return null;
  }

  /** A place wants its name; an address wants enough of it to confirm you found the right one. */
  static label(feature) {
    const props = (feature && feature.properties) || {};
    const named = String(props.name_preferred || props.name || '').trim();
    const address = String(props.full_address || '').trim();
    if (props.feature_type === 'poi' && named) return named;
    return address || named
      || (Array.isArray(props.matching_text) ? props.matching_text.join('') : '')
      || String(props.text || '').trim();
  }

  /** @returns {Promise<object>} {placed, lat, lng, label} or {placed:false, reason, message} */
  async geocode({ query, near = null } = {}) {
    const text = String(query || '').trim();
    if (!this.configured) return this.#notConfigured();
    if (!text) return { placed: false, reason: REASONS.NO_QUERY, message: 'No address to look up', provider: this.name };
    const res = await this.#get('/search/geocode/v6/forward', {
      q: text,
      limit: 1,
      country: this.config.focusCountry,
      ...(near ? { proximity: `${near.lng},${near.lat}` } : {}),
    });
    if (!res.ok) return { placed: false, reason: res.reason, message: res.message, provider: this.name };
    return this.#firstFeature(res.json, text);
  }

  async reverse({ lat, lng }) {
    if (!this.configured) return this.#notConfigured();
    const point = Geo.coordinate(lat, lng);
    if (!point) return { placed: false, reason: REASONS.NO_QUERY, message: 'No coordinate to read', provider: this.name };
    const res = await this.#get('/search/geocode/v6/reverse', { longitude: point.lng, latitude: point.lat, limit: 1 });
    if (!res.ok) return { placed: false, reason: res.reason, message: res.message, provider: this.name };
    return this.#firstFeature(res.json, '');
  }

  async autocomplete({ query, near = null, limit = 5 }) {
    if (!this.configured) return this.#listFailure(this.#notConfigured());
    const text = String(query || '').trim();
    if (!text) return { places: [], provider: this.name };
    const res = await this.#get('/search/geocode/v6/autocomplete', {
      q: text,
      limit: Math.min(10, Math.max(1, Number(limit) || 5)),
      country: this.config.focusCountry,
      ...(near ? { proximity: `${near.lng},${near.lat}` } : {}),
    });
    if (!res.ok) return this.#listFailure(res);
    return { places: MapboxProvider.features(res.json, this.config.maxPlaces), provider: this.name };
  }

  /**
   * Place discovery by proximity: the closest answers to "university" around a pin.
   *
   * Deliberately not the geocoder. Asked for a "train station", `/geocode/v6/forward`
   * answers with Station Road — a street named after a station that is not nearby — and
   * because that is a usable answer, the lane would stop there and the panel would lie.
   * The searchbox endpoint with `types=poi` asks for places rather than addresses, so a
   * street comes back as nothing and the question falls through to the open-data map,
   * which does know where the stations are.
   */
  async places({ query, near = null, limit = this.config.maxPlaces } = {}) {
    if (!this.configured) return this.#listFailure(this.#notConfigured());
    const text = String(query || '').trim();
    if (!text) return { places: [], provider: this.name };
    const res = await this.#get('/search/searchbox/v1/forward', {
      q: text,
      limit: Math.min(10, Math.max(1, Number(limit) || 5)),
      country: this.config.focusCountry,
      language: 'en',
      types: 'poi',
      ...(near ? { proximity: `${near.lng},${near.lat}` } : {}),
    });
    if (!res.ok) return this.#listFailure(res);
    return { places: MapboxProvider.features(res.json, this.config.maxPlaces), provider: this.name };
  }

  /**
   * @param {{from:{lat,lng}, to:{lat,lng}, mode:string}} request
   * @returns {Promise<object>} {mode, km, minutes, geometry} or {ok:false, reason, message}
   */
  async route({ from, to, mode = 'driving' }) {
    if (!this.configured) return this.#notConfigured();
    const verb = ROUTE_MODES[mode] || ROUTE_MODES.driving;
    const a = Geo.coordinate(from && from.lat, from && from.lng);
    const b = Geo.coordinate(to && to.lat, to && to.lng);
    if (!a || !b) return { ok: false, reason: REASONS.NO_QUERY, message: 'Route needs a start and an end', provider: this.name };
    const res = await this.#get(`/directions/v5/mapbox/${verb}/${a.lng},${a.lat};${b.lng},${b.lat}`, {
      overview: 'full',
      geometries: 'geojson',
    });
    if (!res.ok) return { ok: false, reason: res.reason, message: res.message, provider: this.name };
    const leg = ((res.json || {}).routes || [])[0];
    if (!leg) return { ok: false, reason: REASONS.NO_ANSWER, message: `${this.name} found no ${verb} route`, provider: this.name };
    return {
      ok: true,
      mode: verb,
      km: MapboxProvider.roundKm(leg.distance),
      minutes: Math.max(1, Math.round(Number(leg.duration || 0) / 60)),
      geometry: Geo.lineGeometry(((leg.geometry || {}).coordinates || []).map(([lng, lat]) => [lat, lng])),
      provider: this.name,
    };
  }

  static roundKm(metres) {
    const n = Number(metres);
    return Number.isFinite(n) ? Math.round((n / 1000) * 100) / 100 : 0;
  }

  #notConfigured() {
    return { placed: false, ok: false, reason: REASONS.NOT_CONFIGURED, message: 'CF_MAPBOX_ACCESS_TOKEN is not set', provider: this.name };
  }

  #listFailure(failure) {
    return { places: [], reason: failure.reason, message: failure.message, provider: this.name };
  }

  static features(json, limit) {
    return ((json || {}).features || [])
      .slice(0, Math.max(1, Number(limit) || 5))
      .map((feature) => {
        const point = MapboxProvider.center(feature);
        if (!point) return null;
        const props = feature.properties || {};
        return {
          label: MapboxProvider.label(feature) || 'Unnamed place',
          lat: point.lat,
          lng: point.lng,
          kind: String(props.feature_type || props.type || '').trim(),
        };
      })
      .filter(Boolean);
  }

  #firstFeature(json, fallbackLabel) {
    const features = MapboxProvider.features(json, 1);
    if (!features.length) {
      return { placed: false, reason: REASONS.NO_ANSWER, message: `No map answer for "${fallbackLabel}"`, provider: this.name };
    }
    const [place] = features;
    return { placed: true, lat: place.lat, lng: place.lng, label: place.label, provider: this.name };
  }
}

module.exports = { MapboxProvider, ROUTE_MODES };
