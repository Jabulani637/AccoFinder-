'use strict';
const { HttpError } = require('../core/HttpError');

/** How long /api/ready waits for the account service before calling it a degradation. */
const IDENTITY_PROBE_MS = 1500;

/**
 * SessionController — the three endpoints every AccoFinder service exposes for the
 * shared navbar and the health probe: /api/health, /api/me, /api/logout, plus the
 * readiness report /api/ready.
 *
 * /api/me answers through IdentityClient (never a DB read of `account`), and
 * /api/logout forwards the caller's cookie to the account service's /api/logout —
 * no other service writes account.* itself (docs/CONTRACTS.md §4).
 */
class SessionController {
  constructor({ config, identity, market, auth, logger, db = null }) {
    this.config = config;
    this.identity = identity;
    this.market = market || null;
    this.auth = auth;
    this.logger = logger;
    this.db = db;
    this.startedAt = Date.now();
    this.me = this.me.bind(this);
    this.logout = this.logout.bind(this);
    this.health = this.health.bind(this);
    this.ready = this.ready.bind(this);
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

  /**
   * GET /api/ready — dependency detail, per DEPLOYMENT §6. Only the maintenance database
   * this service owns answers 503: account or the listing service being unreachable
   * degrades the job rows that need them while the queue still renders from
   * `acco_maintenance`, and removing this instance for a peer outage would take working
   * capacity down with it (§9.2).
   */
  async ready(req, res, next) {
    try {
      const checks = { database: 'unknown', identity: 'ok', identity_breaker: 'closed', listings: 'ok' };
      let detail = 'ready';
      try {
        await this.db.ping();
        checks.database = 'ok';
      } catch (err) {
        checks.database = (err && err.message) || 'unreachable';
        detail = 'not_ready';
      }
      const identity = await this.#probeIdentity();
      if (identity !== 'ok') {
        checks.identity = identity;
        if (detail === 'ready') detail = 'degraded';
      }
      // A refused peer is visible even though the probe above never waited on it.
      const refused = Object.entries((this.identity && this.identity.stats.breakers) || {})
        .filter(([, breaker]) => breaker && breaker.open)
        .map(([peer]) => peer);
      checks.identity_breaker = refused.length ? 'open' : 'closed';
      if (refused.length && detail === 'ready') detail = 'degraded';
      const open = Object.entries((this.market && this.market.stats.breakers) || {})
        .filter(([, breaker]) => breaker && breaker.open)
        .map(([origin]) => origin);
      if (open.length) {
        checks.listings = `circuit_open (${open.join(', ')})`;
        if (detail === 'ready') detail = 'degraded';
      }

      res.status(detail === 'not_ready' ? 503 : 200).json({
        status: detail,
        service: 'provider',
        checks,
        uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * Reachability of the account service. /api/health's counters cannot answer this
   * question — nobody has called account since the last blip — so this asks it
   * directly with a token nobody can hold, and bounds the wait: a peer outage must never
   * turn the readiness probe into a hang.
   */
  async #probeIdentity() {
    const token = '0'.repeat(64);
    const probe = (async () => {
      try {
        this.identity.forget(token); // never answer a live question from the 60 s cache
        await this.identity.validate(token, null);
        return 'ok';
      } catch (err) {
        return (err && err.message) || 'unreachable';
      }
    })();
    const deadline = new Promise((resolve) => {
      const timer = setTimeout(() => resolve('probe_timeout'), IDENTITY_PROBE_MS);
      if (timer.unref) timer.unref();
    });
    return Promise.race([probe, deadline]);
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
          // The bar paints a door per grant rather than one tab per role word, so it needs the list (§4).
          capabilities: user.capabilities || [],
        },
        portal: {
          app: 'provider',
          allowed: denial === null,
          reason: denial ? denial.reason : null,
          // Not `register_url`: this service has no way to register a provider (§2.5). The field is the mart's
          // application page, and nothing reads it yet — the navbar's desk links are brief §10's job.
          apply_url: this.config.deskApplyUrl,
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
