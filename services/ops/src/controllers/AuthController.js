'use strict';
const crypto = require('crypto');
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

  /**
   * GET /healthz + /api/health — red-or-green for the platform probe, and the wiring behind
   * that colour for whoever operates this console.
   *
   * The route cannot require a session: Azure's probe and the deploy workflow's poll have no
   * cookie, and the workflow decides whether a deploy landed from this answer. That is also why
   * the open answer stops at "the service is up and its database answers". The database's user
   * name, the listen port, the identity peer's internal base URL and whether a secret is set at
   * all answer a different question — "what is here worth attacking?" — and a person browsing
   * subdomains is not the one who asked it.
   */
  health = async (req, res) => {
    const dbOk = this.db ? await this.db.health(700) : false;
    const transport = this.identity && this.identity.stats ? this.identity.stats.transport : null;
    const body = {
      ok: dbOk,
      service: this.config.serviceName,
      uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
    };
    if (this.isOperator(req)) {
      body.port = this.config.port;
      body.db = { database: this.config.db.database, user: this.config.db.user, reachable: dbOk };
      body.identity = transport;
      body.internal_token = { configured: !!this.config.internalSecret };
      body.login_url = this.config.loginUrl(this.selfUrl(req, '/'));
    }
    res.status(dbOk ? 200 : 503).json(body);
  };

  /**
   * A signed-in operator, or a machine that presents CONTRACTS §8's shared secret — compared in
   * constant time, never echoed, and useless as a probe: a wrong token and a missing one get the
   * same short answer.
   * @param {{headers?:object, isOps?:boolean, user?:object}} req
   * @returns {boolean}
   */
  isOperator(req) {
    if (req.isOps || (req.user && this.auth.isOps(req.user))) return true;
    const expected = this.config.internalSecret;
    if (!expected) return false;
    const given = String((req.headers && req.headers['x-internal-token']) || '');
    if (!given) return false;
    const a = Buffer.from(given, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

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
