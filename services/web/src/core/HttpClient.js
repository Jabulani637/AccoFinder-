'use strict';

const http = require('http');
const https = require('https');
const { URL } = require('url');

const HttpError = require('./HttpError');
const ServiceUnavailableError = require('./ServiceUnavailableError');

/**
 * HttpClient — a small, dependency-free JSON client used for service-to-service
 * calls (services/web → services/chat, and → services/account via IdentityClient).
 * Node's built-in client is used on purpose: adding a third-party HTTP lib to a
 * four-dependency service is not worth it.
 *
 * Contract behaviour:
 *  - transport failure / timeout  → ServiceUnavailableError (502 page)
 *  - 4xx/5xx                      → returned as a normal response, caller decides
 *  - the caller's `cf_session` cookie is forwarded verbatim so the peer can run
 *    its own identity check against the account service (CONTRACTS §1).
 *
 * Resilience (ARCHITECTURE §9.1.2), the same three rules every service's peer client
 * enforces so a slow dependency degrades one feature instead of stalling the page:
 *  - a short timeout, `CF_HTTP_TIMEOUT_MS` (2 s default: a request path may not take
 *    longer to fail than a user is willing to wait for a page),
 *  - exactly ONE retry, jittered, and only for a method that is safe to send twice —
 *    a connection error can mean "it never arrived" or "it arrived and we lost the
 *    answer", so repeating an application mutation is not on the table,
 *  - a circuit breaker per peer, so a dead chat fails fast instead of hanging every
 *    Messages page behind a socket that will never answer.
 */
const REPEATABLE = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']);

class HttpClient {
  /**
   * @param {{baseUrl: string, name?: string, timeoutMs?: number, logger?: object,
   *          defaultHeaders?: object, breaker?: CircuitBreaker, retries?: number}} opts
   */
  constructor({ baseUrl, name = 'peer', timeoutMs = 2000, logger = null, defaultHeaders = {},
    breaker = null, retries = 1 }) {
    if (!baseUrl) throw new Error(`HttpClient("${name}") needs a baseUrl`);
    this.name = name;
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.timeoutMs = Math.max(200, Number(timeoutMs) || 2000);
    this.logger = logger;
    this.breaker = breaker;
    this.retries = Math.max(0, Number(retries) || 0);
    this.stats = { sent: 0, retried: 0, refused: 0 };
    this.defaultHeaders = { accept: 'application/json', ...defaultHeaders };
    this.origin = new URL(this.baseUrl);
    this.transport = this.origin.protocol === 'https:' ? https : http;
  }

  /**
   * @param {string} method
   * @param {string} path           e.g. `/api/conversations`
   * @param {{json?: object, raw?: Buffer, binary?: boolean, query?: object, headers?: object, cookie?: string, retries?: number}} [opts]
   *   `raw` sends the bytes it is given (with the caller's own `content-type`); `binary` keeps the
   *   reply as a Buffer in `body` instead of parsing it.
   * @returns {Promise<{status:number, ok:boolean, body:any, text:string, headers:object}>}
   */
  async request(method, path, opts = {}) {
    const verb = String(method).toUpperCase();
    if (this.breaker && !this.breaker.allow()) {
      this.stats.refused += 1;
      throw new ServiceUnavailableError(this.name, 'circuit breaker open');
    }
    const maxAttempts = REPEATABLE.has(verb)
      ? 1 + Math.max(0, Number.isFinite(Number(opts.retries)) ? Number(opts.retries) : this.retries)
      : 1;

    let last = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      this.stats.sent += 1;
      if (attempt > 0) {
        this.stats.retried += 1;
        await HttpClient.sleep(120 * attempt + Math.floor(Math.random() * 180));
      }
      try {
        const res = await this.#once(verb, path, opts);
        if (this.breaker) this.breaker.onSuccess();
        return res;
      } catch (err) {
        last = err;
        // A timeout has already spent the page's whole budget; dialling again would
        // double the wait the ≤2 s cap exists to prevent. Only a connection that never
        // opened is cheap enough to repeat.
        if (err && err.deadline) break;
      }
    }
    if (this.breaker) this.breaker.onFailure(last.causeMessage || last.message);
    throw last;
  }

  /**
   * One socket, one timeout. Rejects only when the peer could not be reached.
   *
   * Three body shapes, deliberately. `json` is the common one; `raw` exists for the role-application
   * form, whose multipart bytes must reach the account service exactly as the browser sent them —
   * the boundary is generated client-side, and re-encoding it here would mean owning a multipart
   * parser in a service that has no business being a file store. `stream` is the same promise without
   * holding the bytes: an issue report carries up to two video clips, and a buffered copy of 80 MB per
   * upload on a B1 core is how a page that should work turns into an out-of-memory restart.
   */
  #once(method, path, opts) {
    const target = this.buildUrl(path, opts.query);
    const streaming = opts.stream !== undefined && opts.stream !== null;
    const payload = streaming ? null : (opts.raw !== undefined && opts.raw !== null
      ? (Buffer.isBuffer(opts.raw) ? opts.raw : Buffer.from(opts.raw))
      : (opts.json === undefined ? null : Buffer.from(JSON.stringify(opts.json), 'utf8')));

    const headers = { ...this.defaultHeaders, ...(opts.headers || {}) };
    if (opts.cookie) headers.cookie = opts.cookie;
    if (payload) {
      if (opts.json !== undefined) headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    // A caller that pipes a browser body forwards the browser's own content-type (boundary included)
    // and content-length, so the peer sees the request it would have seen from the tab.
    if (streaming && !headers['content-type'] && opts.contentType) headers['content-type'] = opts.contentType;

    const wantsBytes = !!opts.binary;
    // A video upload is minutes of socket time on a phone connection, so the page's 2 s cap cannot apply
    // to it; the caller names the budget it needs and this client keeps its own default for everything else.
    const timeoutMs = Math.max(200, Number(opts.timeoutMs) || this.timeoutMs);
    const started = Date.now();
    let deadline = false;
    let answered = false;
    return new Promise((resolve, reject) => {
      const req = this.transport.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (target.protocol === 'https:' ? 443 : 80),
          path: `${target.pathname}${target.search}`,
          method,
          headers,
        },
        (res) => {
          // From here on the peer has given its answer; anything the upload socket does next is noise.
          answered = true;
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const status = res.statusCode || 0;
            let body;
            let text = '';
            if (wantsBytes) {
              // Bytes stay bytes. `toString('utf8')` on a PDF is not a loss you can detect at read
              // time: the file downloads, the browser calls it corrupt, and nothing in the log says why.
              body = Buffer.concat(chunks);
            } else {
              text = Buffer.concat(chunks).toString('utf8');
              body = HttpClient.parseBody(text, res.headers['content-type']);
            }
            if (status >= 500 && this.logger && !wantsBytes) {
              this.logger.warn(`${this.name} answered ${status}`, { path: target.pathname, ms: Date.now() - started });
            }
            resolve({ status, ok: status >= 200 && status < 300, body, text, headers: res.headers });
          });
        },
      );

      req.setTimeout(timeoutMs, () => {
        deadline = true;
        req.destroy(new Error(`${this.name} timed out after ${timeoutMs}ms`));
      });
      /**
       * A refusal that arrives while the body is still going up is the normal ending of a rejected
       * upload: multer stops reading at the 7th file or the wrong header, provider answers 422/415, and
       * the browser's pipe then dies on a socket nobody is reading. That broken pipe is NOT "the provider
       * is down", and reporting it that way would hide the one sentence the person needs to fix their
       * upload. So an error after `answered` is dropped, and the response we already have stands.
       */
      req.on('error', (err) => {
        if (answered) return;
        if (this.logger) this.logger.warn(`${this.name} request failed`, { path: target.pathname, message: err.message });
        const failure = new ServiceUnavailableError(this.name, err.message);
        failure.deadline = deadline;
        reject(failure);
      });
      if (streaming) {
        opts.stream.on('error', (err) => {
          if (answered) return;
          const failure = new ServiceUnavailableError(this.name, err.message);
          failure.deadline = deadline;
          reject(failure);
        });
        opts.stream.pipe(req);
      } else {
        if (payload) req.write(payload);
        req.end();
      }
    });
  }

  get(path, opts) { return this.request('GET', path, opts); }
  post(path, json, opts = {}) { return this.request('POST', path, { ...opts, json }); }
  put(path, json, opts = {}) { return this.request('PUT', path, { ...opts, json }); }

  /**
   * Like `request` but throws an HttpError for non-2xx, so callers can use
   * try/catch and still distinguish "upstream said no" from "upstream is down".
   */
  async json(method, path, opts = {}) {
    const res = await this.request(method, path, opts);
    if (!res.ok) {
      const envelope = res.body && res.body.error ? res.body.error : {};
      throw new HttpError(
        res.status === 404 ? 404 : res.status >= 500 ? 502 : res.status,
        envelope.code || `upstream_${this.name}_${res.status}`,
        envelope.message || `${this.name} rejected the request (${res.status})`,
      );
    }
    return res.body;
  }

  buildUrl(path, query) {
    const u = new URL(String(path).replace(/^([^/])/, '/$1'), this.origin.origin + this.origin.pathname.replace(/\/$/, ''));
    for (const [k, v] of Object.entries(query || {})) {
      if (v === undefined || v === null || v === '') continue;
      u.searchParams.set(k, String(v));
    }
    return u;
  }

  static parseBody(text, contentType) {
    if (!text) return null;
    if (contentType && String(contentType).includes('json')) {
      try { return JSON.parse(text); } catch { return { raw: text }; }
    }
    return { raw: text };
  }

  static sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (timer.unref) timer.unref();
    });
  }

  /** What /api/ready reports: an open breaker is a degradation, never an unreachable peer. */
  health() {
    return {
      name: this.name,
      timeout_ms: this.timeoutMs,
      ...this.stats,
      breaker: this.breaker ? this.breaker.stateJson() : null,
    };
  }
}

module.exports = HttpClient;
