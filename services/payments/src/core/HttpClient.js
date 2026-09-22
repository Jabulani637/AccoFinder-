'use strict';
const { PeerUnavailableError } = require('./PeerUnavailableError');

/**
 * A connection error cannot tell "the peer never got it" from "the peer acted on it and
 * we lost the answer", so only a method that is safe to send twice gets the retry. Here
 * that is not a nicety: a repeated POST could be a second payout transfer, a second
 * notification, or a charge marked billed twice.
 */
const REPEATABLE = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);

/**
 * HttpClient — the one way this service makes an outbound JSON call (identity, the
 * notification engine, the Paystack REST API). Built on Node's global fetch: this is a
 * four-dependency service and an HTTP library is not worth it (same call as services/web).
 *
 * ARCHITECTURE §9.2 rule 2, in code:
 *   - timeout: AbortSignal.timeout(timeoutMs) — ≤ 2 s for request-path peers
 *     (CF_IDENTITY_TIMEOUT_MS / CF_HTTP_TIMEOUT_MS), configurable for the gateway
 *     because a payment initiation is allowed to take longer than a page render;
 *   - ONE retry with jitter, and only on a connection error for a repeatable method —
 *     never on an HTTP status, never after our own timeout, never a POST;
 *   - a circuit breaker per peer, so a dead Paystack fails fast instead of hanging
 *     every checkout request.
 *
 * 4xx/5xx come back as normal responses (the caller decides what they mean for the
 * ledger); only "the peer could not be reached" throws, and it always throws the same
 * PeerUnavailableError so /api/ready can report which dependency is sick.
 */
class HttpClient {
  /**
   * @param {{baseUrl:string, name?:string, timeoutMs?:number, logger?:object,
   *          breaker?:CircuitBreaker, defaultHeaders?:object, retries?:number,
   *          fetchImpl?:function, redactHeaders?:string[]}} opts
   */
  constructor({ baseUrl, name = 'peer', timeoutMs = 2000, logger = null, breaker = null,
    defaultHeaders = {}, retries = 1, fetchImpl = null,
    redactHeaders = ['authorization', 'x-paystack-signature'] }) {
    if (!baseUrl) throw new Error(`HttpClient("${name}") needs a baseUrl`);
    this.name = name;
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.logger = logger;
    this.breaker = breaker;
    this.retries = retries;
    this.fetch = fetchImpl || ((url, init) => fetch(url, init));
    this.redactHeaders = redactHeaders;
    this.defaultHeaders = { accept: 'application/json', ...defaultHeaders };
  }

  /**
   * @param {string} method
   * @param {string} path         '/transaction/initialize' or a full URL-safe path
   * @param {{json?:any, form?:URLSearchParams, query?:object, headers?:object,
   *          body?:string, contentType?:string}} [opts]
   * @returns {Promise<{status:number, ok:boolean, body:any, text:string, headers:object, attempts:number}>}
   * @throws {PeerUnavailableError} transport failure, timeout or an open breaker
   */
  async request(method, path, opts = {}) {
    const url = this.buildUrl(path, opts.query);
    if (this.breaker && !this.breaker.allow()) {
      throw new PeerUnavailableError(this.name, 'circuit breaker open', { breakerOpen: true });
    }
    const headers = { ...this.defaultHeaders, ...(opts.headers || {}) };
    let payload = null;
    if (opts.json !== undefined) {
      payload = JSON.stringify(opts.json);
      headers['content-type'] = opts.contentType || 'application/json';
    } else if (typeof opts.body === 'string') {
      payload = opts.body;
      headers['content-type'] = opts.contentType || 'text/plain; charset=utf-8';
    } else if (opts.form) {
      payload = String(opts.form);
      headers['content-type'] = 'application/x-www-form-urlencoded';
    }

    let lastError = null;
    const verb = String(method).toUpperCase();
    const maxAttempts = REPEATABLE.has(verb) ? this.retries + 1 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (attempt > 0) {
        // One retry, jittered, only ever reached for a connection error on a repeatable method.
        await HttpClient.sleep(120 * attempt + Math.floor(Math.random() * 180));
      }
      try {
        const res = await this.fetch(url, {
          method: verb,
          headers,
          body: payload,
          redirect: 'manual',
          cache: 'no-store',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const text = await res.text().catch(() => '');
        const parsed = HttpClient.parseBody(text, res.headers.get('content-type'));
        if (res.status >= 500 && this.breaker) this.breaker.onFailure(`${this.name} answered ${res.status}`);
        else if (this.breaker) this.breaker.onSuccess();
        if (res.status >= 500 && this.logger) {
          this.logger.warn(`${this.name} answered ${res.status}`, { path, attempts: attempt + 1 });
        }
        return {
          status: res.status,
          ok: res.status >= 200 && res.status < 300,
          body: parsed,
          text,
          headers: res.headers,
          attempts: attempt + 1,
        };
      } catch (err) {
        const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
        lastError = new PeerUnavailableError(this.name, timedOut ? `timeout after ${this.timeoutMs}ms` : (err && err.message) || 'unreachable');
        // The budget is already spent; a second dial would double the wait the cap exists for.
        if (timedOut) break;
      }
    }
    if (this.breaker) this.breaker.onFailure(lastError.cause || 'unreachable');
    if (this.logger) this.logger.warn(`${this.name} unreachable`, { path, reason: lastError.cause });
    throw lastError;
  }

  get(path, opts) { return this.request('GET', path, opts); }
  post(path, json, opts = {}) { return this.request('POST', path, { ...opts, json }); }
  put(path, json, opts = {}) { return this.request('PUT', path, { ...opts, json }); }
  del(path, opts) { return this.request('DELETE', path, opts); }

  buildUrl(path, query) {
    const base = /^https?:\/\//.test(String(path)) ? String(path) : `${this.baseUrl}/${String(path).replace(/^\/+/, '')}`;
    const url = new URL(base);
    for (const [k, v] of Object.entries(query || {})) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  static parseBody(text, contentType) {
    if (!text) return null;
    if (contentType && String(contentType).includes('json')) {
      try { return JSON.parse(text); } catch (err) { return { raw: text.slice(0, 500) }; }
    }
    return { raw: text.slice(0, 500) };
  }

  static sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

module.exports = { HttpClient };
