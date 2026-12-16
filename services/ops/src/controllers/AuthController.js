'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * AuthController — the identity/ops endpoints every AccoFinder service exposes so the
 * shared navbar and the dev scripts work on any subdomain (docs/CONTRACTS.md §1 + §4).
 *
 * There is no login form here on purpose: `cf_session` is issued only by
 * services/account (§1), so ops redirects to account's /login?next=.
 */
class AuthController {
  constructor({ config, auth, identity, db = null, logger = null }) {
    this.config = config;
    this.auth = auth;
    this.identity = identity;
    this.db = db;
    this.logger = logger;
    this.startedAt = Date.now();
  }

  selfUrl(req, path = '/') {
    const host = req.headers['x-forwarded-host'] || req.get('host') || `127.0.0.1:${this.config.port}`;
    return `${req.protocol || 'http'}://${host}${path}`;
  }

  me = async (req, res) => {
    const user = req.user || await this.auth.userFromRequest(req);
    if (!user) throw HttpError.unauthorized('No active AccoFinder session');
    res.json({
      user: {
        id: String(user.id),
        email: user.email,
        full_name: user.full_name,
        role: user.role,
        is_verified: user.is_verified,
        is_suspended: user.is_suspended,
        // Brief §4: the shared bar opens a door per grant, and this host is the one a member with the staff grant
        // is looking for.
        capabilities: user.capabilities || [],
      },
      ops: this.auth.isOps(user),
      service: this.config.serviceName,
      portal: this.config.selfUrl,
      login_url: this.config.loginUrl(this.selfUrl(req, '/')),
    });
  };

  logout = async (req, res) => {
    const user = req.user || await this.auth.userFromRequest(req);
    if (!user) throw HttpError.unauthorized('No active AccoFinder session');
    const invalidated = await this.auth.logout(req);
    res.clearCookie(this.config.cookieName, {
      domain: this.config.cookieDomain,
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
    });
    res.json({ ok: true, invalidated, role: user.role, redirect: this.config.accountUrl });
  };

  health = async (req, res) => {
    const dbOk = this.db ? await this.db.health(700) : false;
    const transport = this.identity && this.identity.stats ? this.identity.stats.transport : null;
    res.status(dbOk ? 200 : 503).json({
      ok: dbOk,
      service: this.config.serviceName,
      port: this.config.port,
      uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
      db: { database: this.config.db.database, user: this.config.db.user, reachable: dbOk },
      identity: transport,
      internal_token: { configured: !!this.config.internalSecret },
      login_url: this.config.loginUrl(this.selfUrl(req, '/')),
    });
  };

  ready = async (req, res) => {
    const dbOk = this.db ? await this.db.health(700) : false;
    const transport = this.identity && this.identity.stats ? this.identity.stats.transport : null;
    const checks = {
      database: dbOk ? 'ok' : 'unreachable',
      identity: transport && transport.state === 'open' ? 'circuit_open' : 'ok',
    };
    const degraded = Object.keys(checks).some((key) => checks[key] !== 'ok');
    res.status(dbOk ? 200 : 503).json({
      status: dbOk ? (degraded ? 'degraded' : 'ready') : 'not_ready',
      service: this.config.serviceName,
      checks,
      uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
    });
  };
}

module.exports = { AuthController };
