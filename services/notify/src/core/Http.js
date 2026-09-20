'use strict';

/**
 * Http — one tiny JSON-over-HTTP helper for outbound calls, so every peer call
 * in this service has the same bounded timeout and the same error shape
 * (`{status, body, problem}` — never a thrown socket error leaking into a route).
 *
 * docs/ARCHITECTURE.md §9.2: ≤2 s for request-path calls, one retry with jitter
 * on CONNECTION errors only (never on 4xx).
 */
class Http {
  constructor({ timeoutMs = 2000, retries = 1, logger = null, fetchImpl = null } = {}) {
    this.timeoutMs = Number(timeoutMs) || 2000;
    this.retries = Number.isFinite(retries) ? retries : 1;
    this.logger = logger;
    this.fetch = fetchImpl || ((url, init) => fetch(url, init));
  }

  static isTransient(problem) {
    return !problem || /^(timeout|abort|network|fetch failed|ECONN|ENOTFOUND|EHOST|EAI_AGAIN)/i.test(String(problem));
  }

  /**
   * @param {string} url
   * @param {{method?:string, headers?:object, body?:any, timeoutMs?:number, retries?:number}} [opts]
   * @returns {Promise<{status:number, body:any, problem:string|null, raw:string|null}>}
   *          status 0 + problem = transport failure (caller decides the fallback).
   */
  async request(url, opts = {}) {
    const attempts = Math.max(1, (opts.retries === undefined ? this.retries : opts.retries) + 1);
    let last = { status: 0, body: null, problem: 'no attempt' };
    for (let i = 0; i < attempts; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      last = await this.attempt(url, opts);
      if (last.status !== 0 || !Http.isTransient(last.problem) || i === attempts - 1) return last;
      const backoff = 60 + Math.round(Math.random() * 140);
      if (this.logger) this.logger.warn(`${opts.method || 'GET'} ${url} → ${last.problem}, retrying once in ${backoff}ms`);
      // eslint-disable-next-line no-await-in-loop, no-promise-executor-return
      await new Promise((resolve) => setTimeout(resolve, backoff));
    }
    return last;
  }

  async attempt(url, opts = {}) {
    const timeoutMs = opts.timeoutMs || this.timeoutMs;
    const headers = { Accept: 'application/json', ...(opts.headers || {}) };
    const init = {
      method: opts.method || 'GET',
      headers,
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (opts.body !== undefined) {
      if (typeof opts.body === 'string') init.body = opts.body;
      else {
        init.body = JSON.stringify(opts.body);
        if (!headers['Content-Type'] && !headers['content-type']) headers['Content-Type'] = 'application/json';
      }
    }
    try {
      const res = await this.fetch(url, init);
      const raw = await res.text().catch(() => '');
      let body = null;
      if (raw) {
        try { body = JSON.parse(raw); } catch (err) { body = { raw: raw.slice(0, 200) }; }
      }
      return { status: res.status, body, problem: null, raw };
    } catch (err) {
      const name = err && err.name;
      const problem = name === 'TimeoutError' || name === 'AbortError'
        ? 'timeout'
        : (err && err.cause && err.cause.code) || (err && err.message) || 'network';
      return { status: 0, body: null, problem: String(problem).slice(0, 160), raw: null };
    }
  }

  get(url, opts = {}) { return this.request(url, { ...opts, method: 'GET' }); }

  post(url, body, opts = {}) { return this.request(url, { ...opts, method: 'POST', body }); }
}

module.exports = { Http };
