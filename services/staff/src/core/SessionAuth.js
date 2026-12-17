'use strict';
const { HttpError } = require('./HttpError');
const { IdentityClient } = require('./IdentityClient');

/**
 * SessionAuth — this portal's slice of the shared SSO story (docs/CONTRACTS.md §1, §2).
 *
 * The `cf_session` cookie is set only by services/account; this class resolves it by
 * calling IdentityClient (HTTP + a 60 s in-process cache), never by reading the
 * account schema. It then applies the two platform gates:
 *
 *   §2 suspension  — is_suspended = true means no service serves you.
 *   §2 role        — staff/admin only here; seekers/landlords/providers get 403.
 *
 * Pages answer 302 to the account login (with ?next=) when anonymous and render the
 * 403 page when signed in but not staff; APIs answer 401 / 403 JSON. If the identity
 * service cannot be reached the friendly 503 state is shown, not a stack trace (§1).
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

  /** Resolve the signed-in, non-suspended user for a request (null = anonymous). */
  async userFromRequest(req) {
    const token = this.tokenFrom(req);
    if (!token) return null;
    return this.identity.validate(token, req.headers.cookie || null);
  }

  /**
   * The two role words this platform has ever used for its own people (brief §3).
   *
   * Named rather than inlined because it is the vocabulary the seed rows and the account service's `set-role`
   * write use; it is not what `isStaff` asks any more. There is no `can_staff` column — an account service predating
   * §3 announced its people only through this word, which is why core/IdentityClient.capabilities() still derives
   * `staff`/`admin` from it. That derivation lives in the fold, once, instead of in a second copy here that could
   * disagree with it.
   */
  static STAFF_ROLES = ['staff', 'admin'];

  static isStaff(user) {
    if (!user) return false;
    // Asked of the grant. Brief §8 moves these surfaces onto ops, which makes "are you platform staff" a
    // permission a reviewer grants rather than a column a seed row set — and the identity service already answers
    // `staff` for both role words, so this is the same rule with the load-bearing part named.
    //
    // The empty-list case is the one that changed. An earlier draft fell back to STAFF_ROLES when the list came
    // back empty, which read as backwards compatibility and was a hole: demoting a staff account is a write of
    // `capabilities: []`, so the stale mirror word would have kept the desk open (§11.4, brief §3).
    return IdentityClient.capabilities(user).includes('staff');
  }

  /** Forward this request's own sign-out to account (§4) and drop the local cache. */
  async logout(req) {
    const token = this.tokenFrom(req);
    const revoked = await this.identity.logout(token, req.headers.cookie || null);
    this.identity.forget(token);
    return revoked;
  }

  forget(token) {
    this.identity.forget(token);
  }

  isStaff(user) {
    return SessionAuth.isStaff(user);
  }

  /** Non-throwing: attach req.user / req.isStaff / req.identityError for views. */
  identify() {
    return async (req, res, next) => {
      const token = this.tokenFrom(req);
      req.token = token;
      req.user = null;
      req.isStaff = false;
      req.identityError = null;
      if (!token) {
        res.locals.user = null;
        return next();
      }
      try {
        const user = await this.identity.validate(token, req.headers.cookie || null);
        req.user = user;
        req.isStaff = SessionAuth.isStaff(user);
        if (user && user.is_suspended) req.suspended = true;
      } catch (err) {
        // §9.1 rule 3: an unreachable identity service must not break the page —
        // it becomes a 503 with a clear reason, raised again by the guards below.
        req.identityError = err;
      }
      res.locals.user = req.user;
      return next();
    };
  }

  /** @throws {HttpError} 503 when the identity service could not be reached. */
  #resolve(req) {
    if (req.identityError) throw req.identityError;
    return req.user || null;
  }

  /** Page guard: 302 to account login when anonymous, 403 page when wrong role. */
  requireStaffPage() {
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
            title: 'Account suspended',
            reason: 'suspended',
            user,
          });
        }
        if (!SessionAuth.isStaff(user)) {
          return res.status(403).render('forbidden', {
            title: 'Staff access only',
            reason: 'role',
            user,
          });
        }
        req.isStaff = true;
        return next();
      } catch (err) {
        return next(err);
      }
    };
  }

  /** API guard: 401 anonymous, 403 JSON when signed in but not staff / suspended. */
  requireStaffApi() {
    return async (req, res, next) => {
      try {
        const user = this.#resolve(req) || await this.userFromRequest(req);
        if (!user) throw HttpError.unauthorized('Sign in with an AccoFinder staff account');
        if (user.is_suspended) {
          throw new HttpError(403, 'account_suspended', 'This account has been suspended. Contact AccoFinder support.');
        }
        if (!SessionAuth.isStaff(user)) {
          throw HttpError.forbidden('This portal is limited to staff and admin accounts');
        }
        req.user = user;
        req.isStaff = true;
        return next();
      } catch (err) {
        return next(err);
      }
    };
  }

  /*
   * `requireAdminApi` was removed rather than converted (brief §3, §8). It gated the destructive user actions —
   * suspend, verify, set-role — and those writes now answer 410 here and live behind ops's own admin tier, so no
   * route mounted it after the move. Leaving it in place meant keeping the desk's only raw `user.role !== 'admin'`
   * comparison alive as an authority nobody used, which is how a desk ends up answering one permission question
   * two different ways. services/ops/src/core/SessionAuth.js:251 is now the single spelling of that door.
   */
}

module.exports = { SessionAuth };
