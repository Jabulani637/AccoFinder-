'use strict';
const { Http } = require('./Http');
const { HttpError } = require('./HttpError');

/**
 * Shared SSO + access-rule component (CONTRACTS §1/§2).
 *
 * Identity itself lives in `core/IdentityClient` (HTTP only — this service holds no
 * read grant on the `account` schema). SessionAuth's job is the portal's own rule:
 *
 *   account.users.role === 'landlord' AND NOT is_suspended
 *
 * Pages answer 302 → account login when anonymous and render `errors/forbidden`
 * when signed in but not entitled; JSON APIs answer 401 / 403 in the §4 error shape.
 * The 60 s in-process cache sits in IdentityClient, so a page with several API
 * hops does not add one HTTP call per asset.
 */
class SessionAuth {
  /** @param {{config: object, cookies: object, identity: import('./IdentityClient').IdentityClient}} deps */
  constructor({ config, cookies, identity }) {
    this.config = config;
    this.cookies = cookies;
    this.identity = identity;
  }

  /** CONTRACTS §1: a session value is 64 hex chars — anything else never reaches account. */
  static looksLikeToken(token) {
    return typeof token === 'string' && /^[0-9a-f]{64}$/i.test(token);
  }

  /** @returns {Promise<object|null>} the signed-in user, or null when the session is dead */
  async userForToken(token, cookieHeader = null) {
    if (!SessionAuth.looksLikeToken(token)) return null;
    return this.identity.validate(token, cookieHeader);
  }

  /** Why a signed-in user may not use the portal: null = allowed (CONTRACTS §2). */
  denialFor(user) {
    if (!user) return null;
    if (user.is_suspended) return { status: 403, code: 'suspended', reason: 'suspended' };
    if (user.role !== this.config.auth.role) return { status: 403, code: 'forbidden', reason: 'role' };
    return null;
  }

  /** Populates req.user / req.token / res.locals.me without requiring a session. */
  attach() {
    return Http.wrap(async (req, res, next) => {
      req.token = this.cookies.session(req);
      req.user = req.token ? await this.userForToken(req.token, req.headers.cookie) : null;
      res.locals.me = req.user;
      next();
    });
  }

  #unauthenticated() {
    return HttpError.unauthenticated('Sign in as a landlord to use the portal');
  }

  #denialMessage(reason) {
    return {
      role: 'Portal access is landlord-only',
      suspended: 'Your account is suspended — contact AccoFinder support',
    }[reason] || 'Not allowed';
  }

  /** HTML pages: 302 to account login (no session) or 403 page (wrong role / suspended). */
  requireLandlord() {
    return Http.wrap(async (req, res, next) => {
      if (!req.user) {
        return Http.redirectToLogin(req, res, { accountUrl: this.config.urls.account, selfUrl: this.config.urls.self });
      }
      const denial = this.denialFor(req.user);
      if (denial) {
        return res.status(denial.status).render('errors/forbidden', {
          title: denial.reason === 'suspended' ? 'Account suspended' : 'Landlord access only',
          reason: denial.reason,
          loginUrl: `${this.config.urls.account}/login?next=${encodeURIComponent(`${this.config.urls.self}/`)}`,
          registerUrl: `${this.config.urls.account}/register?role=landlord&next=${encodeURIComponent(`${this.config.urls.self}/`)}`,
        });
      }
      next();
    });
  }

  /** JSON API: 401 / 403 in the contract error shape. */
  requireLandlordApi() {
    return Http.wrap(async (req, res, next) => {
      if (!req.user) return next(this.#unauthenticated());
      const denial = this.denialFor(req.user);
      if (denial) return next(new HttpError(denial.status, denial.code, this.#denialMessage(denial.reason)));
      next();
    });
  }

  /** Forwards the logout to the account service (§4) and drops the cached identity. */
  async logout(token, cookieHeader = null) {
    return this.identity.logout(token, cookieHeader);
  }

  get stats() {
    return this.identity.stats;
  }
}

module.exports = { SessionAuth };
