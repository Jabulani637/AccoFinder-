'use strict';

const { Geo } = require('../core/Geo');
const { Upstream, REASONS } = require('../core/Upstream');

/**
 * NominatimProvider — the keyless floor.
 *
 * OpenStreetMap's geocoder needs no credential and no billing account, so a fresh
 * clone of this repo can still turn a landlord's typed address into a pin. It gives
 * up at routing: no directions endpoint exists here, which is why a route answer
 * names the token that is missing instead of silently returning a straight line.
 *
 * Nominatim's usage policy requires an identifying User-Agent, and asks for a low
 * request rate — the cache in MapsService is what keeps us inside that.
 */
const CAPABILITIES = new Set(['geocode', 'reverse', 'places', 'autocomplete']);

class NominatimProvider {
  /** @param {{config, logger?: object}} deps */
  constructor({ config, logger = null }) {
    this.config = config;
    this.logger = logger;
    this.name = 'nominatim';
    this.origin = config.nominatimOrigin;
  }

  get configured() { return Boolean(this.config.nominatimSearchUrl); }

  supports(capability) { return CAPABILITIES.has(capability); }

  #get(pathname, params) {
    const url = `${this.origin}${pathname}?${Upstream.query(params)}`;
    return Upstream.json(url, {
      timeoutMs: this.config.upstreamTimeoutMs,
      logger: this.logger,
      name: this.name,
      headers: { 'user-agent': this.config.nominatimUserAgent, accept: 'application/json' },
    });
  }

  /** An address the landlord must recognise: every part of it, postcode included. */
  static place(item) {
    if (!item) return null;
    const point = Geo.coordinate(item.lat, item.lon);
    if (!point) return null;
    const label = String(item.display_name || item.name || '').trim() || 'Unnamed place';
    return { label, lat: point.lat, lng: point.lng };
  }

  /**
   * A place in an amenities panel: the name it carries, not the postal address it sits
   * in. The real data returned `name: "Rondebosch", type: "station"` next to a
   * display_name of "Rondebosch, Station Road, Cape Town Ward 57, …, South Africa" — the
   * second is what a panel would have had to shrink to fit, and it hides that the place
   * is a station. `kind` is what tells the reader that.
   */
  static namedPlace(item) {
    if (!item) return null;
    const point = Geo.coordinate(item.lat, item.lon);
    if (!point) return null;
    const named = String(item.name || '').trim();
    const label = named || String(item.display_name || '').trim().split(',').slice(0, 2).join(', ') || 'Unnamed place';
    return { label, lat: point.lat, lng: point.lng, kind: String(item.type || item.addresstype || '').trim() };
  }

  async geocode({ query } = {}) {
    const text = String(query || '').trim();
    if (!text) return { placed: false, reason: REASONS.NO_QUERY, message: 'No address to look up', provider: this.name };
    const res = await this.#get('/search', {
      format: 'jsonv2',
      q: text,
      limit: 1,
      countrycodes: this.config.focusCountry,
      'accept-language': 'en',
    });
    if (!res.ok) return { placed: false, reason: res.reason, message: res.message, provider: this.name };
    const rows = Array.isArray(res.json) ? res.json : [];
    const one = NominatimProvider.place(rows[0]);
    if (!one) return { placed: false, reason: REASONS.NO_ANSWER, message: `"${text}" is not on the map`, provider: this.name };
    return { placed: true, lat: one.lat, lng: one.lng, label: one.label, provider: this.name };
  }

  async reverse({ lat, lng }) {
    const point = Geo.coordinate(lat, lng);
    if (!point) return { placed: false, reason: REASONS.NO_QUERY, message: 'No coordinate to read', provider: this.name };
    const res = await this.#get('/reverse', {
      format: 'jsonv2',
      lat: point.lat,
      lon: point.lng,
      zoom: 16,
      'accept-language': 'en',
    });
    if (!res.ok) return { placed: false, reason: res.reason, message: res.message, provider: this.name };
    const body = res.json || {};
    const one = NominatimProvider.place({ lat: body.lat, lon: body.lon, display_name: body.display_name });
    if (!one) return { placed: false, reason: REASONS.NO_ANSWER, message: 'Nothing is pinned at that point', provider: this.name };
    return { placed: true, lat: point.lat, lng: point.lng, label: one.label, provider: this.name };
  }

  /**
   * `viewbox` + `bounded` is how Nominatim answers "what is near this pin" without a
   * proximity parameter. The box is the caller's own radius — the caller re-filters on
   * true distance, so a box that was smaller than the radius would hide real places.
   *
   * `countrycodes` is not decoration: an unbounded "Sandown" otherwise came back with
   * the Isle of Wight first, and this platform only ever houses someone in South Africa.
   */
  #placesParams({ query, near, limit, radius_km = null }) {
    const box = near ? Geo.bbox(near, Number(radius_km) || 10) : null;
    return {
      format: 'jsonv2',
      q: String(query || '').trim(),
      limit: Math.min(20, Math.max(1, Number(limit) || 5)),
      'accept-language': 'en',
      countrycodes: this.config.focusCountry,
      ...(box ? { viewbox: [box.minLng, box.maxLat, box.maxLng, box.minLat].join(','), bounded: 1 } : {}),
    };
  }

  async places({ query, near = null, limit = 5, radius_km = null } = {}) {
    if (!String(query || '').trim()) return { places: [], provider: this.name };
    const res = await this.#get('/search', this.#placesParams({ query, near, limit, radius_km }));
    if (!res.ok) return { places: [], reason: res.reason, message: res.message, provider: this.name };
    return { places: (Array.isArray(res.json) ? res.json : []).map(NominatimProvider.namedPlace).filter(Boolean).slice(0, this.config.maxPlaces), provider: this.name };
  }

  async autocomplete(request) {
    return this.places(request);
  }
}

module.exports = { NominatimProvider };
