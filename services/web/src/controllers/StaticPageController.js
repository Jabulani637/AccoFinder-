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
  /** @param {{db, listingService, profileService?, config, peers?: function}} deps */
  constructor(deps) {
    super(deps);
    this.db = deps.db;
    this.listings = deps.listingService;
    this.profiles = deps.profileService || null;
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
   * GET /community — the frame of hi-fi 16, filled only with what this platform can prove.
   *
   * 16-community.png draws a social feed: a composer, posts with like and comment counts, a
   * filter rail of All/Looking/Tips/Services, and a "Home services" panel. No table on this
   * platform holds a post, a like or a comment, and the provider directory that the services
   * panel would point at answers `requireProviderPage()` — a seeker who clicked it lands on a
   * role wall. So none of that is drawn: an empty feed rendered as a full one is a promise
   * dressed up as a design, and the numbers in it would have to be invented.
   *
   * What the page does carry is the mock's three-column frame and its two rails, each filled
   * from a reader that exists: the areas the signed-in member has told us they live in (the
   * tenant profile's own suburb and city), and the cities with live stock, counted the same way
   * the home page counts them. Both rails hide themselves when their reader answers nothing,
   * and the centre card then takes the narrow container instead of sitting between two blanks.
   */
  async community(req, res) {
    const [cities, identity] = await Promise.all([
      this.listings.cities(5),
      this.profiles && req.user
        ? this.profiles.tenant(req.user, this.cookieHeader(req))
        : Promise.resolve({ tenant: null }),
    ]);
    return this.render(req, res, 'community', {
      title: 'Community — AccoFinder',
      description: 'Neighbourhood Q&A and local tips are coming soon.',
      activeNav: 'community',
      cities,
      myAreas: StaticPageController.areasOf(identity.tenant),
    });
  }

  /**
   * "Your areas", from the one address record a seeker fills in. Each row links to the search
   * that answers it: a city is a filter Find actually has (`?city=`, matched against the unit's
   * own city), a suburb is a keyword (`?q=`, because no column filters on suburb — the search
   * looks through titles, descriptions and addresses instead).
   *
   * @param {import('../models/TenantProfile')|null} tenant
   */
  static areasOf(tenant) {
    if (!tenant) return [];
    const areas = [];
    const suburb = String(tenant.suburb || '').trim();
    const city = String(tenant.city || '').trim();
    if (suburb) areas.push({ name: suburb, params: { q: suburb } });
    if (city && city.toLowerCase() !== suburb.toLowerCase()) areas.push({ name: city, params: { city } });
    return areas;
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
