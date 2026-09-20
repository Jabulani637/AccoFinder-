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
        if (this.logger) this.logger.warn(`rejected internal call ${req.method} ${req.path} (bad token from ${req.ip})`);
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
