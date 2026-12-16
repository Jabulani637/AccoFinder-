'use strict';
const { Http } = require('./Http');
const { HttpError } = require('./HttpError');
const { IdentityClient } = require('./IdentityClient');

/**
 * Shared SSO + access-rule component (CONTRACTS §1/§2).
 *
 * Identity itself lives in `core/IdentityClient` (HTTP only — this service holds no
 * read grant on the `account` schema). SessionAuth's job is the portal's own rule:
 *
 *   the account holds the `host` grant AND NOT is_suspended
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

  /**
   * Does this account hold the host desk?
   *
   * The portal's entry rule was `account.users.role === 'landlord'`, which was a fair question to ask a column
   * while registration picked one desk per person and stops being fair now that grants stack: the member who was
   * approved to host keeps renting and applying as themselves, and their role word is a mirror of the older
   * model (docs/roles-applications-contracts-brief.md §1, §3). So the answer is read off `capabilities` first and
   * from `role` only when the identity service said nothing.
   *
   * `config.auth.role` stays in the fallback rather than becoming a constant here, because an operator can point
   * a portal build at a different desk word with one setting.
   * @param {object|null} user @returns {boolean}
   */
  holdsHost(user) {
    if (!user) return false;
    const caps = IdentityClient.capabilities(user);
    if (caps.length) return caps.includes('host');
    return user.role === this.config.auth.role;
  }

  /** Why a signed-in user may not use the portal: null = allowed (CONTRACTS §2). */
  denialFor(user) {
    if (!user) return null;
    if (user.is_suspended) return { status: 403, code: 'suspended', reason: 'suspended' };
    if (!this.holdsHost(user)) return { status: 403, code: 'forbidden', reason: 'role' };
    return null;
  }

  /** Populates req.user / req.token / res.locals.me without requiring a session. */
  attach() {
    return Http.wrap(async (req, res, next) => {
      req.token = this.cookies.session(req);
      req.user = req.token ? await this.userForToken(req.token, req.headers.cookie) : null;
      res.locals.me = req.user;
      // The shared navbar needs this: its "Log in" button and its sign-out used to point at a
      // development hostname written into shared/ui/navbar.js, so on a deployed host both aimed the
      // browser somewhere DNS cannot answer. The sign-in page belongs to the identity service, and this
      // service is the one that knows where it lives.
      res.locals.signinUrl = `${this.config.urls.account}/login`;
      next();
    });
  }

  #unauthenticated() {
    return HttpError.unauthenticated('Sign in as an accommodation provider to use the portal');
  }

  #denialMessage(reason) {
    return {
      role: 'Portal access is accommodation-provider-only',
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
          title: denial.reason === 'suspended' ? 'Account suspended' : 'Accommodation Provider access only',
          reason: denial.reason,
          loginUrl: `${this.config.urls.account}/login?next=${encodeURIComponent(`${this.config.urls.self}/`)}`,
          // The host desk is applied for, never registered for (brief §2.5): the old link went to
          // `/register?role=landlord`, a form that cannot grant a desk any more. `applyUrl` rather than
          // `registerUrl`, because the page prints the difference.
          applyUrl: this.config.urls.hostApply,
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
