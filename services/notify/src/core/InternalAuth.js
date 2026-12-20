'use strict';
const crypto = require('crypto');
const { HttpError } = require('./HttpError');

/**
 * InternalAuth — machine-to-machine guard for the endpoints other services call
 * (CONTRACTS §8: header `X-Internal-Token: <CF_INTERNAL_SECRET>` required, plus
 * `X-Acting-User: <id>` for audit).
 *
 * Status split, and why:
 *   header absent            → 401 `unauthenticated`  (CONTRACTS §8: "401 otherwise")
 *   header present but wrong → 403 `bad_internal_token` (the code the account
 *                              service's own internal guard already returns, so
 *                              consumers see one shape across the platform)
 *
 * These routes are exempt from the `X-Requested-With: fetch` CSRF rule because a
 * machine caller has no browser cookie to exploit — the shared secret is the
 * credential (same exemption as services/account's /api/internal/*).
 */
class InternalAuth {
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
  }

  static timingSafeEqual(a, b) {
    const bufA = Buffer.from(String(a), 'utf8');
    const bufB = Buffer.from(String(b), 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  }

  requireToken() {
    return (req, res, next) => {
      const given = String(req.get('x-internal-token') || '');
      const expected = this.config.internalSecret;
      if (!expected) {
        // Refusing to run with an unset secret beats accepting everything.
        if (this.logger) this.logger.error('CF_INTERNAL_SECRET is empty — internal API locked');
        return next(new HttpError(503, 'internal_token_unconfigured', 'This service has no CF_INTERNAL_SECRET configured'));
      }
      if (!given) return next(HttpError.unauthenticated('Internal API: send the X-Internal-Token header'));
      if (!InternalAuth.timingSafeEqual(given, expected)) {
        // No address in this line, and not only for privacy. `trust proxy = 1` (core/App.js) resolves
        // `req.ip` to the right-most `X-Forwarded-For` hop, which on App Service is the ARR front end,
        // and that address rotates per request (release report F11) — so the value printed here is a
        // machine's address that names nobody, and it would make one misconfigured peer read as a
        // hundred distinct callers. Method, path and the code the caller receives are what actually
        // identify the broken integration; where an address must be reasoned about, services/web and
        // services/account carry the class-and-fingerprint port instead.
        //
        // The sentence names one cause because the other cause has its own line two statements above:
        // an absent header returned at step 3, so only a header that was sent and did not match reaches
        // here. "bad or missing" sent an operator looking for a call that never carried the header.
        if (this.logger) this.logger.warn(`rejected internal call ${req.method} ${req.path} (the X-Internal-Token it sent does not match)`);
        return next(HttpError.badInternalToken());
      }
      const acting = parseInt(String(req.get('x-acting-user') || ''), 10);
      req.actor = {
        service: String(req.get('x-acting-service') || req.get('user-agent') || 'internal').slice(0, 60),
        userId: Number.isFinite(acting) && acting > 0 ? acting : null,
      };
      next();
    };
  }
}

module.exports = { InternalAuth };
