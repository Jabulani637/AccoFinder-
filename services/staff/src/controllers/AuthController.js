'use strict';
const crypto = require('crypto');
const { HttpError } = require('../core/HttpError');

/**
 * AuthController — the identity/ops endpoints every AccoFinder service exposes so the
 * shared navbar and the dev scripts work on any subdomain (docs/CONTRACTS.md §1 + §4,
 * ARCHITECTURE §9 "health endpoints").
 *
 *   GET  /healthz     this service is up (and, to staff or a token holder, its own
 *                     database and each peer)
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
   * pretending to be fine. No writes, and the secret is only ever echoed as a boolean.
   *
   * The route is open because a load balancer has no session, which is exactly why the open
   * answer is limited to red-or-green. The database's user name, the listen port, where the
   * peers live and how many rows each desk holds describe this deployment to anyone who
   * guesses the URL, so they go out only to a caller that is already allowed in: a signed-in
   * staff member, or a machine presenting CONTRACTS §8's `X-Internal-Token`.
   */
  health = async (req, res) => {
    const dbOk = this.db ? await this.db.health(700) : false;
    const body = {
      ok: dbOk,
      service: this.config.serviceName,
      uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
    };
    if (!this.isOperator(req)) {
      res.status(dbOk ? 200 : 503).json(body);
      return;
    }
    Object.assign(body, {
      port: this.config.port,
      db: { database: this.config.db.database, user: this.config.db.user, reachable: dbOk },
      sources: {
        market: this.config.marketSource,
        users: this.config.userSource,
        dev_verify_path: this.config.allowDevVerify,
      },
      peers: this.dashboard ? this.dashboard.health() : undefined,
      internal_token: { configured: !!this.config.internalSecret },
      login_url: this.config.loginUrl(this.selfUrl(req, '/')),
    });
    res.status(dbOk ? 200 : 503).json(body);
  };

  /**
   * May this caller see how the service is wired? Two answers are yes: someone already signed
   * in with the staff grant (`identify()` runs before the routes, so `req.isStaff` is settled),
   * and a machine that presents CONTRACTS §8's shared secret — the operator's own `curl`, the
   * health poll in the deploy workflow, a peer desk. Compared in constant time and never echoed.
   * @param {{headers?:object, isStaff?:boolean}} req
   * @returns {boolean}
   */
  isOperator(req) {
    if (req.isStaff || (req.user && this.auth.isStaff(req.user))) return true;
    const expected = this.config.internalSecret;
    if (!expected) return false;
    const given = String((req.headers && req.headers['x-internal-token']) || '');
    if (!given) return false;
    const a = Buffer.from(given, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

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
