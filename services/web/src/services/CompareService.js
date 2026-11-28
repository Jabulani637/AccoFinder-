'use strict';

const Compare = require('../models/Compare');
const Listing = require('../models/Listing');
const Proximity = require('../core/Proximity');

/**
 * CompareService — the four places a seeker saved, gathered with everything §5 ranks them on.
 *
 * Three readers, none of which this service owns and none of which may cost the seeker the page:
 *
 *   - `DemandService.shortlist()` — the seeker's own bookmarks, newest first. This is the only scope
 *     the page has: it compares what *they* saved, and it never picks the units for them.
 *   - `ListingRepository.findLiveByIds()` + `ListingService.hydrate()` — the units themselves, still
 *     standing. A bookmark whose unit was withdrawn is not an error; it is one less row, counted on
 *     the page so a seeker is not left wondering where a place went.
 *   - `PortalClient.responseTimes()` and `MapsClient.route()` — the two signals www cannot compute
 *     from its own tables. The offers are portal's and the roads are the map service's, so both come
 *     back as answers, and `null` from either is a row that is not scored on that signal rather than a
 *     500. §5's ranking is only honest if an outage degrades to a visible gap.
 *
 * The destination arrives as `?to_lat/to_lng` on the page URL, which is the same shape
 * `MapsController.route` and the find page already use. That is what makes the trip part of the score
 * at all: measured in the model, server-side, once per load, so the page a seeker sees and the number
 * beside "The trip to the place you travel to" cannot disagree. The cost is that choosing a place
 * reloads the page — four units is four route calls, and a reload on a phone over a bookmark list is
 * cheaper than a second implementation of the arithmetic in a browser.
 *
 * The order is the seeker's own (saved newest first) until `Compare` re-ranks it, so a page with no
 * destination and no reply data is still the list they made, not an arbitrary one from Postgres —
 * `findLiveByIds` has no `ORDER BY`, and this file is what puts the order back.
 */
class CompareService {
  /**
   * @param {{demandService?, listingRepo?, listingService?, promotionService?, portal?, maps?, logger?}} deps
   *
   * Named one by one rather than `Object.assign`, because every seat here is optional and a service
   * wired under the wrong key would read as a seeker with nothing saved rather than as a mistake.
   */
  constructor(deps = {}) {
    this.demand = deps.demandService || null;
    this.listingRepo = deps.listingRepo || null;
    this.listingService = deps.listingService || null;
    this.promotions = deps.promotionService || null;
    this.portal = deps.portal || null;
    this.maps = deps.maps || null;
    this.logger = deps.logger || null;
  }

  /**
   * The destination a page-load was asked for, or `null` when none was given.
   *
   * `to_lat`/`to_lng` are validated by `Proximity.point` — the same rule the find page uses, so a
   * hand-typed pin outside ±90/±180 is dropped here exactly as it is there. The label is carried
   * through the URL only so the page can name the place it measured to; it is trimmed, and it never
   * reaches a provider call.
   *
   * @param {object} query
   * @returns {{lat: number, lng: number, label: string}|null}
   */
  static destination(query = {}) {
    // Both halves or neither. `Number('')` is 0 and 0 is a valid coordinate, so the form this page
    // posts with JavaScript switched off — two empty hidden inputs — would otherwise turn into a pin
    // in the Atlantic and every route on the page would be measured to Null Island.
    const blank = (value) => value === undefined || value === null || String(value).trim() === '';
    if (blank(query.to_lat) || blank(query.to_lng)) return null;
    const point = Proximity.point({ lat: query.to_lat, lng: query.to_lng });
    if (!point) return null;
    const label = String(query.to_label || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return { ...point, label: label || 'the place you chose' };
  }

  /**
   * The route answer, reduced to the one trip a score can use.
   *
   * Car first, walking only when the road did not answer: §5's commute is a trip a person makes, and
   * the weights say so in the open. A route that is not a number is no trip at all — `routes` can come
   * back `{}` when the map service finds no path between two pins, and printing "0 min" for that would
   * rank the unreachable place as the best one on the page.
   *
   * @param {{ok: boolean, routes?: object, problem?: string}|null} out
   * @returns {{minutes: number, km: number|null, mode: string}|{reason: string}}
   */
  static tripOf(out) {
    if (!out || !out.ok) return { reason: 'unreachable' };
    const routes = out.routes || {};
    const candidates = [
      ['driving', 'car'],
      ['walking', 'walking'],
    ];
    for (const [key, mode] of candidates) {
      const route = routes[key];
      if (!route || route.ok !== true) continue;
      const minutes = Number(route.minutes);
      if (!Number.isFinite(minutes) || minutes <= 0) continue;
      const km = Number(route.km);
      return { minutes, km: Number.isFinite(km) && km > 0 ? km : null, mode };
    }
    return { reason: 'no_route' };
  }

  /**
   * The answer for a unit that is not in portal's Map.
   *
   * `PortalClient.responseTimes()` keeps two absences apart on purpose, and this is the second one: a
   * peer that did not answer is `null` for the whole call, while a unit nobody has made an offer on is
   * simply not in the map (see the client's own docstring). Read the second as the first and the page
   * tells a seeker "the answer times could not be read just now" about a room that has never been
   * offered on — AccoFinder's outage invented into a fact about a landlord, and the one reply sentence
   * a seeker would rather have read left unsaid.
   */
  static NO_THREADS = Object.freeze({
    threads: 0, asked: 0, answered: 0, awaiting: 0, median_hours: null, avg_hours: null,
  });

  /**
   * The comparison a seeker's page prints.
   *
   * @param {object} user the signed-in seeker
   * @param {{destination?: {lat:number,lng:number,label:string}|null, today?: Date|string}} [options]
   * @returns {Promise<{compare: object, saved: number, live: number, withdrawn: number,
   *   read_failed: boolean, place: object|null}>}
   */
  async forUser(user, { destination = null, today = new Date() } = {}) {
    // `null` from either reader means the read failed, `[]` means there was nothing to read, and the
    // page says the two apart. Folded together, a database that would not answer becomes "you have not
    // saved anything yet" — a sentence about the seeker's own list that the seeker knows is untrue.
    const marks = await this.#marks(user);
    const ids = marks ? marks.map((mark) => mark.id) : [];
    const rows = await this.#live(ids);
    const readFailed = marks === null || rows === null;
    const standing = rows || [];
    const live = standing.slice(0, Compare.MAX_UNITS);
    const listings = await this.#hydrated(live);
    await this.#advertised(listings);
    const replies = await this.#replies(live.map((row) => row.id));
    const trips = destination && this.maps
      ? await Promise.all(listings.map((listing) => this.#trip(listing, destination)))
      : listings.map(() => null);

    const units = listings.map((listing, index) => ({
      listing,
      reply: replies ? (replies.get(String(listing.id)) || CompareService.NO_THREADS) : null,
      commute: destination
        ? (listing.hasCoordinates ? trips[index] : { reason: 'no_pin' })
        : { reason: 'no_place' },
      saved_at: live[index] ? live[index].saved_at : null,
    }));

    return {
      compare: Compare.of({ units, place: destination, today }),
      saved: marks ? marks.length : 0,
      live: listings.length,
      // Only a read that succeeded can tell a withdrawn place from one that was never fetched.
      // And a save the page is not allowed to show is not a save that was taken down: four is this
      // page's own limit, so the cap comes off the count before anything is called withdrawn —
      // otherwise a seeker with six standing places is told that two of them have gone.
      withdrawn: readFailed ? 0 : Math.max(0, marks.length - standing.length),
      beyond: readFailed ? 0 : Math.max(0, standing.length - live.length),
      read_failed: readFailed,
      place: destination,
    };
  }

  // ============================================================ the three readers, each allowed to fail

  /** The seeker's own bookmarks, newest first, or `null` when the list could not be read. */
  async #marks(user) {
    if (!this.demand || !this.demand.shortlist) return [];
    try {
      const out = await this.demand.shortlist(user);
      return Array.isArray(out) ? out : null;
    } catch (err) {
      if (this.logger) this.logger.warn('shortlist not read', { message: err.message });
      return null;
    }
  }

  /**
   * The bookmarks that still stand, in the order they were saved, or `null` when they could not be read.
   *
   * `findLiveByIds` answers in whatever order Postgres returns, so the shortlist's order is re-applied
   * here rather than trusted from the database. A bookmark with no live row is simply not in the result,
   * and `withdrawn` on the page is the only place that number is mentioned — which is why a read that
   * failed must not come back here as an empty list.
   */
  async #live(ids) {
    if (!ids.length) return [];
    // `null` = the read failed; `[]` = it answered and there was nothing. Kept apart all the way to
    // `read_failed`, so a database that is down is never printed as a seeker who saved nothing.
    let rows = null;
    if (this.listingRepo) {
      try {
        const found = await this.listingRepo.findLiveByIds(ids);
        rows = Array.isArray(found) ? found : null;
      } catch (err) {
        if (this.logger) this.logger.warn('saved units not read', { message: err.message });
        rows = null;
      }
    } else {
      rows = [];
    }
    const byId = new Map((rows || []).map((row) => [String(row.id), row]));
    // CF_FIXTURES=1: a saved demo place has no row in the listings table to be read back, so the
    // fixture loader stands in for it — marked as a sample, the same face `findViewable` gives it. Only
    // ids the database did not answer with reach here, and only while fixtures are actually enabled.
    const fixtures = this.#fixtures();
    const standing = [];
    for (const id of ids) {
      const row = byId.get(String(id));
      if (row) { standing.push(row); continue; }
      const fixture = fixtures ? fixtures.byId(id) : null;
      if (fixture) standing.push({ ...fixture, isFixture: true });
    }
    // A read that failed and stood nothing in for any bookmark is a failure, not an empty list.
    if (rows === null && !standing.length) return null;
    return standing;
  }

  /** The fixture loader behind `ListingService`, when `CF_FIXTURES=1` and it may stand in for a row. */
  #fixtures() {
    const loader = this.listingService && this.listingService.fixtures;
    return loader && loader.enabled === true && typeof loader.byId === 'function' ? loader : null;
  }

  /** Listings, with the landlord behind each one; a failed hydration still leaves the unit to rank. */
  async #hydrated(rows) {
    if (!rows.length) return [];
    try {
      if (this.listingService && this.listingService.hydrate) {
        const listings = await this.listingService.hydrate(rows);
        if (Array.isArray(listings) && listings.length === rows.length) return listings;
      }
    } catch (err) {
      if (this.logger) this.logger.warn('saved units not hydrated', { message: err.message });
    }
    return rows.map((row) => Listing.fromRow(row));
  }

  /** Portal's per-unit answer times, or `null` when the peer did not answer — `Compare` prints that. */
  async #replies(ids) {
    if (!ids.length || !this.portal || !this.portal.responseTimes) return null;
    try {
      const out = await this.portal.responseTimes(ids);
      return out instanceof Map ? out : null;
    } catch (err) {
      if (this.logger) this.logger.warn('reply times not read', { message: err.message });
      return null;
    }
  }

  /**
   * The advertised price, attached in place on each listing.
   *
   * `PromotionService.attach` is already fail-open: a portal that does not answer leaves `advertised`
   * null and the asking rent standing. That matters more here than on a card, because the rent is the
   * heaviest weight on the page — a score built on a figure the seeker was never shown would rank
   * places by a price that does not exist (§6's one figure at a time).
   */
  async #advertised(listings) {
    if (!this.promotions || !listings.length) return;
    try {
      await this.promotions.attach(listings);
    } catch (err) {
      if (this.logger) this.logger.warn('advertised price not read', { message: err.message });
    }
  }

  /** One trip, measured from the unit's own pin. A unit with no pin is never asked for. */
  async #trip(listing, destination) {
    if (!listing.hasCoordinates) return { reason: 'no_pin' };
    try {
      const out = await this.maps.route({
        from: listing.mapCoordinates,
        to: { lat: destination.lat, lng: destination.lng },
      });
      return CompareService.tripOf(out);
    } catch (err) {
      if (this.logger) this.logger.warn('route not measured', { message: err.message });
      return { reason: 'unreachable' };
    }
  }
}

module.exports = CompareService;
