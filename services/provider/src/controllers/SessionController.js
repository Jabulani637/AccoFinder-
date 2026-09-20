'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * SessionController — the three endpoints every AccoFinder service exposes for the
 * shared navbar and the health probe: /api/health, /api/me, /api/logout.
 *
 * /api/me answers through IdentityClient (never a DB read of `account`), and
 * /api/logout forwards the caller's cookie to the account service's /api/logout —
 * no other service writes account.* itself (docs/CONTRACTS.md §4).
 */
class SessionController {
  constructor({ config, identity, market, auth, logger }) {
    this.config = config;
    this.identity = identity;
    this.market = market || null;
    this.auth = auth;
    this.logger = logger;
    this.me = this.me.bind(this);
    this.logout = this.logout.bind(this);
    this.health = this.health.bind(this);
  }

  /**
   * GET /api/health — no auth, no DB, no outbound call (Azure probe +
   * scripts/smoke-test.mjs). `deps` is in-process counters only: an operator can see a
   * breaker trip or a stale-identity serve here without this endpoint ever failing
   * because a peer is down (ARCHITECTURE §9.3).
   */
  health(req, res) {
    res.json({
      status: 'ok',
      service: 'provider',
      deps: {
        identity: this.identity ? this.identity.stats : null,
        listings: this.market ? this.market.stats : null,
      },
    });
  }

  /** GET /api/me — who the visitor is, according to the identity service. */
  async me(req, res, next) {
    try {
      const user = req.user || await this.auth.resolve(req, res);
      if (!user) throw HttpError.unauthenticated('No valid cf_session cookie');
      const denial = this.auth.denialFor(user);
      res.json({
        user: {
          id: user.id,
          email: user.email,
          full_name: user.full_name,
          role: user.role,
          is_verified: user.is_verified,
          is_suspended: user.is_suspended,
        },
        portal: {
          app: 'provider',
          allowed: denial === null,
          reason: denial ? denial.reason : null,
          register_url: this.config.registerUrl,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/logout — proxy the revocation to the account service, then drop this
   * process' cached identity and the browser cookie. Safe to call while anonymous.
   */
  async logout(req, res, next) {
    try {
      const revoked = await this.identity.logout(req.sessionToken, req.headers.cookie);
      res.clearCookie(this.config.cookieName, {
        domain: this.config.cookieDomain, path: '/', httpOnly: true, sameSite: 'lax',
      });
      if (this.logger) this.logger.info(`logout forwarded=${revoked ? 'ok' : 'skipped'}`);
      res.json({ ok: true, revoked });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { SessionController };
