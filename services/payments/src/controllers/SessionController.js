'use strict';
const { HttpError } = require('../core/HttpError');
const { BillingService } = require('../services/BillingService');

/**
 * SessionController — the endpoints every AccoFinder service exposes for the shared
 * navbar and the probes, plus the money service's richer readiness answer:
 *
 *   GET /api/health  → always 200 if the process is up (no DB, no peers) — Azure probe
 *   GET /healthz     → alias
 *   GET /api/ready   → DB round trip + gateway/identity/notify breaker states; a peer
 *                      being down is `degraded` (200), the database being down is 503
 *                      (ARCHITECTURE §9.2: never take a service out for a peer outage)
 *   GET /api/me      → who you are (via IdentityClient) + what this portal shows you
 *   POST /api/logout → forwarded to the account service (nobody else writes identity)
 */
class SessionController {
  constructor({ config, logger, identity, auth, db, gateway, notify, ledger, events }) {
    this.config = config;
    this.logger = logger;
    this.identity = identity;
    this.auth = auth;
    this.db = db;
    this.gateway = gateway;
    this.notify = notify;
    this.ledger = ledger;
    this.events = events;
    this.health = this.health.bind(this);
    this.ready = this.ready.bind(this);
    this.status = this.status.bind(this);
    this.me = this.me.bind(this);
    this.logout = this.logout.bind(this);
  }

  /** No auth, no DB, no peer — a live process is a healthy process. */
  health(req, res) {
    res.json({ status: 'ok', service: 'payments', gateway: this.gateway.name, live: !!this.gateway.isLive });
  }

  /** GET /api/ready — can this service actually do its job right now? */
  async ready(req, res, next) {
    try {
      const report = await this.#report();
      res.status(report.status).json(report.body);
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/status — public ops detail (no secrets): counts + breaker states. */
  async status(req, res, next) {
    try {
      const report = await this.#report({ verbose: true });
      res.status(200).json(report.body);
    } catch (err) {
      next(err);
    }
  }

  async #report({ verbose = false } = {}) {
    const [db, outbox, gatewayState] = await Promise.all([
      this.db.ping(1500).catch((err) => ({ ok: false, ms: 0, error: err.message })),
      verbose ? this.events.count().catch(() => ({ total: 0 })) : Promise.resolve(null),
      Promise.resolve(this.gateway.availability ? this.gateway.availability() : { name: this.gateway.name }),
    ]);
    const body = {
      service: 'payments',
      status: db.ok ? 'ready' : 'not_ready',
      database: { ok: db.ok, name: this.config.db.database, ms: db.ms },
      gateway: {
        name: (gatewayState && gatewayState.name) || this.gateway.name,
        live: !!(gatewayState && gatewayState.live),
        reachable: !gatewayState || gatewayState.reachable !== false,
        breaker: (gatewayState && gatewayState.breaker)
          || (this.gateway.breaker ? this.gateway.breaker.stateJson() : null),
        detail: gatewayState ? gatewayState.detail || null : null,
      },
      identity: { available: this.identity.available, breaker: this.identity.state().breaker },
      notify: { available: this.notify.available, breaker: this.notify.state().breaker },
      money_rules: {
        platform_fee_pct: this.config.platformFeePct,
        webhook_only_state_changes: true,
        stub_checkout_enabled: this.config.stubGatewayActive(),
      },
      at: new Date().toISOString(),
    };
    if (outbox) body.outbox = outbox;
    if (verbose) {
      body.gateway_event_count = await this.ledger.countGatewayEvents().catch(() => null);
      body.db_schema = this.config.dbSchema;
    }
    // A peer outage is degradation (200); only our own database is not_ready (503).
    return { status: db.ok ? 200 : 503, body };
  }

  /** GET /api/me — the shared navbar's answer, plus what this portal is for you. */
  async me(req, res, next) {
    try {
      // optionalIdentity() already tried and swallowed a peer outage (so the navbar can
      // still render its logged-out state). Re-resolving here would throw a raw
      // PeerUnavailableError and be reported as a 500 instead of an honest 503.
      if (req.identityUnavailable) {
        throw HttpError.identityUnavailable('The account service is not answering, so we cannot confirm who you are');
      }
      const user = req.user || (req.sessionToken ? await this.auth.resolve(req, res) : null);
      if (!user) throw HttpError.unauthenticated('No valid cf_session cookie');
      const lens = BillingService.roleLens(user);
      res.json({
        user: {
          id: user.id,
          email: user.email,
          full_name: user.full_name,
          role: user.role,
          is_verified: user.is_verified,
          is_suspended: user.is_suspended,
          // The shared bar's doors are per grant now (brief §4); this desk's own framing stays on `role`,
          // because the money a member owes and the money a member earns are read from the ledger, not a column.
          capabilities: user.capabilities || [],
        },
        portal: {
          app: 'payments',
          title: lens.title,
          allowed: true,
          money_view: user.role,
          gateway: this.gateway.name,
          live_gateway: !!this.gateway.isLive,
          register_url: this.config.registerUrl,
        },
      });
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/logout — revoke at the account service, drop our cache + the cookie. */
  async logout(req, res, next) {
    try {
      const revoked = await this.identity.logout(req.sessionToken, req.headers.cookie);
      res.clearCookie(this.config.cookieName, {
        domain: this.config.cookieDomain, path: '/', httpOnly: true, sameSite: 'lax',
      });
      this.logger.info(`logout forwarded=${revoked ? 'ok' : 'skipped'}`);
      res.json({ ok: true, revoked });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { SessionController };
