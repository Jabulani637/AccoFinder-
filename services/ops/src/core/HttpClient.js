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

  /**
   * A binary read — the same breaker, deadline and single retry as `request()`, but the body comes back as bytes
   * instead of being JSON-parsed, because `readJson()` turns a PDF into `{_raw: '%PDF-1.7…'}` and the reviewer
   * gets a page of mojibake where the title deed should be.
   *
   * Only GET, and no `body` on the wire: this method exists so ops can proxy one file off a peer, and a repeat of
   * anything that could change state is exactly what `REPEATABLE` refuses to send twice.
   *
   * `maxBytes` is not politeness. The whole file is returned in memory, so a peer that answers with a hundred
   * megabytes would take this process down while somebody opened a document. `Content-Length` is trusted here for
   * one reason and one only: the peer is an AccoFinder service on a shared internal secret, not a host a member
   * controls, and `Response::file` sets the header from the bytes it is about to write
   * (services/account/src/Core/Response.php:66-79). The declared length is checked before anything is read and the
   * real length again after, so a wrong header costs a refusal rather than a false pass.
   *
   * A refused size is *returned*, not thrown: the caller renders "that document is larger than this console
   * reads", and an oversized file is not evidence that the peer is down, so the breaker stays out of it.
   *
   * @returns {Promise<{status:number, headers:Headers, buffer:Buffer|null, oversize:boolean}>}
   */
  async raw(path, headers = {}, { timeoutMs = null, maxBytes = null } = {}) {
    if (!this.breaker.available()) {
      this.calls.refused += 1;
      throw HttpError.unavailable(`${this.name} service is not responding — retry in a moment`, {
        peer: this.name, breaker: 'open',
      });
    }
    const url = this.urlFor(path);
    const limit = timeoutMs || this.timeoutMs;
    const ceiling = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : null;
    let lastError = null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      this.calls.sent += 1;
      if (attempt > 0) {
        this.calls.retried += 1;
        await HttpClient.sleep(120 + Math.floor(Math.random() * 180));
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), limit);
      try {
        const response = await this.fetch(url, {
          method: 'GET',
          headers: { accept: '*/*', ...headers },
          signal: controller.signal,
        });
        const declared = Number(response.headers.get('content-length') || 0);
        if (ceiling !== null && declared > ceiling) {
          this.calls.ok += 1;
          this.breaker.recordSuccess();
          return { status: response.status, headers: response.headers, buffer: null, oversize: true };
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        this.breaker.recordSuccess();
        if (response.status >= 400) this.calls.httpError += 1;
        else this.calls.ok += 1;
        return {
          status: response.status,
          headers: response.headers,
          buffer: ceiling !== null && buffer.length > ceiling ? null : buffer,
          oversize: ceiling !== null && buffer.length > ceiling,
        };
      } catch (err) {
        lastError = err;
        this.calls.transportError += 1;
        if (this.logger) {
          this.logger.warn(`${this.name} GET ${path} (bytes) attempt ${attempt + 1} failed: ${err.name || 'Error'} ${err.message}`);
        }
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
