'use strict';
const { Controller } = require('./Controller');
const { Http } = require('../core/Http');
const { Logger } = require('../core/Logger');

/**
 * Identity endpoints used by shared/ui/navbar.js (and nothing else):
 *  - GET /api/me resolves the SSO cookie through IdentityClient (CONTRACTS §1, 60 s cached)
 *  - POST /api/logout forwards the caller's cookie to the account service's /api/logout,
 *    then clears the local browser cookie (CONTRACTS §4 — no service writes account.*)
 */
class SessionController extends Controller {
  async me(req, res) {
    if (!req.user) return Http.fail(res, 401, 'unauthenticated', 'No valid cf_session cookie');
    Http.ok(res, {
      user: {
        id: String(req.user.id),
        email: req.user.email,
        full_name: req.user.full_name,
        role: req.user.role,
        is_verified: req.user.is_verified,
        is_suspended: req.user.is_suspended,
        // The shared bar builds its tabs from this list rather than from `role`, so a member who hosts a flat and
        // fixes boilers gets both doors (brief §1, §4). A session cached from before §3 answers with the same
        // words the gate on this request reads, never with a stale column.
        capabilities: req.user.capabilities || [],
      },
      portal: {
        landlord: this.auth.holdsHost(req.user),
        self: this.config.urls.self,
      },
      session_cache: this.auth.stats,
    });
  }

  /** JSON flavour (navbar.js) — always answers with JSON. */
  async logout(req, res) {
    const forwarded = await this.auth.logout(req.token, req.headers.cookie);
    this.cookies.clearSession(res, req.headers.host);
    Logger.info(`logout by=${req.user ? req.user.id : 'anon'} forwarded=${forwarded ? 'yes' : 'no'}`);
    Http.ok(res, { ok: true, session_revoked: forwarded, next: `${this.config.urls.account}/login` });
  }

  /** HTML flavour for no-JS form posts: ask account to revoke, then send the browser to login. */
  async logoutHtml(req, res) {
    const forwarded = await this.auth.logout(req.token, req.headers.cookie);
    this.cookies.clearSession(res, req.headers.host);
    req.flash(forwarded ? 'Signed out of every AccoFinder service.' : 'Signed out of the landlord portal.', 'info');
    res.redirect(`${this.config.urls.account}/login`);
  }
}

module.exports = { SessionController };
