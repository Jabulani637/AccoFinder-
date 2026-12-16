'use strict';
const { HttpError } = require('./HttpError');
const { Grants } = require('./Grants');

/**
 * SessionAuth — this portal's slice of the shared SSO story (docs/CONTRACTS.md §1, §2).
 *
 * The `cf_session` cookie is set only by services/account; this class resolves it by
 * calling IdentityClient (HTTP + a 60 s in-process cache), never by reading the
 * account schema.
 *
 * The gate here is only "may you stand in this portal at all", and since #59 the three tier questions are one
 * expression each: `Grants` over the vocabularies in `core/Config.js`, so the door a route uses and the check a
 * service re-runs cannot drift apart. WHICH property you may see is decided by an active ops.member row (or
 * ownership), per request, in MembershipService — a manager of one guesthouse must not see another landlord's
 * numbers.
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
    return Grants.holds(user, this.config.opsCapabilities, this.config.opsRoles);
  }

  /**
   * May this account read the platform register — the moderation queue, the member directory, the audit log?
   *
   * This is the back-office tier, and it is deliberately not the same question as `isOps()`: an approved host may
   * stand in this portal to run their own properties, and that says nothing about whether they may see somebody
   * else's listing queue. Staff is a role rather than a grant (the platform hands it to named people), so
   * `capabilities()` publishes it as a token like any other desk, and the role word is only the fallback for a
   * payload that carries no list.
   * @param {object|null} user @returns {boolean}
   */
  isBackOffice(user) {
    return Grants.holds(user, this.config.backOfficeCapabilities, this.config.backOfficeRoles);
  }

  /**
   * May this account *change* something in the register — suspend a member, set their capability vocabulary,
   * approve a provider, decide a listing?
   *
   * The reason staff's desk had two guards and ops had one. `services/staff/src/core/SessionAuth.js` separated
   * `requireStaffApi` from an admin door that has since been deleted along with the writes it guarded (§8 moved them
   * here, services/staff/README.md §4), and §8 asks for that strength rather than ops's flat door, because an
   * ordinary reviewer reading the queue must not be able to close somebody's account by typing a URL. Admin is now
   * its own capability token on account (`User::capabilities()`), so this reads the list first and the word second.
   * @param {object|null} user @returns {boolean}
   */
  isAdministrator(user) {
    return Grants.holds(user, this.config.adminCapabilities, this.config.adminRoles);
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
        res.locals.holdsHostDesk = false;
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
      // Which sentence an empty-scope page tells the member. Copy, not authority: no door reads this local.
      res.locals.holdsHostDesk = Grants.hostDesk(req.user);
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
        if (!user) return res.redirect(this.config.loginUrl(this.here(req)));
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

  /**
   * The register, read tier: moderation queue, member directory, provider board, audit log.
   *
   * Not `requireOpsPage()` with a different name — it is a narrower door on the same host. Every one of these
   * surfaces shows one member's private business to another person, so a landlord who is entitled to their own
   * bookings on `/` is not entitled to `/users`, and the 403 has to come from middleware rather than from a tab
   * that is merely hidden.
   */
  requireBoardPage() {
    return async (req, res, next) => {
      try {
        const user = this.#resolve(req) || await this.userFromRequest(req);
        if (!user) return res.redirect(this.config.loginUrl(this.here(req)));
        req.user = user;
        res.locals.user = user;
        if (user.is_suspended) {
          return res.status(403).render('forbidden', { title: 'Account suspended', reason: 'suspended', user });
        }
        if (!this.isBackOffice(user)) {
          return res.status(403).render('forbidden', { title: 'Platform staff only', reason: 'board', user });
        }
        req.isBoard = true;
        req.isAdmin = this.isAdministrator(user);
        return next();
      } catch (err) {
        return next(err);
      }
    };
  }

  requireBoardApi() {
    return async (req, res, next) => {
      try {
        const user = this.#resolve(req) || await this.userFromRequest(req);
        if (!user) throw HttpError.unauthorized('Sign in with an AccoFinder account');
        if (user.is_suspended) {
          throw new HttpError(403, 'account_suspended', 'This account has been suspended.');
        }
        if (!this.isBackOffice(user)) {
          throw HttpError.forbidden('The AccoFinder register is for platform staff');
        }
        req.user = user;
        req.isBoard = true;
        req.isAdmin = this.isAdministrator(user);
        return next();
      } catch (err) {
        return next(err);
      }
    };
  }

  /**
   * The register, write tier: anything that changes who somebody is or what they may do.
   *
   * A staff member who can approve a listing cannot suspend an account, set a capability vocabulary, or approve a
   * service-provider — the same split staff's desk carried as `requireStaffApi` / `requireAdminApi`
   * (`services/staff/src/core/SessionAuth.js:108-177`), kept when the surfaces moved (§8) rather than flattened into
   * "everyone who can open ops".
   */
  requireAdminPage() {
    return async (req, res, next) => {
      try {
        const user = this.#resolve(req) || await this.userFromRequest(req);
        if (!user) return res.redirect(this.config.loginUrl(this.here(req)));
        req.user = user;
        res.locals.user = user;
        if (user.is_suspended) {
          return res.status(403).render('forbidden', { title: 'Account suspended', reason: 'suspended', user });
        }
        if (!this.isAdministrator(user)) {
          return res.status(403).render('forbidden', { title: 'Administrator only', reason: 'admin', user });
        }
        req.isBoard = true;
        req.isAdmin = true;
        return next();
      } catch (err) {
        return next(err);
      }
    };
  }

  requireAdminApi() {
    return async (req, res, next) => {
      try {
        const user = this.#resolve(req) || await this.userFromRequest(req);
        if (!user) throw HttpError.unauthorized('Sign in with an AccoFinder account');
        if (user.is_suspended) {
          throw new HttpError(403, 'account_suspended', 'This account has been suspended.');
        }
        if (!this.isAdministrator(user)) {
          throw HttpError.forbidden('Only an AccoFinder administrator can change an account');
        }
        req.user = user;
        req.isBoard = true;
        req.isAdmin = true;
        return next();
      } catch (err) {
        return next(err);
      }
    };
  }

  /** The full URL of this request, for `?next=` — query string included, because a filtered queue is a destination. */
  here(req) {
    const host = req.headers['x-forwarded-host'] || req.get('host') || `127.0.0.1:${this.config.port}`;
    return `${req.protocol}://${host}${req.originalUrl}`;
  }
}

module.exports = { SessionAuth };
