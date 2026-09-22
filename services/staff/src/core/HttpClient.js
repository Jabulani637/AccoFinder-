'use strict';
const { CircuitBreaker } = require('./CircuitBreaker');
const { HttpError } = require('./HttpError');

/**
 * A connection error cannot tell "the peer never got it" from "the peer acted on it and
 * we lost the answer", so only a method that is safe to send twice gets the retry: a
 * repeated POST could notify a member twice or write something that was already written.
 */
const REPEATABLE = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);

/**
 * HttpClient — the one way this service talks to another service (§8): JSON in,
 * JSON out, never a shared database. Built on global fetch (Node 18+), so it adds
 * no dependency.
 *
 * Resilience rules it implements (ARCHITECTURE §9.1):
 *   - a short timeout on every call (AbortSignal),
 *   - exactly one retry, and only on a connection error (never on an HTTP status),
 *   - a circuit breaker per peer: after N consecutive transport failures the peer
 *     is open for a cool-off window and calls fail fast as 503 `*_unavailable`.
 *
 * A non-2xx answer is returned to the caller as {status, data} rather than thrown,
 * because "the endpoint does not exist yet" (404) is information the caller acts on.
 */
class HttpClient {
  constructor({ baseUrl, name = 'peer', timeoutMs = 2000, logger = null, threshold = 3, openMs = 15000, fetchImpl = null } = {}) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.name = name;
    this.timeoutMs = Math.max(200, timeoutMs);
    this.logger = logger;
    this.fetch = fetchImpl || ((url, init) => fetch(url, init));
    this.breaker = new CircuitBreaker({ name, threshold, openMs, logger });
    this.calls = { sent: 0, ok: 0, httpError: 0, transportError: 0, retried: 0, refused: 0 };
  }

  get available() {
    return this.breaker.available();
  }

  async request(method, path, { body = null, headers = {}, query = null, timeoutMs = null } = {}) {
    if (!this.breaker.available()) {
      this.calls.refused += 1;
      throw HttpError.unavailable(`${this.name} service is not responding — retry in a moment`, {
        peer: this.name, breaker: 'open',
      });
    }
    const url = this.urlFor(path, query);
    const limit = timeoutMs || this.timeoutMs;
    const verb = String(method).toUpperCase();
    const attempts = REPEATABLE.has(verb) ? 2 : 1;
    let lastError = null;

    for (let attempt = 0; attempt < attempts; attempt += 1) {
      this.calls.sent += 1;
      if (attempt > 0) {
        this.calls.retried += 1;
        await HttpClient.sleep(120 + Math.floor(Math.random() * 180));
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), limit);
      try {
        const response = await this.fetch(url, {
          method: verb,
          headers: {
            accept: 'application/json',
            ...(body === null ? {} : { 'content-type': 'application/json' }),
            ...headers,
          },
          body: body === null ? undefined : JSON.stringify(body),
          signal: controller.signal,
        });
        const data = await HttpClient.readJson(response);
        this.breaker.recordSuccess();
        if (response.status >= 400) this.calls.httpError += 1;
        else this.calls.ok += 1;
        return { status: response.status, data };
      } catch (err) {
        lastError = err;
        // AbortError means our own deadline fired; both are transport failures.
        this.calls.transportError += 1;
        if (this.logger) {
          this.logger.warn(`${this.name} ${method} ${path} attempt ${attempt + 1} failed: ${err.name || 'Error'} ${err.message}`);
        }
        // The budget is already spent; a second dial would double the wait it caps.
        if (err && (err.name === 'TimeoutError' || err.name === 'AbortError')) break;
      } finally {
        clearTimeout(timer);
      }
    }

    this.breaker.recordFailure();
    throw HttpError.unavailable(`${this.name} service is not reachable (${lastError ? lastError.message : 'transport error'})`, {
      peer: this.name,
    });
  }

  urlFor(path, query = null) {
    let url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    if (query && typeof query === 'object') {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value === null || value === undefined || value === '') continue;
        params.set(key, String(value));
      }
      const qs = params.toString();
      if (qs) url += (url.includes('?') ? '&' : '?') + qs;
    }
    return url;
  }

  /** A pause that can never hold the process open. */
  static sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (timer.unref) timer.unref();
    });
  }

  /** JSON body when the peer sends it; a text snippet otherwise (never throws). */
  static async readJson(response) {
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (err) {
      return { _raw: text.slice(0, 400) };
    }
  }

  get(path, headers = {}, opts = {}) {
    return this.request('GET', path, { headers, ...opts });
  }

  post(path, body = {}, headers = {}, opts = {}) {
    return this.request('POST', path, { body, headers, ...opts });
  }

  snapshot() {
    return { peer: this.name, base: this.baseUrl, ...this.breaker.snapshot(), ...this.calls };
  }
}

module.exports = { HttpClient };
