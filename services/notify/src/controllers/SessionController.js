'use strict';
const { HttpError } = require('../core/HttpError');
const { InternalAuth } = require('../core/InternalAuth');

/**
 * SessionController — the endpoints every AccoFinder service exposes for the shared
 * navbar and for the platform probes: /api/health, /healthz, /api/ready, /api/me,
 * /api/logout (docs/CONTRACTS.md §4, docs/ARCHITECTURE.md §9.3, §9.5).
 *
 * The health/readiness split is the fault-isolation contract made concrete:
 *   GET /api/health → 200 as long as THIS process is up. No DB, no auth, no peer.
 *   GET /api/ready  → 503 when the notify database or the identity service cannot be
 *                     reached, so a router can stop sending traffic without implying
 *                     the process is broken.
 */
class SessionController {
  constructor({ config, identity, auth, db, logger, engine = null }) {
    this.config = config;
    this.identity = identity;
    this.auth = auth;
    this.db = db;
    this.logger = logger;
    this.engine = engine;
    this.startedAt = Date.now();

    this.health = this.health.bind(this);
    this.ready = this.ready.bind(this);
    this.me = this.me.bind(this);
    this.logout = this.logout.bind(this);
  }

  /**
   * GET /api/health + /healthz — process liveness only, deliberately dependency-free.
   *
   * Which mail and SMS transports are wired is an operator's question, not a probe's: it names
   * the delivery stack of a deployed service to anyone who reads the URL. It stays in the answer
   * for a caller that presents CONTRACTS §8's shared secret.
   */
  health(req, res) {
    const body = {
      status: 'ok',
      service: 'notify',
      uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
    };
    if (this.isOperator(req)) {
      body.mail = this.config.mail.transport;
      body.sms = this.config.sms.transport;
    }
    res.json(body);
  }

  /**
   * A machine caller holding the internal secret — the same constant-time comparison the
   * `/internal/*` routes use, and the only credential a probe-less route can trust.
   * @param {{headers?:object, user?:object}} req
   * @returns {boolean}
   */
  isOperator(req) {
    const expected = this.config.internalSecret;
    if (!expected) return false;
    const given = String((req.headers && req.headers['x-internal-token']) || '');
    if (!given) return false;
    return InternalAuth.timingSafeEqual(given, expected);
  }

  /** GET /api/ready — bounded DB ping + identity availability (§9.2/§9.3). */
  async ready(req, res) {
    const operator = this.isOperator(req);
    const checks = { database: 'unknown', identity: 'unknown' };
    let ok = true;
    let dbProblem = null;
    try {
      await this.db.ping();
      checks.database = 'ok';
    } catch (err) {
      ok = false;
      dbProblem = (err && err.message) || 'unreachable';
      // A driver string names the host, the port and the role that failed to connect. The probe
      // that reads this answer only wants red or green, so the wording stays generic and the
      // message goes to the operator copy below and to the log.
      checks.database = 'unreachable';
    }
    let identityProblem = null;
    if (!this.identity.available) {
      ok = false;
      checks.identity = 'circuit_open';
    } else {
      const probe = await this.identity.probe();
      identityProblem = probe.detail;
      checks.identity = probe.ok ? 'ok' : (probe.detail === 'circuit_open' ? 'circuit_open' : 'unreachable');
      if (!probe.ok) ok = false;
    }
    const status = this.db.lastError && checks.database === 'ok' ? 'degraded' : (ok ? 'ok' : 'failing');
    const body = {
      status: ok ? 'ready' : 'not_ready',
      service: 'notify',
      detail: status,
      checks,
      uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
    };
    if (operator) {
      body.database_problem = dbProblem;
      body.identity_problem = identityProblem;
      body.pool = this.db.stats;
    }
    res.status(ok ? 200 : 503).json(body);
  }

  /** GET /api/me — who the visitor is, according to the identity service (§1). */
  async me(req, res, next) {
    try {
      if (!req.user && req.identityProblem) {
        // optionalIdentity() already spent its budget talking to account — resolving
        // a second time would double the latency of every request while it is down.
        throw new HttpError(503, 'identity_unavailable', req.identityProblem);
      }
      const user = req.user || await this.auth.resolve(req, res);
      if (!user) throw HttpError.unauthenticated('No valid cf_session cookie');
      const denial = this.auth.denialFor(user);
      const ownerDenial = this.auth.denialFor(user, { roles: this.config.ownerRoles });
      res.json({
        user: {
          id: user.id,
          email: user.email,
          full_name: user.full_name,
          role: user.role,
          is_verified: user.is_verified,
          is_suspended: user.is_suspended,
          // Brief §4: the bar paints a door per grant, so the list travels with the answer it reads.
          capabilities: user.capabilities || [],
        },
        portal: {
          app: 'notify',
          allowed: denial === null,
          // The bell belongs to every role; the premium toggle only to owners.
          is_owner: ownerDenial === null,
          owner_only_reason: ownerDenial ? ownerDenial.reason : null,
          // The owner desk is applied for on the mart, never registered for (§2.5). Unread so far; see
          // services/provider's `/api/me` for the same rename.
          apply_url: this.config.deskApplyUrl,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/logout — forward the revocation to the account service (only PHP writes
   * sessions, CONTRACTS §4), then drop this process' cached identity + the cookie.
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
