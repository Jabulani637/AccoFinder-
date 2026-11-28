'use strict';

const { Geo } = require('./core/Geo');
const { REASONS } = require('./core/Upstream');
const { MapboxProvider } = require('./providers/MapboxProvider');
const { GoogleProvider } = require('./providers/GoogleProvider');
const { NominatimProvider } = require('./providers/NominatimProvider');

/**
 * MapsService — which vendor answers which question, and what happens when one of
 * them does not.
 *
 * The brief splits the work: Mapbox draws the map the seeker recognises as ours,
 * Google answers address search and property discovery. That split is a *preference*,
 * not a requirement, so every capability walks a list of providers that can do it and
 * takes the first one that is configured. Removing a key downgrades one feature; it
 * does not blank a map.
 *
 * Answers are cached by question, not by listing: this service knows nothing about
 * accommodation, which is what lets services/web and services/portal share it.
 */
const DISCOVERY_ORDER = ['google', 'mapbox', 'nominatim'];
const ROUTE_ORDER = ['mapbox', 'google'];

/** Both vendors spell the same journey differently; callers get one vocabulary. */
const ALLOWED_MODES = new Set(['walking', 'driving', 'cycling', 'transit']);
const MODE_ALIASES = {
  walk: 'walking', onfoot: 'walking', foot: 'walking',
  drive: 'driving', car: 'driving',
  bike: 'cycling', bicycle: 'cycling',
};

/**
 * The amenities a seeker actually asks about. Each is a list of queries rather than one
 * term, because the name a place carries changes with the neighbourhood: there is no
 * "shopping centre" next to a township listing, but there is a supermarket. The first
 * query that returns anything wins.
 */
const AMENITY_QUERIES = {
  university: ['university', 'campus', 'student accommodation office'],
  transport: ['railway station', 'taxi rank', 'bus stop', 'minibus taxi', 'bus station'],
  shops: ['supermarket', 'shopping centre', 'shopping mall'],
  school: ['school', 'primary school'],
  health: ['clinic', 'hospital', 'pharmacy'],
};

/**
 * What a seeker reads beside those pins. The bucket name is for code; these are for people,
 * and they name what the geocoder actually carries. "Shuttle" is deliberately absent: a
 * property's own shuttle is something only the landlord can say, and OpenStreetMap has no
 * such thing, so a pin labelled shuttle would be a claim about a service nobody confirmed.
 */
const AMENITY_LABELS = {
  university: 'Universities and campuses',
  transport: 'Taxi, bus and train stops',
  shops: 'Shops and malls',
  school: 'Schools',
  health: 'Clinics, hospitals and pharmacies',
};

class MapsService {
  /** @param {{config, logger?: object, providers?: object}} deps */
  constructor({ config, logger = null, providers = null }) {
    this.config = config;
    this.logger = logger;
    this.providers = providers || {
      mapbox: new MapboxProvider({ config, logger }),
      google: new GoogleProvider({ config, logger }),
      nominatim: new NominatimProvider({ config, logger }),
    };
    this.cache = new Map();
  }

  /** @returns {string[]} provider names able to answer `capability`, best first. */
  lane(capability) {
    const order = capability === 'route' ? ROUTE_ORDER : DISCOVERY_ORDER;
    const forced = this.config.providerPreference;
    const wanted = forced && forced !== 'auto' ? [forced, ...order.filter((n) => n !== forced)] : order;
    return wanted.filter((name) => {
      const provider = this.providers[name];
      return provider && provider.supports(capability) && provider.configured;
    });
  }

  /**
   * What `/api/health` shows. A lane per capability rather than one name: the vendor at
   * the head may answer with nothing — this account's Mapbox has no POI layer, so every
   * place question is really answered by the open-data map — and naming only the head is
   * a claim a live probe contradicts.
   */
  capabilities() {
    return ['geocode', 'reverse', 'autocomplete', 'places', 'route'].reduce((out, cap) => {
      out[cap] = this.lane(cap);
      return out;
    }, {});
  }

  #cacheKey(prefix, parts) {
    return `${prefix}|${parts.filter((p) => p !== undefined && p !== null && p !== '').join('|')}`;
  }

  #cached(key) {
    const hit = this.cache.get(key);
    if (!hit) return null;
    if (hit.expires < Date.now()) {
      this.cache.delete(key);
      return null;
    }
    return hit.value;
  }

  /**
   * Only a usable answer is cached. Caching "nothing found" would freeze a typo into a
   * permanent empty map, and caching a vendor outage would survive the outage — which is why
   * `cacheable()` refuses any value carrying a failure reason (nearby's `worst()` spread) or a
   * route whose every provider failed (`ok:false`). The next request then asks the vendor
   * again instead of serving the outage for the whole TTL.
   */
  static cacheable(value) {
    if (!value || value.reason) return false;
    if (value.routes && typeof value.routes === 'object') {
      return !Object.values(value.routes).some((route) => route && route.ok === false);
    }
    return true;
  }

  #remember(key, value) {
    if (!MapsService.cacheable(value)) return value;
    if (this.cache.size >= this.config.cacheMaxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, { value, expires: Date.now() + this.config.cacheTtlMs });
    return value;
  }

  /** The most actionable of several failures: a vendor that answered "not found" means
   *  the service works and the question was bad; anything else names the outage. */
  static worst(failures) {
    const usable = failures.filter(Boolean);
    if (!usable.length) {
      return { reason: REASONS.NOT_CONFIGURED, message: 'No map provider is configured: set CF_MAPBOX_ACCESS_TOKEN or CF_GOOGLE_MAPS_API_KEY' };
    }
    const answered = usable.find((f) => f.reason === REASONS.NO_ANSWER || f.reason === REASONS.NO_QUERY);
    const chosen = answered || usable.find((f) => f.reason === REASONS.NOT_CONFIGURED) || usable[0];
    return { reason: chosen.reason, message: chosen.message };
  }

  /** @returns {Promise<{placed:boolean, lat?:number, lng?:number, label?:string, provider?:string, reason?:string, message:string}>} */
  async geocode(request = {}) {
    const query = MapsService.queryOf(request);
    const near = MapsService.nearOf(request);
    if (!query) return { placed: false, reason: REASONS.NO_QUERY, message: 'Type an address to look up' };
    const key = this.#cacheKey('geocode', [query.toLowerCase(), near && Geo.cacheKey(near.lat), near && Geo.cacheKey(near.lng)]);
    const hit = this.#cached(key);
    if (hit) return hit;

    const failures = [];
    for (const name of this.lane('geocode')) {
      const out = await this.providers[name].geocode({ query, near });
      if (out.placed) return this.#remember(key, out);
      failures.push(out);
    }
    return { placed: false, ...MapsService.worst(failures) };
  }

  async reverse(request = {}) {
    const point = MapsService.nearOf(request);
    if (!point) return { placed: false, reason: REASONS.NO_QUERY, message: 'No coordinate to read' };
    const key = this.#cacheKey('reverse', [Geo.cacheKey(point.lat), Geo.cacheKey(point.lng)]);
    const hit = this.#cached(key);
    if (hit) return hit;

    const failures = [];
    for (const name of this.lane('reverse')) {
      const out = await this.providers[name].reverse(point);
      if (out.placed) return this.#remember(key, out);
      failures.push(out);
    }
    return { placed: false, ...MapsService.worst(failures) };
  }

  /** Type-ahead candidates. Never sorted by distance — this is a name search. */
  async autocomplete(request = {}) {
    const query = String(request.query || request.q || '').trim();
    if (!query) return { places: [], message: 'Nothing typed yet' };
    const near = MapsService.nearOf(request);
    const limit = MapsService.limitOf(request, 5);
    const key = this.#cacheKey('auto', [query.toLowerCase(), near && Geo.cacheKey(near.lat), near && Geo.cacheKey(near.lng)]);
    const hit = this.#cached(key);
    if (hit) return hit;

    const failures = [];
    for (const name of this.lane('autocomplete')) {
      const out = await this.providers[name].autocomplete({ query, near, limit });
      if (out.places && out.places.length) return this.#remember(key, { places: out.places.slice(0, limit), provider: name });
      if (out.reason) failures.push(out);
    }
    if (failures.length) return { places: [], ...MapsService.worst(failures) };
    return { places: [], reason: REASONS.NO_ANSWER, message: `No place called "${query}"` };
  }

  /** One place or list of places for a free-text question, nearest first when a centre is given. */
  async places(request = {}) {
    const query = String(request.query || request.q || '').trim();
    if (!query) return { places: [], message: 'Nothing typed yet' };
    const centre = MapsService.nearOf(request);
    const radiusKm = MapsService.radiusOf(request, centre ? 15 : null);
    const limit = MapsService.limitOf(request, this.config.maxPlaces);
    const key = this.#cacheKey('places', [query.toLowerCase(), centre && Geo.cacheKey(centre.lat), centre && Geo.cacheKey(centre.lng), radiusKm]);
    const hit = this.#cached(key);
    if (hit) return hit;

    const failures = [];
    for (const name of this.lane('places')) {
      const out = await this.providers[name].places({ query, near: centre, limit, radius_km: radiusKm });
      const places = MapsService.measured(out.places || [], centre, radiusKm, limit);
      if (places.length) return this.#remember(key, { places, provider: name, centre });
      if (out.reason) failures.push(out);
    }
    if (failures.length) return { places: [], ...MapsService.worst(failures) };
    return { places: [], reason: REASONS.NO_ANSWER, message: `No place called "${query}"` };
  }

  /**
   * The amenities panel: for each bucket, the nearest few real places around a pin.
   * Straight-line distance only — the panel says "as the crow flies" and a route is a
   * separate, deliberate call.
   */
  async nearby(request = {}) {
    const centre = MapsService.nearOf(request);
    if (!centre) return { nearby: [], reason: REASONS.NO_QUERY, message: 'A pin is needed to look around' };
    const buckets = MapsService.bucketsOf(request.buckets);
    const radiusKm = MapsService.radiusOf(request, 10);
    const limit = MapsService.limitOf(request, 3);
    const key = this.#cacheKey('nearby', [Geo.cacheKey(centre.lat), Geo.cacheKey(centre.lng), buckets.join(','), radiusKm, limit]);
    const hit = this.#cached(key);
    if (hit) return hit;

    const groups = [];
    const failures = [];
    for (const bucket of buckets) {
      const queries = AMENITY_QUERIES[bucket] || [bucket];
      let found = null;
      let providerName = null;
      for (const query of queries) {
        const out = await this.places({ query, lat: centre.lat, lng: centre.lng, radius_km: radiusKm, limit });
        if (out.places && out.places.length) { found = out.places; providerName = out.provider; break; }
        if (out.reason) failures.push(out);
      }
      groups.push({ bucket, label: MapsService.bucketLabel(bucket), places: found || [], provider: found ? providerName : null });
    }

    const anyFound = groups.some((group) => group.places.length);
    const value = anyFound
      ? { nearby: groups, centre, radius_km: radiusKm }
      : { nearby: groups, ...MapsService.worst(failures) };
    return this.#remember(key, value);
  }

  /**
   * @param {{from:{lat,lng}, to:{lat,lng}, mode?:string, modes?:string[]}} request
   * @returns {Promise<object>} {routes:{walking:{...},driving:{...}}} — a mode that fails
   *          carries its own reason, so a missing cycle lane cannot hide a working drive.
   */
  async route(request = {}) {
    const from = MapsService.pointOf(request.from);
    const to = MapsService.pointOf(request.to);
    if (!from || !to) return { routes: {}, reason: REASONS.NO_QUERY, message: 'A route needs a start and an end' };
    const modes = MapsService.modesOf(request.mode || request.modes);
    const key = this.#cacheKey('route', [Geo.cacheKey(from.lat), Geo.cacheKey(from.lng), Geo.cacheKey(to.lat), Geo.cacheKey(to.lng), modes.join(',')]);
    const hit = this.#cached(key);
    if (hit) return hit;

    const lane = this.lane('route');
    if (!lane.length) {
      return { routes: {}, reason: REASONS.NOT_CONFIGURED, message: 'Routing needs CF_MAPBOX_ACCESS_TOKEN or CF_GOOGLE_MAPS_API_KEY' };
    }
    const routes = {};
    for (const mode of modes) {
      const failures = [];
      let done = null;
      for (const name of lane) {
        const out = await this.providers[name].route({ from, to, mode });
        if (out.ok) { done = out; break; }
        failures.push(out);
      }
      routes[mode] = done || { mode, ok: false, ...MapsService.worst(failures) };
    }
    return this.#remember(key, { routes });
  }

  /* ---------- input normalisation: one place to refuse a bad request ---------- */

  static queryOf(request) {
    if (typeof request.query === 'string' && request.query.trim()) return request.query.trim();
    if (typeof request.q === 'string' && request.q.trim()) return request.q.trim();
    const parts = Geo.query([
      request.address || request.street,
      request.suburb || request.area,
      request.city || request.town,
      request.province,
      request.postal_code || request.postcode,
    ]);
    const region = String(request.region || '').trim();
    return region && parts && !parts.toLowerCase().includes(region.toLowerCase()) ? `${parts}, ${region}` : (parts || region);
  }

  static pointOf(value) {
    if (!value) return null;
    return Geo.coordinate(value.lat, value.lng);
  }

  static nearOf(request) {
    const point = MapsService.pointOf({ lat: request.lat ?? request.near_lat, lng: request.lng ?? request.near_lng });
    return point || MapsService.pointOf(request.near || request.centre || request.from);
  }

  static radiusOf(request, fallback) {
    const raw = request.radius_km ?? request.radiusKm ?? request.radius;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return Math.min(50, Math.max(0.2, n));
    return Number.isFinite(fallback) && fallback > 0 ? fallback : 10;
  }

  static limitOf(request, fallback) {
    const n = Number(request.limit);
    return Number.isFinite(n) && n > 0 ? Math.min(10, Math.max(1, Math.trunc(n))) : Math.max(1, Math.trunc(fallback));
  }

  static bucketsOf(value) {
    const list = Array.isArray(value) ? value : String(value || '').split(',');
    const clean = [...new Set(list.map((b) => String(b || '').trim().toLowerCase()).filter(Boolean))];
    return (clean.length ? clean : Object.keys(AMENITY_QUERIES)).slice(0, 6);
  }

  static modesOf(value) {
    const list = Array.isArray(value) ? value : String(value || '').split(',');
    const clean = [...new Set(list
      .map((mode) => String(mode || '').trim().toLowerCase())
      .map((mode) => MODE_ALIASES[mode] || mode)
      .filter((mode) => ALLOWED_MODES.has(mode)))];
    return clean.length ? clean.slice(0, 2) : ['walking', 'driving'];
  }

  static bucketLabel(bucket) {
    const key = String(bucket).toLowerCase();
    if (AMENITY_LABELS[key]) return AMENITY_LABELS[key];
    return String(bucket).charAt(0).toUpperCase() + String(bucket).slice(1).replace(/[-_]/g, ' ');
  }

  /** Distance from the centre, outside-radius rows dropped, nearest first. */
  static measured(places, centre, radiusKm, limit) {
    return places
      .map((place) => {
        const point = Geo.coordinate(place.lat, place.lng);
        if (!point) return null;
        const km = centre ? Math.round(Geo.haversineKm(centre, point) * 100) / 100 : null;
        if (km !== null && km > radiusKm) return null;
        return { label: place.label || 'Unnamed place', lat: point.lat, lng: point.lng, km, kind: String(place.kind || '').trim() };
      })
      .filter(Boolean)
      .sort((a, b) => (a.km ?? 0) - (b.km ?? 0))
      .slice(0, limit);
  }
}

module.exports = { MapsService, AMENITY_QUERIES };
