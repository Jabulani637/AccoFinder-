'use strict';

const { HttpError } = require('../core/HttpError');
const { Logger } = require('../core/Logger');
const { PriceInsights } = require('../models/PriceInsights');
const { PriceSuggestion } = require('../models/PriceSuggestion');

/**
 * PriceInsightService — §9's measures, read for one of this landlord's units, and nothing else.
 *
 * `models/PriceInsights` is pure arithmetic over numbers. This file is the half that knows where those
 * numbers come from, and it holds to four rules:
 *
 * - **It never writes.** Not a price, not a flag, not a "landlord has seen this" receipt. The screen
 *   that shows these figures has a button beside them that changes a rent, and the two jobs have to
 *   stay separable: an insight that could also move a price would be a suggestion with extra steps.
 * - **Ownership is checked by the read that already checks it.** `listingService.get(landlordId, id)` is
 *   the same call Phase 3's suggestion uses: it answers "not your listing" with a 404 before any of the
 *   five counts below run. A tool that scoped by `listing_id` alone would be the one door in this
 *   service through which another landlord's offer counts, application statuses and price trail can be
 *   read.
 * - **A read that fails degrades the page, it does not fail the request.** The pricing screen still has
 *   to show a landlord their rent, their floor and their tier when a count query throws, so each peer
 *   read is answered with the empty shape its measure treats as "nothing recorded". `PriceInsights`
 *   then prints the honest sentence about an empty set instead of a number that came from nowhere —
 *   which is why the fallbacks here are `{}`/`[]` and not zeros with a label of their own.
 * - **No private number is fetched.** `price_floor_zar`, `auto_accept_zar` and `auto_reject_zar` are on
 *   the listing row this service already holds and are never passed into the model, so an insight page
 *   cannot be the place a landlord's undisclosed limit first appears — including in the sentences below,
 *   which are built from asking prices, agreed rents and counts only.
 *
 * What it cannot see, and says so through `PriceInsights.absent()`: whether a unit is *actually* let
 * (portal has no occupancy read, so vacancy counts from the advertised move-in date, the same limit
 * Phase 3 documents), whether a seeker abandoned an application form (no row is written for a start),
 * and anything about disputes or satisfaction (no table records either).
 */
class PriceInsightService {
  constructor({ config, demand, listings, applications, negotiations, listingService }) {
    this.config = config;
    this.demand = demand;
    this.listings = listings;
    this.applications = applications;
    this.negotiations = negotiations;
    this.listingService = listingService;
  }

  /** §10's rollout: the same two keys as the offer rail and the suggestion tool, so a landlord who has
   *  one has all three, and a landlord who has neither is not shown a page that implies they do. */
  enabledFor(landlordId) {
    return typeof this.config.hybridPricingFor === 'function'
      ? this.config.hybridPricingFor(landlordId)
      : false;
  }

  /**
   * The five measures for one unit, with every number they were worked out of.
   *
   * The price trail is read at its cap (`rentHistory` allows 50 and this asks for 50) because §9's
   * "gap between final and list price" needs the rent that stood on each agreement's own day, and a
   * landlord who has repriced a unit fourteen times has agreements that a 12-row window would miss. A
   * thread whose day no row covers is counted and named as unknown rather than measured against a
   * nearer price — the alternative is a gap figure that quietly gets less accurate the longer a unit
   * has been listed.
   *
   * @param {number|string} landlordId
   * @param {number|string} listingId
   * @param {{today?: Date}} [clock]
   * @returns {Promise<{listing: object, insights: object, enabled: boolean}>}
   */
  async forListing(landlordId, listingId, { today = PriceInsights.today() } = {}) {
    if (!this.listingService) throw HttpError.conflict('Insights are not wired on this service');
    const listing = await this.listingService.get(landlordId, listingId);
    const id = listing.id;
    const [demand, summary, agreements, history, applications] = await Promise.all([
      this.#read('demand', () => this.demand.forListing(id, { days: PriceSuggestion.WINDOW_DAYS }),
        { views: 0, saves: 0, applications: 0 }),
      this.#read('offers', () => this.negotiations.offerSummary(id), {}),
      this.#read('agreements', () => this.negotiations.agreementsOnListing(id, { limit: 50 }), []),
      this.#read('history', () => this.listings.rentHistory(id, { limit: 50 }), []),
      this.#read('applications', () => this.applications.summaryForListing(landlordId, id),
        { pending: 0, accepted: 0, declined: 0, withdrawn: 0, total: 0 }),
    ]);
    return {
      listing,
      enabled: this.enabledFor(landlordId),
      insights: PriceInsights.of({
        listing, summary, agreements, history, applications, demand, today,
      }),
    };
  }

  /**
   * One peer read, with the answer it falls back to when it is not there or it fails.
   *
   * `null` for an unwired dependency is a deployment fact (a service built without a repository), and a
   * throw is a runtime one; both get the same empty shape, because the page has to render either way.
   * The distinction is not lost: it is logged, since a landlord's screen that always says "no offers
   * recorded" because a query broke is an incident, not a measure.
   */
  async #read(name, fn, fallback) {
    try {
      const value = await fn();
      return value === null || value === undefined ? fallback : value;
    } catch (err) {
      // A missing dependency throws here too (`this.demand.forListing` on a null repository), which is
      // the point: an unwired peer and a broken query both end as "this measure has nothing to show",
      // and the log line is what tells the two apart afterwards.
      Logger.warn(`price insights: the ${name} read failed, so the page shows that measure as empty `
        + `(${err && err.message ? err.message : err})`);
      return fallback;
    }
  }
}

module.exports = { PriceInsightService };
