'use strict';

const crypto = require('crypto');
const Controller = require('./Controller');

/**
 * StaticPageController — the two pages that are pure information:
 *  - GET /location: the Phase-1 location-relay placeholder. The browser piece
 *    (navigator.geolocation → POST /api/location) works, the relay itself is the
 *    next milestone and belongs to services/chat's WebSocket envelope
 *    `location.update` (CONTRACTS §3.3), so nothing is broadcast yet.
 *  - GET /healthz + /api/ready: dependency probe for supervisors/gateway — red or green to
 *    anyone, the wiring behind it only to a caller holding the internal secret.
 */
class StaticPageController extends Controller {
  /** @param {{db, listingService, profileService?, communityService?, config, peers?: function}} deps */
  constructor(deps) {
    super(deps);
    this.db = deps.db;
    this.listings = deps.listingService;
    this.profiles = deps.profileService || null;
    /** The residents' rooms of the acceptances this member confirmed. Optional: without it the page is the
     *  same honest empty frame it was, and `/community` still cannot claim a feed it does not have. Named
     *  `communities` because `community` is this class's own route handler, and a property would hide it. */
    this.communities = deps.communityService || null;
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
   * What the page does carry is the mock's three-column frame, its two rails, and — since the
   * move-in handshake — the readers that answer for real: the areas the signed-in member has told
   * us they live in (the tenant profile's own suburb and city), the cities with live stock counted
   * the way the home page counts them, and the residents' room of every accommodation this member
   * was accepted into *and confirmed* (`CommunityService.ensure`, which reads chat and re-drives a
   * join chat may have missed while it was down). Rails hide themselves when their reader answers
   * nothing, and the centre card then takes the narrow container instead of sitting between blanks.
   *
   * `pending` is the honest gap between the two: a confirmed home whose room chat has not created
   * yet. It is not drawn as a room with a dead link, and it is not drawn as if the member were not
   * a resident — they are, and the next read retries.
   */
  async community(req, res) {
    const [cities, identity, community] = await Promise.all([
      this.listings.cities(5),
      this.profiles && req.user
        ? this.profiles.tenant(req.user, this.cookieHeader(req))
        : Promise.resolve({ tenant: null }),
      this.communities && req.user
        ? this.communities.ensure(req.user).catch(() => ({ homes: [], groups: [], chatOk: false }))
        : Promise.resolve({ homes: [], groups: [], chatOk: false }),
    ]);
    const groups = community.groups.map((group) => ({
      ...group,
      url: this.communities ? this.communities.roomUrl(group) : '',
      title: group.displayName || (group.listing && group.listing.title) || 'Your building',
      listingUrl: group.listingId ? `/listing/${group.listingId}` : '',
    }));
    const rooms = new Set(groups.map((group) => group.listingId));
    return this.render(req, res, 'community', {
      title: 'Community — AccoFinder',
      description: 'Questions for the people who know a street, answered by the residents around you.',
      activeNav: 'community',
      cities,
      myAreas: StaticPageController.areasOf(identity.tenant),
      groups,
      pending: community.homes.filter((home) => !rooms.has(home.listingId)),
      hasHomes: community.homes.length > 0,
      chatOk: Boolean(community.chatOk),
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
    const operator = this.isOperator(req);
    const out = {
      ok: true, service: 'web', uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
      db: false,
    };
    const extra = {};
    let status = 200;
    try {
      await this.db.ping();
      out.db = true;
      if (operator) extra.listings_live = await this.listings.countLive().catch(() => 0);
    } catch (err) {
      out.ok = false;
      /* The driver's sentence names the host, the port and the role that could not connect. A
         probe reading this route wants red or green; the cause belongs in the log and in the
         operator copy below. */
      if (operator) extra.error = err.message;
      status = 503;
    }
    if (operator) {
      extra.env = this.config.env;
      extra.fixtures_enabled = this.config.fixturesEnabled;
    }
    // CONTRACTS §1: an unreachable identity service is a degraded state, not a 500.
    const identity = this.sessionAuth && this.sessionAuth.identityState
      ? this.sessionAuth.identityState()
      : { available: true };
    if (operator) out.identity = identity;
    if (identity && identity.available === false) {
      out.ok = false;
      out.identity_unavailable = true;
      status = status === 200 ? 503 : status;
    }
    return this.json(res, Object.assign(out, extra), status);
  }

  /**
   * GET /api/ready — dependency detail, per DEPLOYMENT §6. Only this service's own
   * database answers 503: an unreachable account service degrades the pages that need
   * a live session while the rest still render, so a load balancer must not drop the
   * instance for it.
   *
   * Publicly every check is one of a handful of state words, and privately it is the same
   * answer with the sentence that produced it. This route has no session in front of it — that
   * is what makes it a probe — so "which peer, why, how many rows are live" is only for a
   * caller that carries CONTRACTS §8's secret.
   */
  async ready(req, res) {
    const operator = this.isOperator(req);
    const checks = { database: 'unknown', identity: 'unknown' };
    const problems = {};
    let detail = 'ready';
    try {
      await this.db.ping();
      checks.database = 'ok';
    } catch (err) {
      problems.database = (err && err.message) || 'unreachable';
      checks.database = 'unreachable';
      detail = 'not_ready';
    }
    const identity = this.sessionAuth && this.sessionAuth.identityState
      ? this.sessionAuth.identityState()
      : { available: true };
    if (identity.available === false) {
      problems.identity = identity.last_problem || 'unreachable';
      checks.identity = 'unreachable';
    } else {
      checks.identity = 'ok';
    }
    if (detail === 'ready' && identity.available === false) detail = 'degraded';

    // A tripped breaker is what an operator wants to see here: which peer, and that the
    // pages around it are serving their fallback rather than queueing on a dead socket.
    const peers = this.peers ? this.peers() : {};
    for (const [peer, state] of Object.entries(peers)) {
      if (state === 'ok') {
        checks[peer] = 'ok';
        continue;
      }
      // `peerStatus()` carries the last transport message, which quotes an internal origin.
      const [word, ...rest] = String(state).split(' (');
      checks[peer] = word === 'closed' ? 'ok' : word;
      if (rest.length) problems[peer] = String(state);
      if (detail === 'ready') detail = 'degraded';
    }

    const body = {
      status: detail,
      service: 'web',
      checks,
      uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
    };
    if (operator) {
      if (Object.keys(problems).length) body.problems = problems;
      body.listings_live = detail === 'not_ready' ? 0 : await this.listings.countLive().catch(() => 0);
    }
    return this.json(res, body, detail === 'not_ready' ? 503 : 200);
  }

  /**
   * @param {{headers?:object}} req
   * @returns {boolean} true when the caller presents the shared internal secret (CONTRACTS §8),
   * compared in constant time. A deployed web answers its own settings with it; a stranger
   * browsing the site gets the red-or-green answer.
   */
  isOperator(req) {
    const expected = this.config.internalSecret;
    if (!expected) return false;
    const given = String((req.headers && req.headers['x-internal-token']) || '');
    if (!given || given.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(given, 'utf8'), Buffer.from(expected, 'utf8'));
  }
}

module.exports = StaticPageController;
