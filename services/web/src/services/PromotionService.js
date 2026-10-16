'use strict';

/**
 * PromotionService — brief §3's discounts, on the seeker's side of the counter, where they are a read.
 *
 * A discount is not web's arithmetic. The window, the landlord's private floor it has to clear and the
 * seven days a struck-through figure must have been the real price are all decided in
 * `services/portal/src/services/PromotionService.js`, and this file's whole job is to ask that service
 * what a seeker may be *shown* and put the answer on the listing model. Web cannot recompute it: the
 * floor is not in web's schema, and a card that guessed at a discount would advertise a rent the
 * negotiation rules refuse.
 *
 * Three rules this holds:
 *
 * - **The rollout is asked before the peer is.** `allowedFor()` reads the same two keys as
 *   `OfferService`, so a page of twenty-four cards whose landlords are outside the build costs one HTTP
 *   call — none — rather than twenty-four questions the portal would answer "no" to.
 * - **A failure costs a discount, not a page.** Every read here is soft: portal down, malformed answer,
 *   unknown listing → `listing.advertised` stays null and the card prints the asking rent it already
 *   had. §9's rule, and the right shape here specifically: an undiscounted price is a true price.
 * - **Nothing is invented from the absence of an answer.** Portal's batch contract is that a listing with
 *   no live window is not in the map, so an absent id means "keep what you have" and is read as exactly
 *   that rather than as a zero or a default.
 *
 * What the seeker page does *not* get is the landlord's reasoning. Portal's `shown()` already keeps the
 * floor-naming sentences home; this service then ignores any extra key it is sent, so a landlord-side
 * string cannot ride into a seeker's HTML by accident.
 *
 * One limitation worth stating rather than discovering: a search sorted or filtered by price runs on
 * `listings.listing.rent_zar`, because the discount lives in another service's table. A unit on a promo
 * therefore sorts, and is counted in a budget band, at its asking rent while the card shows the
 * discounted one. The figure on the card is the one the seeker pays attention to; the ordering is the
 * part that is honest about being approximate.
 */
class PromotionService {
  /** @param {{portal: object, config: object, logger?: object}} deps */
  constructor({ portal, config, logger = null }) {
    this.portal = portal;
    this.config = config;
    this.logger = logger ? logger.child('promotions') : null;
  }

  /**
   * May this unit's discount even be asked about? The same predicate the offer button uses (§10), for the
   * same reason: a landlord outside the build gets neither a bid nor a banner, and a seeker reading
   * "Move-in special" on a unit whose landlord is not in the program would be looking at a price the
   * rest of the platform would refuse to negotiate at.
   */
  allowedFor(listing) {
    return Boolean(listing && !listing.isFixture
      && typeof this.config.hybridPricingFor === 'function'
      && this.config.hybridPricingFor(listing.landlordId));
  }

  /**
   * One listing's advertised price, attached as `listing.advertised` — the detail page, the apply page,
   * and the offer form. Returns the same shape it was given so a controller can await it inline.
   */
  async attachOne(listing) {
    if (!listing || !this.allowedFor(listing)) return listing;
    const answer = await this.#read(() => this.portal.promotion(listing.id), 'single');
    listing.advertised = PromotionService.of(answer);
    return listing;
  }

  /**
   * A page of cards in one call, cheapest first: ask nothing about a landlord outside the build, then ask
   * portal once about the rest. A listing that was not asked about, or that portal did not answer for,
   * keeps `advertised: null` and the asking price its row already carries.
   *
   * @param {object[]} listings Listing models, as every listing page has them after `paginate()`
   * @returns {Promise<object[]>} the same array, for a controller that wants to await it inline
   */
  async attach(listings = []) {
    if (!Array.isArray(listings) || !listings.length) return listings;
    const askable = listings.filter((item) => this.allowedFor(item));
    // The whole page is outside the build, or is fixtures: no call, nothing to answer.
    if (!askable.length) return listings;
    const found = await this.#read(() => this.portal.promotions(askable.map((item) => item.id)), 'batch');
    if (!found) return listings;
    for (const item of askable) {
      item.advertised = PromotionService.of(found.get(String(item.id)) || null);
    }
    return listings;
  }

  /**
   * The figure a seeker is shown for one unit, in the two fields the card and the detail page need.
   *
   * Built from the shape `PortalClient` hands back and nothing else: a live window whose advertised price
   * is missing, zero, or not actually below the asking rent is `null`, because §6 says one price at a
   * time and a "discount" that is not cheaper is a second price.
   *
   * @param {{state, promotion, price, strike}|null} answer
   * @returns {{price:number,off:number,label:string,kind:string,starts_on:string,ends_on:string,
   *            was:number|null}|null}
   */
  static of(answer) {
    if (!answer || String(answer.state) !== 'live') return null;
    const raw = answer.price;
    const price = PromotionService.amount(raw && raw.price);
    if (price === null || price <= 0) return null;
    const window = answer.promotion || {};
    const strike = answer.strike || {};
    // The crossed-out figure is the unit's asking rent, and portal only says `show` when §3's seven days
    // of evidence exist. It is also only worth drawing when it is above the discounted price: a `was`
    // figure that is not more expensive would be two prices on one card.
    const was = strike.show ? PromotionService.amount(strike.was) : null;
    return {
      price,
      // `off` absent is not `off` zero: the model's `promoSaving` falls back to asking minus advertised
      // only when nothing was sent, and a 0 read out of `Number(null)` would silence that arithmetic.
      off: PromotionService.amount(raw.off),
      label: String(window.label || raw.label || '').slice(0, 60),
      kind: String(window.kind || ''),
      starts_on: String(window.starts_on || ''),
      ends_on: String(window.ends_on || ''),
      was: was !== null && was > price ? was : null,
    };
  }

  /** A rand figure or `null` — `Number(null)` is 0, so an optional amount needs this instead. */
  static amount(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * One read, one failure story. `null` on any problem — a throw, a non-2xx that PortalClient already
   * turned into null, a body of the wrong shape — and the page loses the banner it never had.
   *
   * @param {() => Promise<any>} read
   * @param {'single'|'batch'} which
   */
  async #read(read, which) {
    if (!this.portal) return null;
    try {
      const answer = await read();
      if (which === 'batch' && answer && !(answer instanceof Map)) return null;
      return answer === undefined ? null : answer;
    } catch (err) {
      if (this.logger) this.logger.warn('advertised price not read', { which, message: err.message });
      return null;
    }
  }
}

module.exports = PromotionService;
