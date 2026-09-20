'use strict';

const crypto = require('crypto');
const { HttpError } = require('./HttpError');

/**
 * InternalAuth — the door guard for portal's machine-to-machine surface
 * (CONTRACTS §8.1/§8.3): `X-Internal-Token: <CF_INTERNAL_SECRET>` and nothing else.
 *
 * No cookie is read and none is accepted. An internal caller is another service, not a
 * person, and the human it acts for arrives in `X-Acting-User` for the history line only —
 * authorisation comes from the token, so a wrong acting-user cannot buy a caller anything.
 *
 * Comparison is constant-time over sha256 digests, so a length mismatch cannot leak the
 * secret. Refusal is 403 `bad_internal_token`, which is what account and www answer too,
 * so a caller that misreads one service's secret fails the same way everywhere.
 */
class InternalAuth {
  /** @param {{config, logger?}} deps */
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger || null;
  }

  static digest(value) {
    return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest();
  }

  static matches(given, expected) {
    return crypto.timingSafeEqual(InternalAuth.digest(given), InternalAuth.digest(expected));
  }

  /** Express guard for every `/internal/*` route. */
  middleware() {
    return (req, res, next) => {
      const expected = this.config.internalSecret;
      if (!expected) {
        // An empty secret would hand the platform's listing data to anyone who guesses the path.
        if (this.logger) this.logger.error('CF_INTERNAL_SECRET is empty — internal API refuses every caller');
        return next(new HttpError(503, 'internal_unavailable', 'This service has no internal secret configured'));
      }
      const given = String(req.headers['x-internal-token'] || '');
      if (!given || !InternalAuth.matches(given, expected)) {
        if (this.logger) this.logger.warn(`internal API refused a caller (bad X-Internal-Token on ${req.method} ${req.originalUrl})`);
        return next(new HttpError(403, 'bad_internal_token', 'Missing or wrong X-Internal-Token'));
      }
      const acting = Number.parseInt(String(req.headers['x-acting-user'] || ''), 10);
      req.actingUserId = Number.isFinite(acting) && acting > 0 ? acting : null;
      return next();
    };
  }
}

module.exports = { InternalAuth };
