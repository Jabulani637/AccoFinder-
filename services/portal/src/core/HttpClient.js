'use strict';
const { HttpError } = require('./HttpError');
const { Logger } = require('./Logger');

/**
 * A connection error cannot tell "the peer never got it" from "the peer acted on it and
 * we lost the answer", so only a method that is safe to send twice gets the retry.
 */
const REPEATABLE = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);

/**
 * Minimal JSON HTTP client used for service-to-service calls (portal -> chat).
 * Network/timeout failures become 502 `upstream_unavailable` so callers can flash a retry hint.
 *
 * Resilience (ARCHITECTURE §9.1.2), the same three rules every service's peer client
 * enforces so a slow dependency degrades one feature instead of stalling the page:
 *  - a short timeout, `CF_HTTP_TIMEOUT_MS` (2 s: a request path may not take longer to
 *    fail than a landlord is willing to wait for a dashboard),
 *  - exactly ONE retry, jittered, and only on a connection error for a repeatable
 *    method — see `REPEATABLE` above,
 *  - a circuit breaker per peer, so a dead chat fails fast instead of hanging every
 *    Messages page behind a socket that will never answer.
 *
 * An HTTP status answers both ways: a 500 proves the peer is alive, so it is returned to
 * the caller as a normal result and never retried and never counted as a breaker failure.
 */
class HttpClient {
  /**
   * @param {{baseUrl: string, timeoutMs?: number, name?: string,
   *          breaker?: CircuitBreaker, retries?: number}} [options]
   */
  constructor({ baseUrl, timeoutMs = 2000, name = 'upstream', breaker = null, retries = 1 } = {}) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.timeoutMs = Math.max(200, Number(timeoutMs) || 2000);
    this.name = name;
    this.breaker = breaker;
    this.retries = Math.max(0, Number(retries) || 0);
    this.stats = { sent: 0, retried: 0, refused: 0 };
  }

  /**
   * @param {string} route path starting with '/'
   * @param {{method?: string, body?: object, headers?: object}} [options]
   * @returns {Promise<{status: number, ok: boolean, data: object}>}
   */
  async request(route, { method = 'GET', body, headers = {} } = {}) {
    const verb = String(method).toUpperCase();
    if (this.breaker && !this.breaker.allow()) {
      this.stats.refused += 1;
      throw HttpError.upstream(`${this.name} service is not responding (circuit breaker open)`);
    }
    const attempts = REPEATABLE.has(verb) ? 1 + this.retries : 1;

    let last = null;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      this.stats.sent += 1;
      if (attempt > 0) {
        this.stats.retried += 1;
        // eslint-disable-next-line no-await-in-loop
        await HttpClient.sleep(120 * attempt + Math.floor(Math.random() * 180));
      }
      try {
        // eslint-disable-next-line no-await-in-loop
        const result = await this.#once(route, verb, body, headers);
        if (this.breaker) this.breaker.onSuccess();
        return result;
      } catch (err) {
        last = err;
        // A timeout has already spent the page's whole budget; dialling again would
        // double the wait the ≤2 s cap exists to prevent. Only a connection that never
        // opened is cheap enough to repeat.
        if (err && err.deadline) break;
      }
    }
    if (this.breaker) this.breaker.onFailure(last.message);
    throw last;
  }

  /** One socket, one timeout. Rejects only when the peer could not be reached. */
  async #once(route, method, body, headers) {
    const url = `${this.baseUrl}${route}`;
    const init = {
      method,
      headers: { Accept: 'application/json', ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response;
    try {
      response = await fetch(url, init);
    } catch (err) {
      Logger.warn(`${this.name} unreachable ${method} ${route}: ${err.message}`);
      const failure = HttpError.upstream(`${this.name} service is not responding`);
      // AbortSignal.timeout surfaces as a TimeoutError, not a connection error.
      failure.deadline = err.name === 'TimeoutError' || err.name === 'AbortError';
      throw failure;
    }
    const text = await response.text().catch(() => '');
    let data = {};
    if (text) {
      try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
    }
    return { status: response.status, ok: response.ok, data };
  }

  post(route, body, headers) { return this.request(route, { method: 'POST', body, headers }); }
  get(route, headers) { return this.request(route, { headers }); }

  /** What /api/ready reports: an open breaker is a degradation, never an unreachable peer. */
  health() {
    return {
      name: this.name,
      timeout_ms: this.timeoutMs,
      ...this.stats,
      breaker: this.breaker ? this.breaker.stateJson() : null,
    };
  }

  static sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (timer.unref) timer.unref();
    });
  }
}

module.exports = { HttpClient };
