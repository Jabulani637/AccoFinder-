'use strict';
const crypto = require('crypto');
const { HttpError } = require('./HttpError');
const { Validators } = require('./Validators');

/**
 * InternalAuth — the access rule for the machine-to-machine surface
 * (docs/CONTRACTS.md §8): `X-Internal-Token: <CF_INTERNAL_SECRET>` and nothing else.
 *
 * No cookie is read here and no cookie is accepted: an internal caller is a service,
 * not a browser, and the human on whose behalf it acts is declared with
 * `X-Acting-User: <id>` purely for the audit line in the log. The row-level
 * authorisation of §5 (only the assigned provider may start work, only the landlord
 * may assign) is enforced by RequestTransition against the data THIS service owns,
 * so a wrong `X-Acting-User` cannot buy a caller a transition it is not entitled to.
 *
 * Compare is constant-time and both sides are hashed first, so a length mismatch
 * cannot leak the secret. Failure is 401 `bad_internal_token` (§8 wording), always
 * JSON — App's error pipeline treats /internal/ as an API path.
 */
class InternalAuth {
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
  }

  static digest(value) {
    return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest();
  }

  static matches(given, expected) {
    const a = InternalAuth.digest(given);
    const b = InternalAuth.digest(expected);
    return crypto.timingSafeEqual(a, b);
  }

  /** Guard for every /internal/* route + GET /api/events. */
  requireInternalToken() {
    return (req, res, next) => {
      const expected = this.config.internalSecret;
      if (!expected) {
        // Refuse loudly rather than serving the domain API to anyone.
        this.logger.error('CF_INTERNAL_SECRET is empty — internal API disabled');
        return next(new HttpError(503, 'internal_unavailable', 'This service has no internal secret configured'));
      }
      const given = String(req.get('x-internal-token') || '');
      if (!given || !InternalAuth.matches(given, expected)) {
        return next(HttpError.internalUnauthenticated('X-Internal-Token is missing or wrong'));
      }
      req.actingUser = Validators.positiveId(req.get('x-acting-user'));
      if (req.actingUser) req.headers['x-acting-user-audited'] = String(req.actingUser);
      return next();
    };
  }
}

module.exports = { InternalAuth };
