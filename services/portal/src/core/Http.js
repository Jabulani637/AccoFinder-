'use strict';
const { HttpError } = require('./HttpError');

/**
 * Router/response helpers (framework layer):
 *  - async route wrapping
 *  - JSON vs HTML content negotiation for endpoints that serve both a form post and an API call
 *  - the CSRF guard required by CONTRACTS §4 on state-changing JSON APIs
 *  - uniform error bodies
 */
class Http {
  static AJAX_HEADER = 'X-Requested-With';
  static AJAX_VALUE = 'fetch';
  static WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

  /** Async handler wrapper so thrown errors reach the error middleware. */
  static wrap(handler) {
    return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
  }

  /** Marks a route as the JSON API flavour of a shared handler. */
  static markApi(req, res, next) {
    req.isApi = true;
    next();
  }

  /** True when the client expects JSON (API mount, ajax header, or Accept negotiation). */
  static wantsJson(req) {
    if (req.isApi) return true;
    if (req.get(Http.AJAX_HEADER)?.toLowerCase() === Http.AJAX_VALUE) return true;
    const accept = req.get('Accept') || '';
    return !/text\/html/.test(accept) && /application\/json/.test(accept);
  }

  /** CONTRACTS §1/§4: SameSite=Lax cookie + X-Requested-With: fetch on state-changing JSON APIs. */
  static ajaxGuard(req, res, next) {
    if (!Http.WRITE_METHODS.has(req.method)) return next();
    if (!Http.wantsJson(req)) return next();
    if (req.get(Http.AJAX_HEADER)?.toLowerCase() !== Http.AJAX_VALUE) {
      return Http.fail(res, 403, 'csrf_header_missing', `${Http.AJAX_HEADER}: ${Http.AJAX_VALUE} required for JSON APIs`);
    }
    next();
  }

  static ok(res, payload = {}, status = 200) {
    res.status(status).json(payload);
  }

  /** {"error": {"code", "message"}} per CONTRACTS §4 (plus optional details). */
  static fail(res, status, code, message, details) {
    const error = { code, message };
    if (details) error.details = details;
    res.status(status).json({ error });
  }

  /** Redirect back to the referring portal page when it is the same service host. */
  static back(req, res, fallback = '/') {
    const referer = req.get('Referer');
    if (referer) {
      try {
        if (new URL(referer).host === String(req.headers.host || '').toLowerCase()) return res.redirect(referer);
      } catch { /* ignore malformed referer */ }
    }
    res.redirect(fallback);
  }

  /** 302 to the account service login page with ?next= back to this portal URL. */
  static redirectToLogin(req, res, { accountUrl, selfUrl }) {
    const target = `${selfUrl}${req.originalUrl}`;
    res.redirect(`${accountUrl}/login?next=${encodeURIComponent(target)}`);
  }
}

module.exports = { Http, HttpError };
