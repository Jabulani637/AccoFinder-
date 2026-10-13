'use strict';
const { Http } = require('../core/Http');
const { HttpError } = require('../core/HttpError');

/**
 * Shared controller behaviour: one handler can serve both an HTML form post and a JSON API
 * call (content negotiation), so each portal action is implemented exactly once.
 */
class Controller {
  /** @param {object} deps injected services/core collaborators */
  constructor(deps = {}) {
    Object.assign(this, deps);
  }

  wantsJson(req) { return Http.wantsJson(req); }

  user(req) {
    if (!req.user) throw HttpError.unauthenticated();
    return req.user;
  }

  /** Success: JSON body for API calls, flash + redirect for form posts. */
  done(req, res, { json, status = 200, message = null, type = 'success', redirect = null } = {}) {
    if (this.wantsJson(req)) {
      // A browser reads this sentence in its flash strip; a phone has only this body. Without it
      // every interface would write its own account of what the write did — and drift.
      const carries = json && typeof json === 'object' && !Array.isArray(json);
      const body = carries && message && json.message === undefined ? { ...json, message } : (json ?? { ok: true });
      return Http.ok(res, body, status);
    }
    if (message) req.flash(message, type);
    return res.redirect(redirect || Http.back(req, res, '/'));
  }

  /** Failure: propagate to the JSON error handler, or flash + redirect for form posts. */
  async fail(req, res, err, { redirect = null } = {}) {
    if (this.wantsJson(req)) throw err instanceof HttpError ? err : HttpError.badRequest(err.message);
    req.flash(err.message || 'Something went wrong', 'error');
    return res.redirect(redirect || Http.back(req, res, '/'));
  }

  static id(raw) {
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  /** Route params must be positive integers; anything else is a 400 before any SQL runs. */
  static requireId(raw) {
    const n = Controller.id(raw);
    if (n === null) throw HttpError.badRequest('Expected a numeric id');
    return n;
  }

  /** Ids are BIGINT strings from pg; compare loosely but explicitly. */
  static sameId(a, b) {
    return a !== undefined && a !== null && b !== undefined && b !== null && String(a) === String(b);
  }
}

module.exports = { Controller };
