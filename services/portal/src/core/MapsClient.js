'use strict';

const { HttpClient } = require('./HttpClient');
const { CircuitBreaker } = require('./CircuitBreaker');
const { Logger } = require('./Logger');

/**
 * The portal's route to a map (CONTRACTS §7).
 *
 * A landlord's browser never sees a vendor key and never calls the map service: it calls
 * these endpoints over the session, and the internal token stays on this side. The maps
 * service is the only thing that talks to Mapbox or Nominatim, so a portal that asks it
 * directly inherits the failover, the metering and the caching instead of growing its own.
 *
 * Every method returns a shape, never throws at a page: the pin on L3 is optional, so a
 * map that cannot answer is a message beside the "Use this address" button, not a lost form.
 */
class MapsClient {
  constructor({ config, logger = null, http = null }) {
    this.config = config;
    this.logger = logger || Logger;
    this.http = http || new HttpClient({
      baseUrl: config.maps.internalUrl,
      timeoutMs: config.maps.timeoutMs,
      name: 'maps',
      breaker: new CircuitBreaker({ name: 'maps', threshold: 3, openMs: 15000 }),
    });
    /** False when the deployment points at nothing: L3 then says the lookup is not configured. */
    this.enabled = Boolean(config.maps && config.maps.internalUrl);
  }

  /** @param {string} query whatever the landlord typed, in address order */
  async geocode(query) {
    const out = await this.#ask('/api/geocode', { query });
    if (!out) return null;
    if (!out.placed) return { placed: false, reason: out.reason || 'no_answer', message: (out.error && out.error.message) || `Nothing was found at “${query}”` };
    return {
      placed: true,
      lat: Number(out.lat),
      lng: Number(out.lng),
      label: out.label || query,
      provider: out.provider || null,
    };
  }

  /** Place candidates for the address box. `[]` when the map simply has no such name. */
  async places(query, near = null) {
    const out = await this.#ask('/api/places/search', {
      q: query,
      lat: near && near.lat,
      lng: near && near.lng,
      limit: 6,
    });
    if (!out) return null;
    return Array.isArray(out.places) ? out.places : [];
  }

  /**
   * One GET that cannot break a form. A 404 is the map's real answer ("no such place") and is
   * returned as `{placed:false}`; anything else — an outage, an open breaker, a timeout — is
   * null, which tells the caller to fall back to the plain address lookup it already had.
   */
  async #ask(route, query) {
    if (!this.enabled) return null;
    const url = route + MapsClient.queryString(query);
    try {
      const res = await this.http.request(url, {
        headers: { 'x-internal-token': this.config.internalSecret || '' },
      });
      if (res.status === 404) return { placed: false, reason: 'no_answer', error: (res.data && res.data.error) || null };
      if (!res.ok || !res.data) return null;
      return res.data;
    } catch (err) {
      if (this.logger) this.logger.warn('map service unavailable', { message: err.message, route });
      return null;
    }
  }

  static queryString(query) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query || {})) {
      if (value === undefined || value === null || value === '') continue;
      params.set(key, String(value));
    }
    const text = params.toString();
    return text ? `?${text}` : '';
  }
}

module.exports = { MapsClient };
