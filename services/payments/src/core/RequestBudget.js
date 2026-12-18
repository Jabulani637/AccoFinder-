'use strict';

const { HttpError } = require('./HttpError');

/**
 * RequestBudget — a fixed per-caller allowance for the routes that ask a gateway for money.
 *
 * The door this closes: a checkout request is not free. `POST /api/mine/checkout` opens a
 * Paystack transaction, `POST /api/mine/rent/pay` asks the debit-order rail to pull from a
 * bank account, and `POST /api/mine/subscription` starts recurring billing. Each one costs a
 * vendor round-trip and each one leaves a row behind. The cookie guard in front of them proves
 * *who* is asking and nothing in this service proved they were asking at a sane rate, so one
 * signed-in member with a loop was a metered-bill generator and a chargeback risk, not a bug.
 *
 * It is the same shape the seeker desk uses for its map proxy (`services/web/src/middleware/
 * RequestBudget.js`) — a fixed window held in this process's memory, checked before the vendor
 * is dialled — for the same reason: it costs one Map lookup, it needs no new dependency, and it
 * makes no promise about identifying a caller behind a shared NAT.
 *
 * The key here is the **member id**, not the address. Checkout already requires a session, so an
 * id is available and it is the honest unit: a shared student house and a fibre line both hold
 * several people, and charging one flatmate's clicking to the whole street is how a rate limiter
 * becomes an outage. It is also the key an attacker cannot rotate without signing in again.
 *
 * Refusals answer 429 with `Retry-After`, and the code says so (`checkout_budget_exceeded`),
 * because "the gateway is throttling me" and "the gateway is down" are different things to fix.
 */
class RequestBudget {
  /**
   * @param {{name?: string, requests?: number, windowMs?: number, logger?: object,
   *          now?: () => number, code?: string, refusal?: string}} opts `requests` is the
   *          allowance per window; `code`/`refusal` name the 429 a caller reads.
   */
  constructor({ name = 'money', requests = 10, windowMs = 60000, logger = null, now = null,
    code = 'checkout_budget_exceeded', refusal = 'Too many payment attempts from you' } = {}) {
    this.name = name;
    this.limit = Math.max(1, Number(requests) || 10);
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
   * @param {string|number} key caller identity, normally `req.userId`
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

  /** Express middleware: throws 429 so the caller reads one error shape, whatever the door. */
  middleware(keyOf = RequestBudget.byUser) {
    return (req, res, next) => {
      const budget = this.take(keyOf(req));
      res.set('x-ratelimit-remaining', String(budget.remaining));
      if (budget.allowed) return next();
      res.set('retry-after', String(budget.retry_after_s));
      return next(new HttpError(429, this.code,
        `${this.refusal} — try again in ${budget.retry_after_s}s.`,
        { retry_after: budget.retry_after_s }));
    };
  }

  /**
   * The id the cookie guard put on the request. Reading an address here instead would let two
   * people in one house share one allowance, and reading anything the client sends would let a
   * script buy a fresh window by changing it.
   */
  static byUser(req) {
    return req.userId || (req.user && req.user.id) || 'unknown';
  }
}

module.exports = { RequestBudget };
