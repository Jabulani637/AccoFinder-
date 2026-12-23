'use strict';
const http = require('node:http');
const https = require('node:https');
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
 *
 * Two body shapes, not one. `body` is JSON, which is almost every call here; `stream` pipes a browser
 * request straight through to the peer without holding its bytes, which is how a host's reply reaches
 * provider with a clip attached (§ thread). See `request()`.
 */
class HttpClient {
  /** The budget a piped upload gets: minutes of socket on a phone connection, not the desk's 2 s page cap. */
  static UPLOAD_TIMEOUT_MS = 120000;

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
   * @param {{method?: string, body?: object, headers?: object, stream?: object, timeoutMs?: number}} [options]
   *   `stream` is a Node readable (an incoming browser request) whose bytes are piped to the peer as the
   *   request body, with the caller's own `content-type`/`content-length` headers. It exists for the issue
   *   thread's replies: a host attaches a clip, and a service that buffers 25 MB per upload on the core that
   *   renders its desk is one busy evening away from a restart. Pass it instead of `body`.
   * @returns {Promise<{status: number, ok: boolean, data: object}>}
   */
  async request(route, { method = 'GET', body, headers = {}, stream = null, timeoutMs = 0 } = {}) {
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
        const result = stream
          ? await this.#pipe(route, verb, headers, stream, Number(timeoutMs) || 0)
          : await this.#once(route, verb, body, headers);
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

  /**
   * The streaming face: `node:http` rather than fetch, because fetch cannot hand back a response that
   * arrived while the body was still going up. That case is the ordinary ending of a refused upload —
   * provider stops reading at the 7th file, answers 422, and the browser's pipe then dies on a socket
   * nobody is draining. Reported as a connection failure it reads "the maintenance service is not
   * responding", which is the sentence that sends a host reloading instead of cropping a photo.
   */
  async #pipe(route, method, headers, stream, timeoutMs) {
    const target = new URL(`${this.baseUrl}${route}`);
    const transport = target.protocol === 'https:' ? https : http;
    const budget = Math.max(1000, timeoutMs || HttpClient.UPLOAD_TIMEOUT_MS);
    return new Promise((resolve, reject) => {
      let answered = false;
      let deadline = false;
      const req = transport.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (target.protocol === 'https:' ? 443 : 80),
          path: `${target.pathname}${target.search}`,
          method,
          headers: { Accept: 'application/json', ...headers },
        },
        (res) => {
          answered = true;
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const status = res.statusCode || 0;
            const text = Buffer.concat(chunks).toString('utf8');
            let data = {};
            if (text) {
              try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 500) }; }
            }
            resolve({ status, ok: status >= 200 && status < 300, data });
          });
        }
      );
      req.setTimeout(budget, () => {
        deadline = true;
        req.destroy(new Error(`${this.name} upload timed out after ${budget}ms`));
      });
      req.on('error', (err) => {
        if (answered) return;
        Logger.warn(`${this.name} stream failed ${method} ${route}: ${err.message}`);
        const failure = HttpError.upstream(`${this.name} service is not responding`);
        failure.deadline = deadline;
        reject(failure);
      });
      stream.on('error', (err) => {
        if (answered) return;
        const failure = HttpError.upstream(`${this.name} upload could not be read: ${err.message}`);
        failure.deadline = deadline;
        reject(failure);
      });
      stream.pipe(req);
    });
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

  /**
   * A GET that answers with bytes instead of JSON — the lease desk's PDF, which is the only thing this service
   * reads from a peer that is not a document about a document.
   *
   * Same shape as ops' own `core/HttpClient.raw()`, on purpose: the estate already has a word for this call and a
   * set of rules attached to it. A wildcard `Accept` rather than `application/json`; a declared `content-length`
   * checked before a single byte is read, so a peer that answers 200 with 400 MB is refused without being
   * downloaded; and the real length checked again afterwards, because a chunked answer declares nothing.
   *
   * Oversize is returned, not thrown, and it still counts as a successful call: a file that is too big to show is
   * the peer working exactly as configured, and reporting it to the breaker would turn one host's 60 MB scan into a
   * desk that fails fast for everybody.
   *
   * One attempt, unlike `request()`. The caller is mid-render and a retry on a peer that just refused the socket
   * doubles the wait the timeout exists to bound; the breaker is the recovery mechanism, not a second try.
   *
   * @param {string} route
   * @param {object} [headers]
   * @param {{maxBytes?: number, timeoutMs?: number}} [options]
   * @returns {Promise<{status:number, ok:boolean, headers:Headers, buffer:Buffer|null, oversize:boolean}>}
   */
  async raw(route, headers = {}, { maxBytes = null, timeoutMs = 0 } = {}) {
    if (this.breaker && !this.breaker.allow()) {
      this.stats.refused += 1;
      throw HttpError.upstream(`${this.name} service is not responding (circuit breaker open)`);
    }
    const budget = Math.max(1000, Number(timeoutMs) || this.timeoutMs);
    const ceiling = Number.isFinite(maxBytes) && Number(maxBytes) > 0 ? Math.floor(Number(maxBytes)) : null;
    let response = null;
    let last = null;
    try {
      response = await fetch(`${this.baseUrl}${route}`, {
        method: 'GET',
        headers: { Accept: '*/*', ...headers },
        redirect: 'manual',
        signal: AbortSignal.timeout(budget),
      });
    } catch (err) {
      last = err;
    }
    if (last) {
      Logger.warn(`${this.name} raw read failed GET ${route}: ${last.message}`);
      if (this.breaker) this.breaker.onFailure(last.message);
      const failure = HttpError.upstream(`${this.name} service is not responding`);
      failure.deadline = last.name === 'TimeoutError' || last.name === 'AbortError';
      throw failure;
    }
    this.stats.sent += 1;
    const declared = Number(response.headers.get('content-length')) || 0;
    if (ceiling && declared > ceiling) {
      if (this.breaker) this.breaker.onSuccess();
      return { status: response.status, ok: response.ok, headers: response.headers, buffer: null, oversize: true };
    }
    const buffer = Buffer.from(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
    if (this.breaker) this.breaker.onSuccess();
    if (ceiling && buffer.length > ceiling) {
      return { status: response.status, ok: response.ok, headers: response.headers, buffer: null, oversize: true };
    }
    return { status: response.status, ok: response.ok, headers: response.headers, buffer, oversize: false };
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
