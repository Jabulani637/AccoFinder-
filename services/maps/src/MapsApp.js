'use strict';

const http = require('http');
const crypto = require('crypto');

const { HttpError } = require('./core/HttpError');
const { MapsService } = require('./MapsService');
const { REASONS } = require('./core/Upstream');

/**
 * MapsApp — the internal HTTP surface of the map service.
 *
 * Zero dependencies, like services/gateway: this is seven JSON endpoints and a
 * credential guard, and neither needs a framework. It binds to loopback and answers
 * only other services — a seeker's browser never learns a vendor token, it gets a map
 * and an address search through services/web.
 */
const MAX_BODY_BYTES = 16 * 1024;
const OPEN_PATHS = new Set(['/api/health', '/api/ready']);

class MapsApp {
  /** @param {{config, logger, service?: MapsService}} deps */
  constructor({ config, logger, service }) {
    this.config = config;
    this.logger = logger;
    this.service = service || new MapsService({ config, logger });
  }

  /** `X-Internal-Token: <CF_INTERNAL_SECRET>` and nothing else (CONTRACTS §8). */
  guard(req) {
    const expected = this.config.internalSecret;
    if (!expected) {
      throw new HttpError(503, 'internal_unavailable', 'This service has no internal secret configured (CF_INTERNAL_SECRET is empty)');
    }
    const given = String(req.headers['x-internal-token'] || '');
    const sameLength = given.length === expected.length;
    const matches = sameLength && crypto.timingSafeEqual(
      crypto.createHash('sha256').update(given, 'utf8').digest(),
      crypto.createHash('sha256').update(expected, 'utf8').digest(),
    );
    if (!given || !matches) {
      this.logger.warn(`map API refused a caller (bad X-Internal-Token on ${req.method} ${req.url})`);
      throw new HttpError(403, 'bad_internal_token', 'Missing or wrong X-Internal-Token');
    }
  }

  async readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) throw HttpError.badRequest('Request body is too large');
      chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      return parsed;
    } catch (err) {
      throw HttpError.badRequest(`Request body must be a JSON object (${err.message})`);
    }
  }

  static queryOf(url) {
    return Object.fromEntries(new URL(url, 'http://maps.internal').searchParams.entries());
  }

  /**
   * A failed lookup is not one error. The status says which of the three fixes applies:
   * 422 the caller sent nothing usable, 404 the map genuinely has no answer, 503 a
   * vendor is missing, refused or unreachable — and the message always names that one cause.
   */
  static statusFor(reason) {
    if (reason === REASONS.NO_QUERY) return 422;
    if (reason === REASONS.NO_ANSWER) return 404;
    if (reason === REASONS.REFUSED || reason === REASONS.NOT_CONFIGURED
      || reason === REASONS.TIMEOUT || reason === REASONS.UNREACHABLE || reason === REASONS.BAD_ANSWER) return 503;
    return 502;
  }

  static send(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
    res.end(text);
  }

  /** Every handler answers through here so a degraded map is a shape, not a stack trace. */
  static answer(res, out, payload) {
    if (out.reason) {
      return MapsApp.send(res, MapsApp.statusFor(out.reason), {
        ...payload,
        error: { code: `map_${out.reason}`, message: out.message || 'The map service could not answer' },
        provider: out.provider || null,
      });
    }
    return MapsApp.send(res, 200, { ...payload, provider: out.provider || payload.provider || null });
  }

  async handle(req, res) {
    const target = new URL(req.url, 'http://maps.internal');
    const path = target.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'GET' && (path === '/api/health' || path === '/api/ready')) {
      const capabilities = this.service.capabilities();
      const configured = Object.values(capabilities).some((lane) => lane.length > 0);
      return MapsApp.send(res, configured || path === '/api/health' ? 200 : 503, {
        ok: configured,
        service: this.config.service,
        env: this.config.env,
        configured,
        capabilities,
        ...this.config.describe(),
      });
    }

    this.guard(req);
    const query = MapsApp.queryOf(req.url);
    const body = req.method === 'POST' ? await this.readBody(req) : {};
    const request = { ...query, ...body };

    if (path === '/api/geocode' && (req.method === 'POST' || req.method === 'GET')) {
      const out = await this.service.geocode(request);
      return MapsApp.answer(res, out, out.placed ? { placed: true, lat: out.lat, lng: out.lng, label: out.label, provider: out.provider || null } : { placed: false });
    }
    if (path === '/api/reverse' && (req.method === 'POST' || req.method === 'GET')) {
      const out = await this.service.reverse(request);
      return MapsApp.answer(res, out, out.placed ? { placed: true, lat: out.lat, lng: out.lng, label: out.label, provider: out.provider || null } : { placed: false });
    }
    if (path === '/api/places/autocomplete' && req.method === 'GET') {
      const out = await this.service.autocomplete(request);
      return MapsApp.answer(res, out, { places: out.places, provider: out.provider || null });
    }
    if (path === '/api/places/search' && req.method === 'GET') {
      const out = await this.service.places(request);
      return MapsApp.answer(res, out, { places: out.places, provider: out.provider || null, centre: out.centre || null });
    }
    if (path === '/api/places/nearby' && req.method === 'GET') {
      const out = await this.service.nearby(request);
      const anyPlaces = (out.nearby || []).some((group) => (group.places || []).length);
      if (!anyPlaces && out.reason) return MapsApp.answer(res, out, { nearby: out.nearby });
      return MapsApp.send(res, 200, {
        nearby: (out.nearby || []).map((group) => ({ bucket: group.bucket, label: group.label, provider: group.provider, places: group.places })),
        centre: out.centre || null,
        radius_km: out.radius_km ?? null,
      });
    }
    if (path === '/api/route' && (req.method === 'POST' || req.method === 'GET')) {
      const shaped = MapsApp.routeRequest(request);
      const out = await this.service.route(shaped);
      const usable = Object.values(out.routes || {}).some((route) => route.ok);
      if (!usable) return MapsApp.answer(res, { reason: out.reason || REASONS.NO_ANSWER, message: out.message || 'No route could be found' }, { routes: out.routes });
      return MapsApp.send(res, 200, { routes: out.routes });
    }

    throw HttpError.notFound(`No map endpoint at ${req.method} ${path}`);
  }

  /** GET carries a flat query string; POST carries nested points. Both mean one route. */
  static routeRequest(request) {
    if (request.from && request.to) return request;
    return {
      ...request,
      from: { lat: request.from_lat ?? request.origin_lat, lng: request.from_lng ?? request.origin_lng },
      to: { lat: request.to_lat ?? request.destination_lat, lng: request.to_lng ?? request.destination_lng },
    };
  }

  listen() {
    this.server = http.createServer((req, res) => {
      const started = Date.now();
      this.handle(req, res)
        .catch((err) => {
          const status = err instanceof HttpError && err.status ? err.status : 500;
          const code = err instanceof HttpError ? err.code : 'map_crashed';
          if (status >= 500) this.logger.error(`${req.method} ${req.url} failed (${code})`, { message: err.message });
          else this.logger.warn(`${req.method} ${req.url} answered ${status} (${code})`);
          if (!res.headersSent) MapsApp.send(res, status, { error: { code, message: err.message || 'The map service could not answer' } });
          else res.end();
        })
        .finally(() => {
          if (this.config.logLevel === 'debug') this.logger.debug(`${req.method} ${req.url} ${res.statusCode} ${Date.now() - started}ms`);
        });
    });
    return new Promise((resolve) => {
      this.server.listen(this.config.port, this.config.host, () => {
        this.logger.info(`map service on http://${this.config.host}:${this.config.port}`, this.config.redacted());
        resolve(this.server);
      });
    });
  }

  async close() {
    if (this.server) await new Promise((resolve) => this.server.close(resolve));
  }
}

module.exports = { MapsApp };
