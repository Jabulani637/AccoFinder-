'use strict';
const { HttpError } = require('./HttpError');
const { Logger } = require('./Logger');

/**
 * Minimal JSON HTTP client used for service-to-service calls (portal -> chat).
 * Network/timeout failures become 502 `upstream_unavailable` so callers can flash a retry hint.
 */
class HttpClient {
  constructor({ baseUrl, timeoutMs = 5000, name = 'upstream' } = {}) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.name = name;
  }

  /**
   * @param {string} route path starting with '/'
   * @param {{method?: string, body?: object, headers?: object}} [options]
   * @returns {Promise<{status: number, ok: boolean, data: object}>}
   */
  async request(route, { method = 'GET', body, headers = {} } = {}) {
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
      throw HttpError.upstream(`${this.name} service is not responding`);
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
}

module.exports = { HttpClient };
