'use strict';
const { HttpError } = require('./HttpError');
const { IdentityClient } = require('./IdentityClient');
const { PeerUnavailableError } = require('./PeerUnavailableError');

/**
 * BillingAuth — the browser half of the access rule for pay.accofinder.localhost.
 *
 * CONTRACTS §4: "Browser (by cookie, each role sees only its own money)". So the gate
 * here is deliberately NOT role-based — a seeker, landlord, provider, staff or admin
 * account all get a billing page, and every query behind it is filtered by their own
 * user id. What the gate does enforce:
 *   - signed in (cf_session validated against the account service over HTTP, §1)
 *   - not suspended (CONTRACTS §2 — validate carries is_suspended, we reject it)
 *   - staff/admin only for the money-control endpoints (refunds, plan config, Phase 7.1)
 *
 * An identity outage is a 503 with a friendly page (never a crash, never a guess):
 * money endpoints must not run on a stale "who are you", so unlike a social feed this
 * service does not degrade to anonymous — it degrades to "try again".
 */
class BillingAuth {
  constructor({ config, identity, logger }) {
    this.config = config;
    this.identity = identity;
    this.logger = logger;
  }

  static selfUrl(req, config) {
    // The gateway rewrites Host to 127.0.0.1:PORT; x-forwarded-host is the subdomain the
    // browser typed and the only origin that receives the shared cf_session cookie.
    const host = req.headers['x-forwarded-host'] || req.get('host') || `127.0.0.1:${config.port}`;
    return `${req.protocol}://${host}${req.originalUrl}`;
  }

  /** Cheap middleware: cookie shape only. Identity is resolved lazily by the guards. */
  readToken() {
    return (req, res, next) => {
      req.sessionToken = IdentityClient.readToken(req, this.config.cookieName);
      req.user = null;
      res.locals.user = null;
      next();
    };
  }

  /**
   * Resolve + attach the signed-in user.
   * @throws {PeerUnavailableError} account not answering (App renders 503)
   */
  async resolve(req, res) {
    if (!req.sessionToken) {
      req.user = null;
      res.locals.user = null;
      return null;
    }
    const user = await this.identity.validate(req.sessionToken, req.headers.cookie);
    req.user = user;
    res.locals.user = user;
    return user;
  }

  /** Pages: 302 → account login when anonymous; identity outage → 503 page. */
  requireBillingPage() {
    return async (req, res, next) => {
      try {
        const user = await this.resolve(req, res);
        if (!user) {
          return res.redirect(this.config.loginUrl(BillingAuth.selfUrl(req, this.config)));
        }
        next();
      } catch (err) {
        next(err instanceof PeerUnavailableError
          ? HttpError.identityUnavailable(`The account service is not answering, so we cannot show you your money safely (${err.cause})`)
          : err);
      }
    };
  }

  /** JSON APIs: 401 anonymous, 403 suspended, 503 when identity is unreachable. */
  requireBillingApi() {
    return this.#apiGate({ staffOnly: false });
  }

  /** Staff/admin-only money controls (refunds, plan config) — ARCHITECTURE role table. */
  requireStaffApi() {
    return this.#apiGate({ staffOnly: true });
  }

  #apiGate({ staffOnly }) {
    return async (req, res, next) => {
      try {
        const user = await this.resolve(req, res);
        if (!user) throw HttpError.unauthenticated('Sign in with your AccoFinder account');
        if (staffOnly && !this.config.isStaffRole(user)) {
          throw HttpError.forbidden('Refunds and plan configuration are limited to staff and admin accounts');
        }
        req.userId = Number.parseInt(String(user.id), 10);
        if (!Number.isFinite(req.userId)) throw HttpError.unauthenticated('Sign in again to continue');
        next();
      } catch (err) {
        next(err instanceof PeerUnavailableError
          ? HttpError.identityUnavailable(`Account service unavailable (${err.cause})`)
          : err);
      }
    };
  }

  /** /api/me for the shared navbar — any signed-in user, no role requirement. */
  optionalIdentity() {
    return async (req, res, next) => {
      try {
        await this.resolve(req, res);
        next();
      } catch (err) {
        // The navbar itself must never break because account is down.
        if (err instanceof PeerUnavailableError) {
          req.identityUnavailable = true;
          return next();
        }
        next(err);
      }
    };
  }
}

module.exports = { BillingAuth };
