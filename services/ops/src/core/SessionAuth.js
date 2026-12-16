'use strict';
const { HttpError } = require('./HttpError');
const { IdentityClient } = require('./IdentityClient');

/**
 * SessionAuth — this portal's slice of the shared SSO story (docs/CONTRACTS.md §1, §2).
 *
 * The `cf_session` cookie is set only by services/account; this class resolves it by
 * calling IdentityClient (HTTP + a 60 s in-process cache), never by reading the
 * account schema.
 *
 * Role gate here is only "may you stand in this portal at all": landlord, manager,
 * housekeeper or admin. WHICH property you may see is decided by an active ops.member
 * row (or ownership), per request, in MembershipService — a manager of one guesthouse
 * must not see another landlord's numbers.
 */
class SessionAuth {
  constructor({ identity, config, logger }) {
    this.identity = identity;
    this.config = config;
    this.logger = logger;
  }

  static looksLikeToken(token) {
    return typeof token === 'string' && /^[0-9a-f]{64}$/i.test(token);
  }

  tokenFrom(req) {
    const raw = req && req.cookies ? req.cookies[this.config.cookieName] : undefined;
    return SessionAuth.looksLikeToken(raw) ? raw : null;
  }

  async userFromRequest(req) {
    const token = this.tokenFrom(req);
    if (!token) return null;
    return this.identity.validate(token, req.headers.cookie || null);
  }

  /**
   * May this account stand in this portal at all?
   *
   * Asked of the grant list first (brief §3), because ops is two products on one host: the operations a host runs
   * on their own properties, the board a manager, housekeeper or agency works, and the administration console
   * staff's four surfaces are moving into (§8). A role word cannot describe an account that is two of those, and
   * it is only the fallback here for a payload that carries no list. Scope is a separate question and stays
   * per-request in MembershipService.
   */
  isOps(user) {
    if (!user) return false;
    const caps = IdentityClient.capabilities(user);
    if (caps.length) return caps.some((cap) => this.config.opsCapabilities.includes(cap));
    return this.config.opsRoles.includes(user.role);
  }

  async logout(req) {
    const token = this.tokenFrom(req);
    const revoked = await this.identity.logout(token, req.headers.cookie || null);
    this.identity.forget(token);
    return revoked;
  }

  forget(token) {
    this.identity.forget(token);
  }

  /** Non-throwing: attach req.user / req.isOps / req.identityError for views. */
  identify() {
    return async (req, res, next) => {
      const token = this.tokenFrom(req);
      req.token = token;
      req.user = null;
      req.isOps = false;
      req.identityError = null;
      if (!token) {
        res.locals.user = null;
        return next();
      }
      try {
        const user = await this.identity.validate(token, req.headers.cookie || null);
        req.user = user;
        req.isOps = this.isOps(user);
        if (user && user.is_suspended) req.suspended = true;
      } catch (err) {
        req.identityError = err;
      }
      res.locals.user = req.user;
      return next();
    };
  }

  #resolve(req) {
    if (req.identityError) throw req.identityError;
    return req.user || null;
  }

  requireOpsPage() {
    return async (req, res, next) => {
      try {
        const user = this.#resolve(req) || await this.userFromRequest(req);
        if (!user) {
          const host = req.headers['x-forwarded-host'] || req.get('host') || `127.0.0.1:${this.config.port}`;
          const here = `${req.protocol}://${host}${req.originalUrl}`;
          return res.redirect(this.config.loginUrl(here));
        }
        req.user = user;
        res.locals.user = user;
        if (user.is_suspended) {
          return res.status(403).render('forbidden', {
            title: 'Account suspended', reason: 'suspended', user,
          });
        }
        if (!this.isOps(user)) {
          return res.status(403).render('forbidden', {
            title: 'Operations access only', reason: 'role', user,
          });
        }
        req.isOps = true;
        return next();
      } catch (err) {
        return next(err);
      }
    };
  }

  requireOpsApi() {
    return async (req, res, next) => {
      try {
        const user = this.#resolve(req) || await this.userFromRequest(req);
        if (!user) throw HttpError.unauthorized('Sign in with an AccoFinder account');
        if (user.is_suspended) {
          throw new HttpError(403, 'account_suspended', 'This account has been suspended.');
        }
        if (!this.isOps(user)) {
          throw HttpError.forbidden('This portal is for property teams');
        }
        req.user = user;
        req.isOps = true;
        return next();
      } catch (err) {
        return next(err);
      }
    };
  }
}

module.exports = { SessionAuth };
