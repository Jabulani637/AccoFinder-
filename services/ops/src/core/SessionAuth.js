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
 * The gate here was only "may you stand in this portal at all", and since #59 the three tier questions are one
 * expression each: `Grants` over the vocabularies in `core/Config.js`, so the door a route uses and the check a
 * service re-runs cannot drift apart. WHICH property you may see is decided by an active ops.member row (or
 * ownership), per request, in MembershipService — a manager of one guesthouse must not see another landlord's
 * numbers.
 *
 * Since Stage 3 each of the six doors asks one further question, and it is a different one: *may this seat reach
 * this desk* (`#deskGate`, docs/ops-stage-3-staff-register.md §6). `Grants` still answers the standing question and
 * nothing about it changes — brief §3.1 requires that, and an account with no register row keeps exactly the answer
 * it had before this file grew a line. The second question is additive and can only narrow, in three modes, one of
 * which (`off`) is the shipped default and returns before it reads anything.
 */
class SessionAuth {
  constructor({ identity, config, logger, register = null }) {
    this.identity = identity;
    this.config = config;
    this.logger = logger;
    /**
     * The staff register, and by default there is none (`server.js` builds identity before services, so it hands
     * this one over afterwards with `useStaffRegister()`). Every door below treats a missing register as `off`:
     * the tests that construct `SessionAuth` with three collaborators keep their exact answers, and a console whose
     * register is unreachable fails the way an outage should — on the register page, not on every page.
     */
    this.register = register;
  }

  /** Attached after composition, because the gate needs a service and the service needs the database. */
  useStaffRegister(register) {
    this.register = register || null;
    return this;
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

  /**
   * The desk question, asked after the tier question has already passed — so it can only narrow an answer, which is
   * the property `docs/ops-stage-3-staff-register.md` §6 is built on.
   *
   * `null` means "the register has no objection", and there are four distinct ways to reach it, three of which are
   * the point rather than an accident:
   *
   *   * `CF_STAFF_GATE=off` (the shipped default) returns before any read, so a console that has not opted in pays
   *     zero queries for this file existing.
   *   * A path that maps to no platform desk is not objected to. That is the landlord case: `/bookings/12/action`
   *     is somebody's own front desk, and putting a platform token over it is how a host gets refused their own
   *     building.
   *   * `shadow` logs the refusal and returns null, because the only way to learn what `enforce` would do to the
   *     people already working is to run it and watch. The log line is the deliverable of that mode.
   *   * An account with no seat row keeps the standing tier's answer, and the permanent account is never asked at
   *     all — `StaffRegisterService.gate()` returns for owner-tier before it reads the register, which is what makes
   *     "no employee can lock out the base account" true by construction rather than by care.
   *
   * A verdict that refuses is returned for the caller to render, because a page and an API cannot say no in the same
   * shape. If the gate itself throws — a bug in the vocabulary, not a refusal — it is treated as unreadable:
   * `enforce` closes, every other mode lets the request through and shouts.
   *
   * @returns {Promise<object|null>} the refusing verdict, or null
   */
  async #deskGate(req, user) {
    if (!this.register) return null;
    req.staffGate = null;
    let verdict;
    try {
      verdict = await this.register.gate({ user, path: req.path, method: req.method });
    } catch (err) {
      this.logger.error(`staff_gate threw on ${req.method} ${req.path}: ${err.message}`);
      return this.config && this.config.staffGate === 'enforce'
        ? { allow: false, mode: 'enforce', reason: 'the register could not be consulted, so the desk is closed',
          token: '', desk: null, unreadable: true }
        : null;
    }
    req.staffGate = verdict;
    if (verdict.allow) return null;
    if (verdict.mode !== 'enforce') {
      this.logger.warn(`staff_gate shadow refuse ${req.method} ${req.path} user=${(user && user.id) || '—'}`
        + ` desk=${verdict.token || '—'} need=${verdict.token ? `${verdict.token}.${verdict.want}` : '—'}`
        + ` — ${verdict.reason}`);
      return null;
    }
    return verdict;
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
        const refused = await this.#deskGate(req, user);
        if (refused) {
          return res.status(403).render('forbidden', { title: 'Not your desk', reason: 'desk', user, gate: refused });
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
        const refused = await this.#deskGate(req, user);
        if (refused) throw new HttpError(403, 'not_your_desk', refused.reason);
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
        const refused = await this.#deskGate(req, user);
        if (refused) {
          return res.status(403).render('forbidden', { title: 'Not your desk', reason: 'desk', user, gate: refused });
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
        const refused = await this.#deskGate(req, user);
        if (refused) throw new HttpError(403, 'not_your_desk', refused.reason);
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
        /* No #deskGate on this door, and the omission is provable rather than an oversight: the gate returns for
         * `Grants.administrator` before it reads the register (so the permanent account cannot be locked out of it),
         * and this door admits exactly that tier. A call here could only ever answer null. The owner-only verbs are
         * therefore enforced by *which door a route is registered on* — invite, tokens, resume and end sit here;
         * pause and cancel-a-invite are narrowing writes on the board door, where the gate does apply. */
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
        // The JSON twin of `requireAdminPage()`, and the same provable absence of a desk question: this tier is the
        // one the gate exempts, so `not_your_desk` can never be this route's answer.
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
