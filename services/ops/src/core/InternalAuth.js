'use strict';

const crypto = require('crypto');
const { HttpError } = require('./HttpError');

/**
 * InternalAuth — the door guard for the console's machine-to-machine surface, and it is deliberately the same
 * guard `services/portal/src/core/InternalAuth.js` is: `X-Internal-Token: <CF_INTERNAL_SECRET>` and nothing else,
 * constant-time over sha256 digests, 403 `bad_internal_token` for a wrong or absent token, 503
 * `internal_unavailable` when this service has no secret configured.
 *
 * Two reasons to answer identically to portal rather than invent an ops shape. First, `release-desk-model.md` §5
 * makes "a bad token answers 401, not 500" a property of the estate rather than of one service, and a caller that
 * misreads one service's secret should fail the same way everywhere — three different refusals across ten services
 * is how a configuration fault gets mistaken for an outage. Second, ops already *sends* this header as a client
 * (`core/PortalClient.js:50`, `core/ProviderClient.js:41`, `core/IdentityClient.js:149`); a guard that disagrees with
 * its own outbound convention would be the fourth spelling of the same rule in one repository.
 *
 * **What is different here, and it matters.** Portal's surface treats `X-Acting-User` as a name for the history
 * line only — its own comment says "authorisation comes from the token, so a wrong acting-user cannot buy a caller
 * anything", which is true of a read of listing rows. The signing surface cannot afford that reading: an agreement
 * row belongs to an owner and is worked inside a property scope, so *who* the caller acts for decides what the
 * request may touch. An empty secret refuses everyone (`Config.js:67-76` explains why the default is empty rather
 * than a literal), and a named acting user is not trusted until `core/Scoped.js` has resolved that person's own
 * scope from identity — a caller cannot claim a scope by naming an id, only inherit the one that id actually has.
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
    return InternalAuth.digest(given).length === InternalAuth.digest(expected).length
      && crypto.timingSafeEqual(InternalAuth.digest(given), InternalAuth.digest(expected));
  }

  /**
   * Express guard for every `/internal/*` route on this host.
   *
   * It sets `req.actingUserId` and stops there. Resolving that id into a person, and that person into a property
   * scope, is `Scoped.internal()`'s job — the two are split so a future internal surface that genuinely only needs
   * the machine credential does not silently acquire a member lookup on every request.
   */
  middleware() {
    return (req, res, next) => {
      const expected = this.config.internalSecret;
      if (!expected) {
        if (this.logger) this.logger.error('CF_INTERNAL_SECRET is empty — the internal surface refuses every caller');
        return next(new HttpError(503, 'internal_unavailable', 'This service has no internal secret configured'));
      }
      const given = String(req.headers['x-internal-token'] || '');
      if (!given || !InternalAuth.matches(given, expected)) {
        // Named, logged, and never carrying the value: this line is the only evidence a wrong-secret deploy leaves.
        if (this.logger) this.logger.warn(`internal API refused a caller (bad X-Internal-Token on ${req.method} ${req.originalUrl})`);
        return next(new HttpError(403, 'bad_internal_token', 'Missing or wrong X-Internal-Token'));
      }
      const acting = Number.parseInt(String(req.headers['x-acting-user'] || ''), 10);
      req.actingUserId = Number.isFinite(acting) && acting > 0 ? acting : null;
      // Which service is asking, recorded even when it does not say. A portal-driven write and a hand-driven one
      // look identical in `signing.event` otherwise, and "did the host do this or did a desk do it for them" is
      // the first question anybody asks about a disputed lease. `X-Acting-Service` is the estate's own word for it —
      // notify reads the same header (`services/notify/src/core/InternalAuth.js:60`) and portal already sends it on
      // every call it makes (`portal/src/core/PayClient.js:89`, `NotifyClient.js:102`).
      req.actingService = String(req.headers['x-acting-service'] || 'unknown').slice(0, 24);
      /**
       * The person's browser string, when the caller carries one. On the signing surface the acting user is the
       * subject of the authorisation, so the device evidence that belongs on the trail is theirs and not the peer
       * service's; portal reads it off its own request and hands it over, and `AgreementService.#net` records it in
       * place of the client's own header. Capped at 250 like the column it lands in.
       */
      req.actingUserAgent = String(req.headers['x-acting-user-agent'] || '').slice(0, 250);
      return next();
    };
  }
}

module.exports = { InternalAuth };
