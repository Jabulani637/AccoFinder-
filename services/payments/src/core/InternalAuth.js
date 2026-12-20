'use strict';
const crypto = require('crypto');
const { HttpError } = require('./HttpError');

/**
 * InternalAuth — the gate for every `/internal/*` endpoint (docs/CONTRACTS.md §8):
 *
 *   X-Internal-Token: <CF_INTERNAL_SECRET>     required, 401 bad_internal_token
 *   X-Acting-User: <id>                        optional, recorded for the audit trail
 *
 * web / portal / staff / provider create money through these routes and NEVER talk to
 * a gateway themselves (CONTRACTS §8.4). The comparison is constant-time and the
 * failure message is identical whether the header was missing or wrong, so the endpoint
 * cannot be used to probe the secret.
 *
 * A shared secret is not authorisation over a user's money: the row is always written
 * with the `user_id` the caller names, and the caller is logged, which is why
 * `X-Acting-User` ends up in money_history.by_actor (`service:<id>`).
 */
class InternalAuth {
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
    this.secret = String(config.internalSecret || '');
  }

  /** Express middleware: throws 401 unless the internal token matches. */
  require() {
    return (req, res, next) => {
      const given = String(req.get('x-internal-token') || '');
      if (!this.secret || !InternalAuth.matches(given, this.secret)) {
        // The caller's address is deliberately absent. `trust proxy = 1` (core/App.js) makes `req.ip`
        // the right-most `X-Forwarded-For` hop, which on App Service is the rotating ARR front end
        // (release report F11): the line would carry a machine's address that identifies nobody, and a
        // single bad peer would look like a swarm. `X-Acting-Service` is what names the integration
        // that is misconfigured, and it is already on these calls.
        //
        // One cause per line, in three shapes. The caller still gets the same uniform answer either way
        // (docblock above), because that is the property that stops the endpoint probing the secret; the
        // log is read by the operator who owns the secret and may be specific. "bad or missing" named
        // two causes and hid a third — an unset `CF_INTERNAL_SECRET` refuses every call including a
        // correctly signed one, and it is a server fault dressed up as a caller fault here would send
        // someone looking for a broken client.
        if (this.logger) {
          this.logger.warn(!this.secret
            ? `refusing every internal call to ${req.method} ${req.originalUrl}: this service has no CF_INTERNAL_SECRET configured`
            : `rejected internal call ${req.method} ${req.originalUrl} (${given
              ? 'the X-Internal-Token it sent does not match'
              : 'no X-Internal-Token header was sent'})`);
        }
        return next(HttpError.badInternalToken());
      }
      const acting = Number.parseInt(String(req.get('x-acting-user') || ''), 10);
      req.internal = {
        actor: Number.isFinite(acting) && acting > 0 ? `service:${acting}` : 'service:peer',
        actingUserId: Number.isFinite(acting) && acting > 0 ? acting : null,
      };
      return next();
    };
  }

  static matches(given, expected) {
    const a = Buffer.from(String(given), 'utf8');
    const b = Buffer.from(String(expected), 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  /**
   * Webhook authenticity is NOT this header — it is the gateway's own signature,
   * verified in the adapter (`verifyWebhook`). This helper only guards the dev-only
   * stub endpoint that lets the local checkout page post a simulated event.
   */
  requireForWebhooks() {
    return this.require();
  }
}

module.exports = { InternalAuth };
