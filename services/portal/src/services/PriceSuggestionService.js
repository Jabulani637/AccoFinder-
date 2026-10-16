'use strict';
const { HttpError } = require('../core/HttpError');
const { PriceSuggestion } = require('../models/PriceSuggestion');

/**
 * PriceSuggestionService — brief §6's landlord-side suggestion tool, with the reads its arithmetic
 * needs and the one door its answer can go through.
 *
 * `models/PriceSuggestion` is pure: it takes numbers and returns a number plus the sentences that
 * justify it. This file is the half that knows where those numbers come from, and it holds to three
 * rules:
 *
 * - **It never writes on its own.** There is no scheduler, no job, no read path that lands a figure in
 *   `listings.listing.rent_zar`. `forListing()` is what the pricing screen prints, and `apply()` is
 *   what one button does when a landlord presses it. §6's "not a surge a seeker watches happen" is
 *   enforced here by there being no other way in.
 * - **The write goes out through the pricing screen's own door.** `apply()` calls
 *   `NegotiationService.savePricing()`, so a suggested rent passes the same validator, the same tier
 *   rules and the same "a live unit's rent rise goes back for staff review" transition as a rent the
 *   landlord typed by hand. A second writer would be a second set of rules, and §7's price trail would
 *   stop being one story.
 * - **The history row says what the tool actually did.** The reason is `suggestion` and the note is the
 *   working — the factors, the figure, and which clamp set the limit — because §7 asks for the
 *   arithmetic to be shown, and a landlord who applied a suggestion in March and wants to know why in
 *   October should not have to reconstruct it from a chat log.
 *
 * What it cannot see, and says so rather than guessing: whether a unit is *actually* let. Portal has no
 * occupancy read, so §6's "vacancy time" is measured from the unit's own advertised move-in date —
 * which is the date the landlord controls and the one a seeker is shown.
 */
class PriceSuggestionService {
  constructor({ config, demand, listings, listingService, negotiationService }) {
    this.config = config;
    this.demand = demand;
    this.listings = listings;
    this.listingService = listingService;
    this.negotiationService = negotiationService;
  }

  /** §10's rollout: the same two keys as the offer rail, so a landlord cannot get a tool they cannot use. */
  enabledFor(landlordId) {
    return typeof this.config.hybridPricingFor === 'function'
      ? this.config.hybridPricingFor(landlordId)
      : false;
  }

  /**
   * The suggestion for one of this landlord's units, and every number it was worked out from.
   *
   * Reads through `ListingService.get()` rather than the repository: the ownership check that answers
   * "not your listing" with a 404 is already there, and a suggestion tool that scoped by id alone would
   * be the one path in this service that reads another landlord's floor.
   *
   * @param {number|string} landlordId
   * @param {number|string} listingId
   * @param {{today?: Date}} [clock] the day the window and the vacancy are measured against
   * @returns {Promise<{listing: object, suggestion: object, inputs: object, enabled: boolean}>}
   */
  async forListing(landlordId, listingId, { today = PriceSuggestion.today() } = {}) {
    if (!this.listingService) throw HttpError.conflict('Suggestions are not wired on this service');
    const listing = await this.listingService.get(landlordId, listingId);
    const [attention, weekAgo] = await Promise.all([
      this.#demand(listing.id),
      this.#weekAgoRent(listing.id),
    ]);
    const suggestion = PriceSuggestion.of({
      rent: Number(listing.rent_zar) || 0,
      views: attention.views,
      saves: attention.saves,
      applications: attention.applications,
      availableFrom: listing.available_from || null,
      today,
      floor: listing.price_floor_zar === null || listing.price_floor_zar === undefined
        ? null : Number(listing.price_floor_zar),
      cap: listing.price_cap_zar === null || listing.price_cap_zar === undefined
        ? null : Number(listing.price_cap_zar),
      tier: listing.pricing_tier,
      weekAgoRent: weekAgo === null ? null : Number(weekAgo.rent_zar),
    });
    return {
      listing,
      suggestion,
      enabled: this.enabledFor(landlordId),
      inputs: { ...suggestion.inputs, week_ago_reason: weekAgo ? 'history' : 'no rent stood here a week ago' },
    };
  }

  /**
   * The landlord pressed "apply". One write, through the pricing screen's own save, with the reason and
   * the working recorded beside it.
   *
   * The figure is **recomputed here rather than taken from the form**, which is the whole design:
   * a hand-edited `rent_zar` on this route is not the suggestion, and this method refuses to be a second
   * way to set a price. What arrives is the number the same three reads produce now, so a landlord who
   * left the page open over a weekend applies what the tool says today, or is told it has moved.
   *
   * @returns {Promise<{listing: object, suggestion: object, requeued: object|null, errors: object}>}
   */
  async apply(landlordId, listingId, { actor = null } = {}) {
    if (!this.negotiationService) {
      throw HttpError.conflict('A suggestion cannot be applied here: the pricing screen is not wired');
    }
    const { suggestion } = await this.forListing(landlordId, listingId);
    if (suggestion.current === 0) {
      throw HttpError.badRequest('This unit has no asking price yet, so there is nothing to apply.');
    }
    if (!suggestion.changed) {
      throw HttpError.badRequest(
        'The suggestion tool has nothing to change on this unit right now — it works out to the price '
        + 'you are already asking.',
      );
    }
    const saved = await this.negotiationService.savePricing(landlordId, listingId,
      { rent_zar: suggestion.suggested },
      {
        actor,
        price: { reason: 'suggestion', note: PriceSuggestionService.noteOf(suggestion) },
      });
    if (!saved.listing) {
      return { listing: null, errors: saved.errors || {}, suggestion, requeued: null };
    }
    return { listing: saved.listing, errors: {}, suggestion, requeued: saved.requeued || null };
  }

  /**
   * §6's demand window, read from the table the seeker's own service writes.
   *
   * A missing repository answers zero rather than throwing: a pricing screen that cannot count views
   * should still show the landlord their rent, their floor and a suggestion built on vacancy and season
   * alone — and `PriceSuggestion` treats a score of zero as "not enough recorded interest", which is the
   * honest sentence, not an error.
   */
  async #demand(listingId) {
    if (!this.demand || typeof this.demand.forListing !== 'function') {
      return { views: 0, saves: 0, applications: 0 };
    }
    try {
      return await this.demand.forListing(listingId, { days: PriceSuggestion.WINDOW_DAYS });
    } catch {
      return { views: 0, saves: 0, applications: 0 };
    }
  }

  /** The rent that stood seven days ago, or null when the unit's price is newer than the rule's window. */
  async #weekAgoRent(listingId) {
    if (!this.listings || typeof this.listings.rentOn !== 'function') return null;
    try {
      return await this.listings.rentOn(listingId, { daysAgo: 7 });
    } catch {
      return null;
    }
  }

  /**
   * The line `listing_price_history.note` carries, and the line the price trail prints.
   *
   * Built from the result rather than passed in from the page, because the page is a browser and a
   * browser can say anything about why a price moved. This says what the arithmetic did, in the order it
   * did it, names the clamp that set the figure when one did, and repeats the counts the score was made
   * from — so the trail answers §7 without anybody having to keep an old screenshot of a page.
   */
  static noteOf(suggestion) {
    const percent = suggestion.percent;
    const factors = (suggestion.factors || [])
      .map((f) => `${f.pct > 0 ? '+' : ''}${f.pct}% ${f.kind}`)
      .join(', ');
    const clamp = (suggestion.clamps || []).length
      ? `, held by ${(suggestion.clamps || []).map((c) => c.kind).join(' + ')}`
      : '';
    const seen = suggestion.inputs
      ? ` ${suggestion.inputs.window_days}-day demand: ${suggestion.inputs.views} view-day(s), `
        + `${suggestion.inputs.saves} save(s), ${suggestion.inputs.applications} application(s)`
      : '';
    return `Suggestion applied: ${PriceSuggestion.money(suggestion.current)} `
      + `→ ${PriceSuggestion.money(suggestion.suggested)} `
      + `(${percent > 0 ? '+' : ''}${percent}% from ${factors || 'no factors'})${clamp}.` + seen;
  }
}

module.exports = { PriceSuggestionService };
