'use strict';

const HttpError = require('../core/HttpError');

/**
 * ApiGuard — the CSRF rule from CONVENTIONS:
 * "SameSite=Lax cookie + `X-Requested-With: fetch` required on all
 * state-changing JSON APIs".
 *
 * Applied to `/api/*` mutating verbs only. Same-origin browser requests always
 * send the header (set by our `cfApi` helper and by the explicit fetch calls in
 * public/js), a cross-site form post cannot set it and a cross-site XHR cannot
 * send the Lax cookie — so the two defences stack.
 */
class ApiGuard {
  /** @param {{logger?: object}} deps */
  constructor({ logger } = {}) {
    this.logger = logger;
    this.MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  }

  static HEADER = 'x-requested-with';
  static ALLOWED = new Set(['fetch', 'xmlhttprequest']);

  middleware() {
    return (req, res, next) => {
      if (!this.MUTATING.has(String(req.method).toUpperCase())) return next();
      const value = String(req.headers[ApiGuard.HEADER] || '').toLowerCase();
      if (ApiGuard.ALLOWED.has(value)) return next();
      if (this.logger) this.logger.warn('rejected state-changing API call without X-Requested-With', {
        method: req.method, path: req.path, origin: req.headers.origin || '',
      });
      return next(new HttpError(403, 'csrf_check_failed',
        'This request must be made from the page (missing X-Requested-With: fetch).'));
    };
  }
}

module.exports = ApiGuard;
