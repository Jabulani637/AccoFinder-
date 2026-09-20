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
 */
class HttpClient {
  /**
   * @param {{baseUrl: string, name?: string, timeoutMs?: number, logger?: object, defaultHeaders?: object}} opts
   */
  constructor({ baseUrl, name = 'peer', timeoutMs = 4000, logger = null, defaultHeaders = {} }) {
    if (!baseUrl) throw new Error(`HttpClient("${name}") needs a baseUrl`);
    this.name = name;
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.logger = logger;
    this.defaultHeaders = { accept: 'application/json', ...defaultHeaders };
    this.origin = new URL(this.baseUrl);
    this.transport = this.origin.protocol === 'https:' ? https : http;
  }

  /**
   * @param {string} method
   * @param {string} path           e.g. `/api/conversations`
   * @param {{json?: object, query?: object, headers?: object, cookie?: string}} [opts]
   * @returns {Promise<{status:number, ok:boolean, body:any, text:string, headers:object}>}
   */
  request(method, path, opts = {}) {
    const target = this.buildUrl(path, opts.query);
    const payload = opts.json === undefined ? null : Buffer.from(JSON.stringify(opts.json), 'utf8');

    const headers = { ...this.defaultHeaders, ...(opts.headers || {}) };
    if (opts.cookie) headers.cookie = opts.cookie;
    if (payload) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }

    const started = Date.now();
    return new Promise((resolve, reject) => {
      const req = this.transport.request(
        {
          protocol: target.protocol,
          hostname: target.hostname,
          port: target.port || (target.protocol === 'https:' ? 443 : 80),
          path: `${target.pathname}${target.search}`,
          method: String(method).toUpperCase(),
          headers,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            const status = res.statusCode || 0;
            const body = HttpClient.parseBody(text, res.headers['content-type']);
            if (status >= 500 && this.logger) {
              this.logger.warn(`${this.name} answered ${status}`, { path: target.pathname, ms: Date.now() - started });
            }
            resolve({ status, ok: status >= 200 && status < 300, body, text, headers: res.headers });
          });
        },
      );

      req.setTimeout(this.timeoutMs, () => {
        req.destroy(new Error(`${this.name} timed out after ${this.timeoutMs}ms`));
      });
      req.on('error', (err) => {
        if (this.logger) this.logger.warn(`${this.name} request failed`, { path: target.pathname, message: err.message });
        reject(new ServiceUnavailableError(this.name, err.message));
      });
      if (payload) req.write(payload);
      req.end();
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
}

module.exports = HttpClient;
