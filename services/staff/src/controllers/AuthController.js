'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * AuthController — the identity/ops endpoints every AccoFinder service exposes so the
 * shared navbar and the dev scripts work on any subdomain (docs/CONTRACTS.md §1 + §4,
 * ARCHITECTURE §9 "health endpoints").
 *
 *   GET  /healthz     this service + own database + each peer, no auth
 *   GET  /api/ready   same dependencies, in the platform's readiness shape: only our own
 *                     database can make it 503, a peer down is "degraded" (§6)
 *   GET  /api/me      who am I (proxied to account /api/session/validate)
 *   POST /api/logout  asks account to revoke the session, then clears our cookie
 *
 * There is no login form here on purpose: `cf_session` is issued only by
 * services/account (§1), so staff redirects to account's /login?next=.
 */
class AuthController {
  constructor({ config, auth, dashboard = null, db = null, logger = null }) {
    this.config = config;
    this.auth = auth;
    this.dashboard = dashboard;
    this.db = db;
    this.logger = logger;
    this.startedAt = Date.now();
  }

  selfUrl(req, path = '/') {
    // x-forwarded-host survives the gateway's Host rewrite; 127.0.0.1 would not get the cookie.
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
        // Brief §4: the shared bar opens a door per grant, so the list has to travel with the answer it reads.
        capabilities: user.capabilities || [],
      },
      staff: this.auth.isStaff(user),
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
   * GET /healthz — ARCHITECTURE §9.1: reports degraded dependencies instead of
   * pretending to be fine. No auth, no writes; only the internal token is echoed as
   * a boolean, never its value.
   */
  health = async (req, res) => {
    const dbOk = this.db ? await this.db.health(700) : false;
    const body = {
      ok: dbOk,
      service: this.config.serviceName,
      port: this.config.port,
      uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
      db: { database: this.config.db.database, user: this.config.db.user, reachable: dbOk },
      sources: {
        market: this.config.marketSource,
        users: this.config.userSource,
        dev_verify_path: this.config.allowDevVerify,
      },
      peers: this.dashboard ? this.dashboard.health() : undefined,
      internal_token: { configured: !!this.config.internalSecret },
      login_url: this.config.loginUrl(this.selfUrl(req, '/')),
    };
    res.status(dbOk ? 200 : 503).json(body);
  };

  /**
   * GET /api/ready — dependency detail, per DEPLOYMENT §6. Only staff's own database
   * answers 503: a peer that is unreachable or whose breaker is open degrades the panels
   * that need it while the rest of the queue still renders, so a load balancer must not
   * drop this instance for it — that would take working capacity with it (§9.2).
   */
  ready = async (req, res) => {
    const dbOk = this.db ? await this.db.health(700) : false;
    const checks = { database: dbOk ? 'ok' : 'unreachable' };
    const peers = this.dashboard ? this.dashboard.health() : {};
    // The breaker is the live answer; a peer nobody has called yet is not a failure.
    const peer = (snap) => (snap && snap.state === 'open' ? 'circuit_open' : 'ok');
    checks.identity = peer(peers.identity && peers.identity.transport);
    checks.listings = peer(peers.market);
    checks.providers = peer(peers.providers);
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
