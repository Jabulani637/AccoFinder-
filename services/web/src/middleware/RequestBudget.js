'use strict';

const HttpError = require('../core/HttpError');

/**
 * RequestBudget — a fixed per-caller allowance for the endpoints that spend someone
 * else's money.
 *
 * `/api/maps/*` is a proxy to a metered vendor, open to any visitor with a browser. Without
 * a ceiling, one script asking for addresses in a loop turns the platform's Mapbox token
 * into a free geocoder and the bill lands here — so the call is refused before the socket
 * opens, not after the quota is gone.
 *
 * A fixed window per IP is deliberately blunt: it is enough to stop a loop, costs one Map
 * lookup per request, and does not pretend to identify a caller behind a shared NAT. When
 * the window is exhausted the answer is 429 with a `Retry-After` the page can show, because
 * "the map is busy" is a different fix for a developer than "the map is down".
 */
class RequestBudget {
  /**
   * @param {{name?: string, requests?: number, windowMs?: number, logger?: object,
   *          now?: () => number, code?: string, refusal?: string}} opts `requests` is per
   *          window; `code`/`refusal` name the 429 for budgets that are not the map.
   */
  constructor({ name = 'peer', requests = 30, windowMs = 60000, logger = null, now = null,
    code = 'map_budget_exceeded', refusal = 'Too many map lookups from here' } = {}) {
    this.name = name;
    this.limit = Math.max(1, Number(requests) || 30);
    this.windowMs = Math.max(1000, Number(windowMs) || 60000);
    this.logger = logger;
    this.code = code;
    this.refusal = refusal;
    this.now = now || (() => Date.now());
    /** @type {Map<string, {count: number, until: number}>} */
    this.windows = new Map();
    this.stats = { allowed: 0, refused: 0 };
  }

  /**
   * @param {string} key caller identity, normally the client IP
   * @returns {{allowed: boolean, remaining: number, retry_after_s: number}}
   */
  take(key) {
    const id = String(key || 'unknown');
    const at = this.now();
    const open = this.windows.get(id);
    if (!open || open.until <= at) {
      this.#sweep(at);
      this.windows.set(id, { count: 1, until: at + this.windowMs });
      this.stats.allowed += 1;
      return { allowed: true, remaining: this.limit - 1, retry_after_s: 0 };
    }
    if (open.count >= this.limit) {
      this.stats.refused += 1;
      const retry = Math.ceil((open.until - at) / 1000);
      if (this.logger) this.logger.warn(`${this.name} budget exhausted`, { caller: id, retry_after_s: retry });
      return { allowed: false, remaining: 0, retry_after_s: retry };
    }
    open.count += 1;
    this.stats.allowed += 1;
    return { allowed: true, remaining: this.limit - open.count, retry_after_s: 0 };
  }

  /** The sweep keeps a caller who stopped asking from holding the Map open forever. */
  #sweep(at) {
    if (this.windows.size < 512) return;
    for (const [key, window] of this.windows) {
      if (window.until <= at) this.windows.delete(key);
    }
  }

  /** Express middleware: throws 429 so the service's error page is the one a caller sees. */
  middleware(keyOf = RequestBudget.byIp) {
    return (req, res, next) => {
      const budget = this.take(keyOf(req));
      res.set('x-ratelimit-remaining', String(budget.remaining));
      if (budget.allowed) return next();
      res.set('retry-after', String(budget.retry_after_s));
      return next(new HttpError(429, this.code,
        `${this.refusal} — try again in ${budget.retry_after_s}s.`));
    };
  }

  /**
   * `req.ip` is the only key: Express resolves it through `trust proxy`, so a caller
   * cannot rotate a header to buy a fresh window. Reading `x-forwarded-for` directly
   * here would hand every script an unlimited budget.
   */
  static byIp(req) {
    return String(req.ip || 'unknown');
  }
}

module.exports = RequestBudget;
