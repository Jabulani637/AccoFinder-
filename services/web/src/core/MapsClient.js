'use strict';

const HttpClient = require('./HttpClient');
const { CircuitBreaker } = require('./CircuitBreaker');

/**
 * MapsClient — services/web's only route to a map (CONTRACTS §7).
 *
 * The browser talks to this service, never to the map service and never to a vendor:
 * a token in a page is a token anyone can copy and spend. So geocoding, place search
 * and routing are asked for over a loopback call carrying `X-Internal-Token`, and the
 * answer is trimmed here before it reaches a seeker.
 *
 * A map is the least important thing on the page. Every method returns a shape rather
 * than throwing: `{ok:false, problem}` means "draw the card without a pin", and a
 * broken breaker means the next search will not even open a socket (§9.1 rule 3).
 */
class MapsClient {
  /** @param {{config: object, logger?: object, http?: HttpClient}} deps */
  constructor({ config, logger = null, http = null }) {
    this.logger = logger ? logger.child('maps') : null;
    this.http = http || new HttpClient({
      baseUrl: config.mapsInternalUrl,
      name: 'maps',
      timeoutMs: config.mapsTimeoutMs,
      logger,
      defaultHeaders: { 'x-internal-token': config.internalSecret },
      // Every endpoint here is a GET of something the vendor can answer twice, so the
      // one retry HttpClient allows is safe — no map write is involved.
      breaker: new CircuitBreaker({
        name: 'maps', threshold: config.breakerThreshold, openMs: config.breakerOpenMs, logger,
      }),
    });
    /**
     * The amenity sweep is a different animal: one call fans out into up to twenty vendor
     * queries, and an uncached run across South Africa's free geocoder — which politely
     * answers one request per second — takes seconds, not a tenth of one. A page must not
     * wait that long, so it is fetched after the map has painted.
     *
     * It gets its own budget and its own breaker: an amenity panel that times out must not
     * stop the search box on the same page from finding a place. (§9.1.2 — one feature
     * degrades, not the service.)
     */
    this.sweepHttp = http || new HttpClient({
      baseUrl: config.mapsInternalUrl,
      name: 'maps-sweep',
      timeoutMs: config.mapsSweepTimeoutMs,
      logger,
      defaultHeaders: { 'x-internal-token': config.internalSecret },
      retries: 0,
      breaker: new CircuitBreaker({
        name: 'maps-sweep', threshold: config.breakerThreshold, openMs: config.breakerOpenMs, logger,
      }),
    });
    this.stats = { asked: 0, answered: 0, failed: 0 };
    this.lastProblem = null;
  }

  /** Which face is failing fast, for /api/ready (§9.2). */
  peerStatus() {
    const out = {};
    for (const [key, client] of [['maps', this.http], ['maps_sweep', this.sweepHttp]]) {
      const breaker = client && client.breaker;
      out[key] = breaker && breaker.isBroken() ? `circuit_open (${breaker.lastProblem})` : 'ok';
    }
    return out;
  }

  /**
   * One GET, one shape. A non-2xx is a vendor refusal the maps service already turned
   * into `{error:{code,message}}` — it is reported, never thrown at a page.
   *
   * A 404 is not a refusal: it is the map answering "there is no such place", which is a
   * fact the page should print instead of blaming an outage. So it comes back as
   * `{noAnswer:true, message}` and the caller decides whether that is an empty list (a
   * place search) or a failure (an address with no pin).
   * @returns {Promise<object|null>} the body on 2xx, otherwise null
   */
  async #ask(path, query, client = null) {
    const http = client || this.http;
    this.stats.asked += 1;
    try {
      const res = await http.get(path, { query });
      if (res.status === 404) {
        this.stats.answered += 1;
        return { noAnswer: true, message: (res.body && res.body.error && res.body.error.message) || 'No answer from the map' };
      }
      if (!res.ok) {
        const message = (res.body && res.body.error && res.body.error.message) || `maps answered ${res.status}`;
        return this.#fail(message);
      }
      this.stats.answered += 1;
      return res.body;
    } catch (err) {
      return this.#fail(err.message);
    }
  }

  #fail(message) {
    this.stats.failed += 1;
    this.lastProblem = message;
    if (this.logger) this.logger.warn('map lookup unavailable', { message });
    return null;
  }

  /**
   * Places matching a typed query, nearest the pin first when there is one.
   * @param {{q: string, lat?: number, lng?: number, radius_km?: number, limit?: number}} request
   */
  async places(request = {}) {
    const body = await this.#ask('/api/places/search', MapsClient.placeQuery(request));
    if (body && body.noAnswer) return { ok: true, places: [], provider: null, noAnswer: true };
    if (!body) return { ok: false, problem: this.lastProblem || 'map service unreachable', places: [] };
    return { ok: true, places: Array.isArray(body.places) ? body.places : [], provider: body.provider || null };
  }

  /** Amenity groups around one pin: universities, transport, shops, schools, health. */
  async nearby(request = {}) {
    const body = await this.#ask('/api/places/nearby', {
      lat: request.lat, lng: request.lng,
      buckets: request.buckets && request.buckets.length ? request.buckets.join(',') : undefined,
      radius_km: request.radius_km, limit: request.limit,
    }, this.sweepHttp);
    if (body && body.noAnswer) {
      return { ok: true, nearby: [], radius_km: request.radius_km ?? null, noAnswer: true };
    }
    if (!body) return { ok: false, problem: this.lastProblem || 'map service unreachable', nearby: [] };
    return { ok: true, nearby: Array.isArray(body.nearby) ? body.nearby : [], radius_km: body.radius_km ?? null };
  }

  /**
   * Walking and driving distance between two points. `from`/`to` are `{lat,lng}`.
   */
  async route({ from, to, mode = 'walking,driving' }) {
    const body = await this.#ask('/api/route', {
      from_lat: from && from.lat, from_lng: from && from.lng,
      to_lat: to && to.lat, to_lng: to && to.lng, mode,
    });
    if (body && body.noAnswer) return { ok: false, problem: body.message, routes: {} };
    if (!body) return { ok: false, problem: this.lastProblem || 'map service unreachable', routes: {} };
    return { ok: true, routes: body.routes || {} };
  }

  /** An address to a pin — the landlord's save path, and the seeker's "search this area". */
  async geocode(request = {}) {
    const body = await this.#ask('/api/geocode', {
      query: request.q || request.query,
      lat: request.lat, lng: request.lng,
    });
    if (body && body.noAnswer) return { ok: false, problem: body.message };
    if (!body) return { ok: false, problem: this.lastProblem || 'map service unreachable' };
    if (!body.placed) return { ok: false, problem: (body.error && body.error.message) || 'No pin for that address' };
    return { ok: true, lat: body.lat, lng: body.lng, label: body.label, provider: body.provider || null };
  }

  static placeQuery(request) {
    const near = request.lat !== undefined && request.lat !== null && request.lat !== '';
    return {
      q: request.q || request.query,
      lat: near ? request.lat : undefined,
      lng: near ? request.lng : undefined,
      radius_km: request.radius_km,
      limit: request.limit,
    };
  }
}

module.exports = MapsClient;
