'use strict';

const Controller = require('./Controller');

/**
 * StaticPageController — the two pages that are pure information:
 *  - GET /location: the Phase-1 location-relay placeholder. The browser piece
 *    (navigator.geolocation → POST /api/location) works, the relay itself is the
 *    next milestone and belongs to services/chat's WebSocket envelope
 *    `location.update` (CONTRACTS §3.3), so nothing is broadcast yet.
 *  - GET /healthz: dependency probe for supervisors/gateway.
 */
class StaticPageController extends Controller {
  /** @param {{db, listingService, config, peers?: function}} deps */
  constructor(deps) {
    super(deps);
    this.db = deps.db;
    this.listings = deps.listingService;
    /** () => {{chat|account|provider|notify: 'ok'|'circuit_open (…)'}} — the kernel's breakers. */
    this.peers = deps.peers || null;
    this.startedAt = Date.now();
  }

  async location(req, res) {
    return this.render(req, res, 'location', {
      title: 'Share my location — AccoFinder',
      description: 'Try the browser geolocation prompt; the relay to chat is the next milestone.',
      activeNav: 'find',
      wsUrl: `${this.config.chatPublicUrl.replace(/^http/, 'ws')}/ws`,
      chatUrl: this.config.chatPublicUrl,
      scripts: ['location.js'],
    });
  }

  /**
   * GET /community — Phase-1 placeholder. The seeker community (neighbourhood Q&A,
   * local tips, share-a-flat listings) is a planned surface; the navbar already
   * links here so the page must render with a meaningful empty state rather than 404.
   */
  async community(req, res) {
    return this.render(req, res, 'community', {
      title: 'Community — AccoFinder',
      description: 'Neighbourhood Q&A and local tips are coming soon.',
      activeNav: 'community',
    });
  }

  /**
   * GET /api/health — CONTRACTS §4: liveness only, never auth, never the DB.
   * The Azure probe and scripts/smoke-test.mjs poll this, so it must answer even
   * while PostgreSQL or the account service are down.
   */
  async health(req, res) {
    return this.json(res, {
      status: 'ok', service: 'web', uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
    });
  }

  /** GET /healthz → {ok, db, listings_live, fixtures, identity} (dependency detail). */
  async readiness(req, res) {
    const out = {
      ok: true, service: 'web', uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
      env: this.config.env, fixtures_enabled: this.config.fixturesEnabled,
      db: false, listings_live: 0, identity: null, error: null,
    };
    let status = 200;
    try {
      await this.db.ping();
      out.db = true;
      out.listings_live = await this.listings.countLive().catch(() => 0);
    } catch (err) {
      out.ok = false;
      out.error = err.message;
      status = 503;
    }
    // CONTRACTS §1: an unreachable identity service is a degraded state, not a 500.
    out.identity = this.sessionAuth && this.sessionAuth.identityState
      ? this.sessionAuth.identityState()
      : { available: true };
    if (out.identity && out.identity.available === false) {
      out.ok = false;
      out.identity_unavailable = true;
      status = status === 200 ? 503 : status;
    }
    return this.json(res, out, status);
  }

  /**
   * GET /api/ready — dependency detail, per DEPLOYMENT §6. Only this service's own
   * database answers 503: an unreachable account service degrades the pages that need
   * a live session while the rest still render, so a load balancer must not drop the
   * instance for it.
   */
  async ready(req, res) {
    const checks = { database: 'unknown', identity: 'unknown' };
    let detail = 'ready';
    try {
      await this.db.ping();
      checks.database = 'ok';
    } catch (err) {
      checks.database = (err && err.message) || 'unreachable';
      detail = 'not_ready';
    }
    const identity = this.sessionAuth && this.sessionAuth.identityState
      ? this.sessionAuth.identityState()
      : { available: true };
    checks.identity = identity.available === false ? (identity.lastProblem || 'unreachable') : 'ok';
    if (detail === 'ready' && identity.available === false) detail = 'degraded';

    // A tripped breaker is what an operator wants to see here: which peer, and that the
    // pages around it are serving their fallback rather than queueing on a dead socket.
    const peers = this.peers ? this.peers() : {};
    for (const [peer, state] of Object.entries(peers)) {
      checks[peer] = state;
      if (detail === 'ready' && state !== 'ok') detail = 'degraded';
    }

    return this.json(res, {
      status: detail,
      service: 'web',
      checks,
      listings_live: detail === 'not_ready' ? 0 : await this.listings.countLive().catch(() => 0),
      uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
    }, detail === 'not_ready' ? 503 : 200);
  }
}

module.exports = StaticPageController;
