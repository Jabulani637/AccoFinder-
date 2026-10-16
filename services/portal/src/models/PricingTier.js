'use strict';

/**
 * PricingTier — brief §3's "listing tiers" as a table the code can read.
 *
 * Before this file, `listings.listing.pricing_tier` was a column: the landlord chose a tier on the
 * pricing screen, it was stored, and nothing in the service looked at it again. §3 describes each
 * tier as a set of *default settings* ("firm price, small negotiation window (about 5%) … lower
 * private floor, flexible lease lengths"), so the tier's whole job is to fill in the numbers a
 * landlord has not given an opinion about — and to stop meaning anything the moment they have.
 *
 * Four rules decide how far that goes, and each one is a refusal as much as a behaviour:
 *
 * - **A default only lands on a blank.** `applyDefaults` writes a floor or a cap the landlord left
 *   empty; it never rewrites one they typed. A tier that overwrote a landlord's own number would be
 *   the platform pricing somebody's property behind their back, which §6 forbids in its own words.
 * - **A tier never picks the pricing mode.** "Negotiable by default" describes a *posture*, and the
 *   mode is the one decision on this screen that opens a seeker's offer button. `MODE_HINT` says what
 *   the tier would choose, and the landlord chooses it.
 * - **A tier never touches the lease length.** "Flexible lease lengths" is a landlord's promise about
 *   their own unit; `leaseHint` is what the form prints as a suggestion.
 * - **Premium costs something to claim.** §3 makes it conditional — "needs a verified landlord and
 *   good photos" — so the tier is refused in words when either is missing, rather than granted and
 *   left for a seeker to discover was nothing.
 *
 * The numbers themselves are the brief's where it gives one (5% for Premium/Standard) and a rounded
 * reading of its language where it does not. They are all here, in one table, so changing a tier's
 * posture is one edit and not a hunt through three services.
 */
class PricingTier {
  /** The five values `listings.listing_pricing_tier_check` allows, in §3's order. */
  static TIERS = ['premium', 'standard', 'budget', 'flexible', 'promo'];

  /**
   * `windowPct` — how far below the asking price the seeker's suggested range reaches. It is the
   * shape of the negotiation, not a limit on it: an offer below it is still delivered, and an offer
   * below the floor is still refused by the floor.
   * `floorPct` / `capPct` — the private floor and the advertised ceiling a blank gets, as a share of
   * the asking price. `floorPct` is the number §3 calls "lower private floor".
   * `maxUpliftPct` — §6's "demand uplift allowed up to the cap", as a hard ceiling on what the
   * suggestion tool may propose above the current rent, whatever the demand signal says.
   */
  static SPECS = {
    premium: {
      label: 'Premium', windowPct: 5, floorPct: 95, capPct: 110, maxUpliftPct: 8,
      leaseHint: 12, requiresVerification: true, minPhotos: 4, allowsPromotion: false,
      posture: 'Firm price, a small negotiation window, and demand may lift it inside your cap.',
    },
    standard: {
      label: 'Standard', windowPct: 5, floorPct: 90, capPct: 105, maxUpliftPct: 5,
      leaseHint: 12, requiresVerification: false, minPhotos: 0, allowsPromotion: false,
      posture: 'Firm price with a small negotiation window, like Premium, without its conditions.',
    },
    budget: {
      label: 'Budget', windowPct: 20, floorPct: 75, capPct: 100, maxUpliftPct: 0,
      leaseHint: 6, requiresVerification: false, minPhotos: 0, allowsPromotion: false,
      posture: 'The cheapest base price: a wide window, a low private floor, no demand uplift.',
    },
    flexible: {
      label: 'Flexible', windowPct: 25, floorPct: 70, capPct: 100, maxUpliftPct: 0,
      leaseHint: 3, requiresVerification: false, minPhotos: 0, allowsPromotion: false,
      posture: 'Negotiable and short-lease friendly: the widest window and the lowest floor.',
    },
    promo: {
      label: 'Promotion', windowPct: 15, floorPct: 85, capPct: 105, maxUpliftPct: 3,
      leaseHint: 6, requiresVerification: false, minPhotos: 0, allowsPromotion: true,
      posture: 'Scheduled discounts: move-in specials, long-vacancy discounts, student-season deals.',
    },
  };

  /** §3 puts Premium and Standard in one row, and the negotiation window it describes is theirs. */
  static FALLBACK = 'standard';

  /**
   * What each tier would say about the pricing mode, if the platform were allowed to choose it.
   * Held as words rather than as a write, for the reason in the class docblock.
   */
  static MODE_HINT = {
    premium: 'both', standard: 'fixed', budget: 'negotiable', flexible: 'negotiable', promo: 'both',
  };

  /** The tier of a row, with the schema's own default standing in for a tier nobody set. */
  static of(tier) {
    const key = PricingTier.normalize(tier);
    return { tier: key, ...PricingTier.SPECS[key] };
  }

  static normalize(tier) {
    const key = String(tier || '').trim().toLowerCase();
    return PricingTier.TIERS.includes(key) ? key : PricingTier.FALLBACK;
  }

  static label(tier) {
    return PricingTier.of(tier).label;
  }

  /**
   * The bottom of the seeker's suggested range, in rands: the asking price minus the tier's window.
   *
   * Rounded to `step` because a hint is something a person types. It is deliberately built from the
   * asking price and never from the floor — `NegotiationService`'s point about a floor being a number
   * a seeker would bid against is the reason a tier exists here at all.
   */
  static suggestedLow(asking, tier, { step = 50 } = {}) {
    const n = Number(asking);
    if (!Number.isFinite(n) || n <= 0) return 0;
    const raw = n * (100 - PricingTier.of(tier).windowPct) / 100;
    return Math.max(step, Math.round(raw / step) * step);
  }

  /**
   * The numbers a blank gets, and nothing else.
   *
   * A floor is rounded **down** to the step and a cap **up**: a floor that rounds up could sit above
   * the asking price at a low rent and trip §2's own validator, and a cap that rounds down would be
   * a ceiling below the price the unit is already advertised at. Both are then re-checked against the
   * asking price, because a default that broke a rule is worse than no default.
   *
   * @param {{asking: number, floor?: number|null, cap?: number|null, tier: string}} input
   * @returns {{price_floor_zar: number|null, price_cap_zar: number|null, applied: string[]}}
   *   `applied` names only what this call actually filled, in the words the page prints.
   */
  static applyDefaults({ asking, floor = null, cap = null, tier } = {}) {
    const spec = PricingTier.of(tier);
    const rent = Number(asking);
    const out = { price_floor_zar: floor === undefined ? null : floor, price_cap_zar: cap === undefined ? null : cap, applied: [] };
    if (!Number.isFinite(rent) || rent <= 0) return out;

    if (out.price_floor_zar === null || out.price_floor_zar === undefined || out.price_floor_zar === '') {
      const want = Math.floor(rent * spec.floorPct / 100 / 50) * 50;
      // A 100%-of-asking floor is not a floor, it is a fixed price wearing the name: it would make
      // every offer an auto-rejection. Leave it blank and let the absence mean "no private limit".
      if (want > 0 && want < rent) {
        out.price_floor_zar = want;
        out.applied.push(`your ${spec.label} tier's default floor (R${want.toLocaleString('en-ZA')}, ${spec.floorPct}% of the asking price)`);
      }
    }
    if (out.price_cap_zar === null || out.price_cap_zar === undefined || out.price_cap_zar === '') {
      const want = Math.ceil(rent * spec.capPct / 100 / 50) * 50;
      if (want >= rent) {
        out.price_cap_zar = want;
        out.applied.push(`its default cap (R${want.toLocaleString('en-ZA')})`);
      }
    }
    // A default that contradicts the landlord's own other number is not a default, it is a bug: the
    // floor they typed must not end up above the cap we just filled in, and the schema's band check
    // would refuse the save with a sentence about columns they never mentioned.
    if (out.price_floor_zar !== null && out.price_cap_zar !== null
      && Number(out.price_floor_zar) > Number(out.price_cap_zar)) {
      out.price_cap_zar = Math.ceil(Number(out.price_floor_zar) / 50) * 50;
      out.applied.push(`a cap raised to meet your floor (R${out.price_cap_zar.toLocaleString('en-ZA')})`);
    }
    return out;
  }

  /**
   * §3's condition on the top tier, said as the two questions that actually have answers in this
   * database: is this landlord verified, and has this unit got photographs.
   *
   * `photos` is a count, because portal holds the gallery and the pricing screen is reached from a
   * listing it owns. An unverified landlord is not being punished — they are being told which tier
   * says the same thing about their unit without the claim.
   *
   * @returns {{ok: boolean, message: string}}
   */
  static eligibility(tier, { verified = false, photos = 0 } = {}) {
    const spec = PricingTier.of(tier);
    if (!spec.requiresVerification) return { ok: true, message: '' };
    const missing = [];
    if (!verified) missing.push('a verified landlord account');
    if (Number(photos) < spec.minPhotos) {
      missing.push(`at least ${spec.minPhotos} photographs (this listing has ${Number(photos) || 0})`);
    }
    if (!missing.length) return { ok: true, message: '' };
    return {
      ok: false,
      message: `The ${spec.label} tier needs ${missing.join(' and ')}. `
        + 'Choose Standard for the same small negotiation window without the claim, or finish the '
        + 'missing item and save again.',
    };
  }

  /** §3 gives scheduled discounts to the Promotion tier, so only it may hold a promotion row. */
  static allowsPromotion(tier) {
    return PricingTier.of(tier).allowsPromotion === true;
  }

  /** §6's ceiling on a suggestion above the current rent, in percent. Zero means "no uplift ever". */
  static maxUpliftPct(tier) {
    return Number(PricingTier.of(tier).maxUpliftPct) || 0;
  }

  /** The line the pricing screen prints under the tier choice. */
  static hint(tier) {
    const spec = PricingTier.of(tier);
    const mode = PricingTier.MODE_HINT[spec.tier];
    return `${spec.posture} Suggested ${spec.leaseHint}-month lease, and this tier's range reaches `
      + `${spec.windowPct}% below the asking price. Mode "${mode}" is what a ${spec.label} unit usually `
      + 'means — it stays your choice.';
  }
}

module.exports = { PricingTier };
