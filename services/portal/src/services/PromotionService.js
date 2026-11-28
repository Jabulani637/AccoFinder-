'use strict';
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');
const { Logger } = require('../core/Logger');
const { Promotion } = require('../models/Promotion');
const { PricingTier } = require('../models/PricingTier');

/**
 * PromotionService — brief §3's scheduled discounts, and the rule that keeps one of them honest.
 *
 * A promotion is a **window over the asking price**: `listings.listing.rent_zar` never moves because a
 * discount was scheduled, and the row here says "for these dates, R X less". That is what makes §3's
 * other sentence — "a struck-through price is only shown if it was genuinely charged before" — a check
 * rather than a promise, because the crossed-out figure can only ever be the unit's own rent, and
 * `listings.listing_price_history` says how long that rent has stood.
 *
 * What this service owns:
 *
 * - **The five rules a save has to pass** (§3, in the order a landlord meets them): the unit is yours;
 *   its tier is the one that allows discounts; the window is a real window; the reason is true of the
 *   unit; and the discounted figure never falls under the landlord's own private floor.
 * - **One window at a time per unit**, refused before the write by reading the unit's other rows inside
 *   the same transaction. Two live windows would mean a card showing whichever price the sort order
 *   happened to like.
 * - **The read side for every surface that shows a price** — `advertisedFor(listing)` is one answer
 *   (the figure, the label, and whether the struck price may be drawn), and `advertisedOfListing(id)` and
 *   `advertisedBatch(ids)` reach that same `decorate()`/`shown()` fold from an id or a page of them, so
 *   `services/web` and this service's own pages cannot drift into two answers about one listing.
 *
 * What it does not own: the rent. `ListingService.save` is the only writer of `rent_zar`, and the price
 * history row that every `strike` here is measured against comes out of that one door. It also does not
 * notify: there is no promotion notice kind in the catalogue, and a landlord's own page is where they
 * find out their window went live.
 */
class PromotionService {
  /** §3 gives scheduled discounts to one tier, so the gate is the tier and not a new flag. */
  static TIER_REQUIRED = 'promo';

  constructor({ db, listings, promotions, events, config }) {
    this.db = db;
    this.listings = listings;
    this.promotions = promotions;
    this.events = events;
    this.config = config;
  }

  /** The same two keys §9's rollout uses, read the same way: a promotion is part of the build. */
  enabledFor(landlordId) {
    return typeof this.config.hybridPricingFor === 'function'
      ? this.config.hybridPricingFor(landlordId)
      : true;
  }

  // ============================================================ reads

  /**
   * A landlord's windows, each with the answers their page needs: is it running, what does it do to the
   * price, and may the old price be crossed out.
   *
   * @param {number|string} landlordId
   * @param {{listingId?: number|string, state?: string}} filter `state` is one of `Promotion.state`'s
   *   four answers; filtering on it happens after the read because it is a date, not a column.
   */
  async listFor(landlordId, { listingId = null, state = null } = {}) {
    const rows = await this.promotions.list(landlordId, { listingId });
    const today = Promotion.today();
    const sinceOf = await this.#sincedBy(rows);
    const out = rows.map((row) => this.decorate(row, { since: sinceOf.get(String(row.listing_id)) || null, today }));
    return state ? out.filter((row) => row.state === state) : out;
  }

  async get(landlordId, id) {
    const row = await this.promotions.find(landlordId, id);
    if (!row) throw HttpError.notFound('You have no promotion with that id');
    const open = await this.listings.openRent(row.listing_id);
    return this.decorate(row, { since: open && open.valid_from });
  }

  /**
   * One row, said completely. Adds `state`, `advertised` (the price a seeker may be shown, or `null`
   * with the reason it is not), `strike` and any warning the kind carries.
   *
   * `advertised.price === null` is not an error and not a hidden discount: it is the landlord's own
   * floor winning, and the reason is the sentence their page shows so they can fix the discount rather
   * than wonder why a seeker saw no change.
   */
  decorate(row, { since = null, today = Promotion.today() } = {}) {
    if (!row) return null;
    const asking = Number(row.listing_rent_zar ?? row.rent_zar);
    const floor = PromotionService.money(row.listing_floor_zar ?? row.price_floor_zar);
    const state = Promotion.state(row, { today });
    const price = Promotion.price(row, { asking, floor, today });
    const out = {
      ...row,
      state,
      label_shown: Promotion.labelOf(row),
      advertised: price,
      advertised_off: price ? price.off : (Promotion.isLive(row, { today }) ? Promotion.off(row, asking) : null),
    };
    if (!price && state === 'live' && floor !== null) {
      const raw = Promotion.off(row, asking);
      out.advertised_reason = raw === null
        ? 'This window has no figure in it, so the asking price stands.'
        : `R${Math.round((asking - raw) * 100) / 100} is below the R${floor} minimum you set, so this unit is shown at its asking price while the window runs. Make the discount smaller or move your minimum.`;
    }

    // **What the window shows**, whether it is running today or opens next month. A scheduled row is
    // measured on its own start day — the same `Promotion.price()` asked about the day it will be — so
    // the landlord sees the figure they are committing to before it starts rather than discovering it
    // on the morning it does. `advertised` above stays the live-only answer, because that is the one
    // `services/web` draws a card from.
    const opens = state === 'scheduled' ? Promotion.day(row.starts_on) : null;
    const when = opens || today;
    out.shows = state === 'ended' || state === 'cancelled' ? null : Promotion.price(row, { asking, floor, today: when });
    if (!out.shows && (state === 'scheduled' || state === 'live')) {
      // `Promotion.price()` answers with null and no explanation, so the sentence is worked out from the
      // same three facts it looked at: is there a figure, is it above zero, and does the floor allow it.
      const raw = Promotion.off(row, asking);
      const figure = raw === null ? null : Math.round((asking - raw) * 100) / 100;
      const prefix = state === 'live' ? 'this unit is shown at its asking price while the window runs'
        : 'when this opens the seeker page keeps your asking price instead';
      out.shows_reason = raw === null
        ? 'This window has no figure in it, so the asking price stands.'
        : !(figure > 0)
          ? `R${raw} off a rent of R${asking} leaves no price to advertise, so ${prefix}.`
          : floor !== null && figure < floor
            ? `R${figure} is below the R${floor} minimum you set, so ${prefix}. `
              + 'Make the discount smaller or move your minimum.'
            : `${prefix}, because the window is not running on the day being asked about.`;
    }
    out.strike = out.shows
      ? Promotion.strike(row, { asking, price: out.shows.price, since })
      : { show: false, was: null, reason: '' };
    const note = Promotion.seasonNote(row, { today });
    if (note) out.warning = note;
    return out;
  }

  /**
   * What a seeker is allowed to be shown for one listing: the live window's figure, or nothing.
   *
   * This is the single answer behind `/internal/…`, so a search card and the detail page it links to
   * cannot disagree about a price — they ask the same method on the same day. `rows` may come pre-read
   * (a batch) or be fetched here; `since` is the open price-history row's `valid_from`, which is the only
   * evidence §3 accepts for a struck-through figure. The landlord's own screen goes through
   * `listFor()`/`decorate()` instead, because it is allowed to read the sentences `shown()` keeps home.
   *
   * @returns {Promise<{state: string, promotion: object|null, price: object|null, strike: object}>}
   */
  async advertisedFor(listing, { rows = null, since = undefined, today = Promotion.today() } = {}) {
    const list = rows || await this.promotions.forListing(listing.id);
    const open = since === undefined
      ? await this.listings.openRent(listing.id)
      : null;
    const from = since !== undefined ? since : (open && open.valid_from) || null;
    const active = Promotion.activeOf(list || [], { today });
    if (!active) return { state: 'none', promotion: null, price: null, strike: { show: false, was: null, reason: '' } };
    const decorated = this.decorate({
      ...active,
      listing_rent_zar: listing.rent_zar,
      listing_floor_zar: listing.price_floor_zar,
    }, { since: from, today });
    return PromotionService.shown(decorated);
  }

  /**
   * The answer `services/web` draws a card from: the window, its figure, and whether the old price may
   * be crossed out. Built in one place because the single-listing read and the page-sized batch are one
   * promise, and two spellings of it is two prices on two surfaces.
   *
   * Two things a landlord's own page prints are deliberately **not** here. `advertised_reason` and the
   * season `warning` name the unit's private floor in words — "R5 900 is below the R6 000 minimum you
   * set" — and §2's rule is that the floor never leaves this service, not even over the internal token.
   * A seeker's card does not need the sentence, and a page that has it in its payload is a page that can
   * accidentally print it.
   *
   * The dates leave as `YYYY-MM-DD` rather than as `Date` objects, because this crosses the wire as JSON
   * and a pg DATE stringifies in UTC — two hours behind this market, so a window that opens today would
   * reach a card labelled yesterday. `dayText()` is the same formatter the landlord's page already uses.
   */
  static shown(decorated) {
    return {
      state: decorated.state,
      promotion: {
        id: decorated.id, kind: decorated.kind, label: decorated.label_shown,
        starts_on: PromotionService.dayText(decorated.starts_on),
        ends_on: PromotionService.dayText(decorated.ends_on),
      },
      price: decorated.advertised,
      strike: decorated.strike,
    };
  }

  /**
   * One listing's advertised price, read by id and not by landlord — the shape `/internal/…` answers
   * with, because `services/web` has a listing id and no business being told whose listing it is.
   *
   * A unit outside the hybrid build gets `state: 'none'` rather than an error: web's card then draws the
   * asking price it already had, and a rollout switch stays a switch instead of becoming a broken page.
   *
   * @returns {Promise<{listing_id: string, landlord_id: string, hybrid_enabled: boolean, state: string,
   *                    promotion: object|null, price: object|null, strike: object}>}
   */
  async advertisedOfListing(listingId) {
    const listing = await this.listings.platformDetail(listingId);
    if (!listing) throw HttpError.notFound('No listing with that id');
    const base = {
      listing_id: String(listing.id),
      landlord_id: String(listing.landlord_id),
      hybrid_enabled: this.enabledFor(listing.landlord_id),
    };
    if (!base.hybrid_enabled) {
      return { ...base, state: 'none', promotion: null, price: null, strike: { show: false, was: null, reason: '' } };
    }
    const answer = await this.advertisedFor(listing);
    return Object.assign(base, answer);
  }

  /** The open price-history row per listing, in one read, for a page that shows many windows. */
  async #sincedBy(rows) {
    const ids = Array.from(new Set(rows.map((row) => String(row.listing_id))));
    const found = await this.listings.openRents(ids);
    const out = new Map();
    // `openRents` answers newest-first and the partial unique index means one open row per listing;
    // keeping the first is the belt-and-braces version of that, for a row somebody edited by hand.
    for (const row of found || []) {
      const key = String(row.listing_id);
      if (!out.has(key)) out.set(key, row.valid_from);
    }
    return out;
  }

  /**
   * The price a seeker may be shown on each of a set of listings, in one read.
   *
   * This is the search-page shape: thirty cards, three queries (windows, open prices, and nothing else —
   * `PromotionRepository.SELECT` carries the listing's rent and floor on every row precisely so a batch
   * does not have to read the listing table again). A listing with no live window is simply absent, and
   * the card keeps the asking price it already has.
   *
   * @param {Array<number|string>} listingIds
   * @returns {Promise<Map<string, {state: string, promotion: object|null, price: object|null, strike: object}>>}
   */
  async advertisedBatch(listingIds = []) {
    const ids = listingIds.map((v) => PromotionService.id(v)).filter((v) => v !== null);
    if (!ids.length) return new Map();
    const rows = await this.promotions.platformForListings(ids);
    const today = Promotion.today();
    const sinceOf = await this.#sincedBy(rows);
    const byListing = new Map();
    for (const row of rows) {
      const key = String(row.listing_id);
      if (!byListing.has(key)) byListing.set(key, []);
      byListing.get(key).push(row);
    }
    const out = new Map();
    for (const [key, list] of byListing) {
      const active = Promotion.activeOf(list, { today });
      // A landlord outside the hybrid build reads no discount, so a card cannot show a price the rest
      // of the platform would refuse to negotiate at.
      if (!active || !this.enabledFor(active.landlord_id)) continue;
      const decorated = this.decorate(active, { since: sinceOf.get(key) || null, today });
      out.set(key, PromotionService.shown(decorated));
    }
    return out;
  }

  static money(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * An id from a form field or a route param, as a positive integer, or `null`.
   *
   * `controllers/Controller.id` has the same rule, but a service reaching into the controller layer
   * would invert the dependency; the two shapes agree, so a id a route accepts is an id this accepts.
   */
  static id(value) {
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  // ============================================================ writes

  /**
   * Create or update a window.
   *
   * @param {number|string} landlordId
   * @param {object} payload `listing_id` (always), the amount, the dates, the kind, an optional label,
   *   and `promotion_id` or an `id` argument when this is an edit.
   * @returns {Promise<{promotion: object, errors: object, warnings: object}>}
   */
  async save(landlordId, payload = {}, { id = null, actor = null } = {}) {
    // An edit arrives with an id and cannot change the listing it sits on (`PromotionRepository.update`
    // does not write `listing_id`), so the stored row's unit wins over whatever the form sent. A create
    // has only the form to go on. Either way the unit is resolved before a single rule is checked,
    // because four of the five rules are questions about that unit rather than about the payload.
    const promoId = PromotionService.id(id);
    const existing = promoId === null ? null : await this.promotions.find(landlordId, promoId);
    const target = promoId === null
      ? PromotionService.id(payload.listing_id)
      : PromotionService.id(existing && existing.listing_id);
    if (target === null) {
      throw HttpError.validation({ listing_id: 'Choose which listing this discount runs on' }, 'The promotion could not be saved');
    }

    const listing = await this.listings.find(landlordId, target);
    if (!listing) throw HttpError.notFound('You have no listing with that id');
    if (!this.enabledFor(landlordId)) {
      throw HttpError.forbidden('Scheduled discounts are not switched on for your account yet');
    }

    const { values, errors } = Validators.promotion(payload);
    if (Object.keys(errors).length) return { promotion: null, errors, warnings: {} };

    // §3 hands scheduled discounts to the Promotion tier, and only to it. Said as the way to get
    // there rather than as a locked door, because a landlord who wants a move-in special is telling us
    // something about how they want to price, and the tier is the honest place to switch that on.
    if (!PricingTier.allowsPromotion(listing.pricing_tier)) {
      return {
        promotion: null,
        errors: { listing_id: `Scheduled discounts belong to the Promotion tier. Open this listing's `
          + 'pricing page, choose Promotion, and save it — then schedule the window here.' },
        warnings: {},
      };
    }

    const asking = Number(listing.rent_zar);
    const floor = PromotionService.money(listing.price_floor_zar);
    const today = Promotion.today();
    const window = Promotion.checkWindow({ startsOn: values.starts_on, endsOn: values.ends_on });
    if (!window.ok) {
      errors.ends_on = window.message;
    } else if (!existing && Promotion.day(values.ends_on) < today) {
      errors.ends_on = 'That window is already over. A discount nobody was ever offered is not a promotion.';
    }

    // The figure, measured against the rent and against the landlord's own minimum. `Promotion.price()`
    // refuses to advertise below the floor; refusing the save here instead means the landlord hears
    // about it now rather than watching a card show no change on the day their special starts.
    const draft = { ...values, id: promoId, cancelled_at: null };
    const off = Promotion.off(draft, asking);
    if (off === null) errors.off_zar = 'Say how much, in rand or as a percentage';
    else {
      const figure = Math.round((asking - off) * 100) / 100;
      const field = values.off_zar !== null && values.off_zar !== undefined ? 'off_zar' : 'off_pct';
      if (figure <= 0) {
        errors[field] = `That is more than the R${asking} you ask for, so there is no price left to advertise`;
      } else if (floor !== null && figure < floor) {
        errors[field] = `This window would advertise R${figure}, below the R${floor} minimum you set `
          + 'on the pricing page. A discount the platform would refuse to accept is not a promotion.';
      }
    }

    // A kind that makes a claim about the unit is checked against the unit.
    const vacancy = Promotion.vacancy(draft, { availableFrom: listing.available_from, today });
    if (!vacancy.ok) errors.kind = vacancy.message;
    const warnings = {};
    const season = Promotion.seasonNote(draft, { today });
    if (season) warnings.kind = season;

    if (Object.keys(errors).length) return { promotion: null, errors, warnings };

    const saved = await this.db.tx(async (client) => {
      // The guard reads the unit's other windows *inside* the transaction, and the unit's row is
      // locked first: without the lock both saves read the same snapshot and both pass a check the
      // other was about to fail, which is how one listing ended up with two overlapping windows.
      await this.promotions.lockListing(target, client);
      const rows = await this.promotions.forListing(target, client);
      const clash = PromotionService.overlaps(rows, { startsOn: values.starts_on, endsOn: values.ends_on, exceptId: promoId, today });
      if (clash) {
        throw HttpError.validation({
          starts_on: `This window overlaps ${Promotion.labelOf(clash)} `
            + `(${PromotionService.dayText(clash.starts_on)} to ${PromotionService.dayText(clash.ends_on)}), `
            + 'which is already scheduled on this listing. One discount at a time, so a seeker reads one price.',
        }, 'The promotion could not be saved');
      }
      const row = existing
        ? await this.promotions.update(landlordId, id, values, client)
        : await this.promotions.insert(target, values, actor && actor.id ? Number(actor.id) : null, client);
      if (!row) throw HttpError.notFound('You have no promotion with that id');
      await this.events.record('listing.promotion.changed', String(actor && actor.id ? actor.id : 'portal'), {
        landlord_id: Number(landlordId), listing_id: Number(target), promotion_id: Number(row.id),
        action: existing ? 'updated' : 'created', kind: row.kind, label: Promotion.labelOf(row),
        starts_on: PromotionService.dayText(row.starts_on), ends_on: PromotionService.dayText(row.ends_on),
        off_zar: PromotionService.money(row.off_zar), off_pct: PromotionService.money(row.off_pct),
        rent_zar: asking,
      }, client);
      return row;
    });

    Logger.info(`promotion ${existing ? 'updated' : 'created'} id=${saved.id} listing=${target}`);
    return { promotion: saved, errors: {}, warnings };
  }

  /**
   * Take a window back. Cancelling is the only state a promotion stores, and only because a person did
   * it: the row keeps its dates and gains `cancelled_at`, so the history of what was offered stays.
   */
  async cancel(landlordId, id, actor = null) {
    const existing = await this.promotions.find(landlordId, id);
    if (!existing) throw HttpError.notFound('You have no promotion with that id');
    if (existing.cancelled_at) return { promotion: existing, already: true };

    const row = await this.db.tx(async (client) => {
      const done = await this.promotions.cancel(landlordId, id, client);
      if (!done) throw HttpError.conflict('That promotion is already cancelled');
      await this.events.record('listing.promotion.changed', String(actor && actor.id ? actor.id : 'portal'), {
        landlord_id: Number(landlordId), listing_id: Number(done.listing_id), promotion_id: Number(done.id),
        action: 'cancelled', kind: done.kind, label: Promotion.labelOf(done),
        starts_on: PromotionService.dayText(done.starts_on), ends_on: PromotionService.dayText(done.ends_on),
      }, client);
      return done;
    });
    Logger.info(`promotion cancelled id=${row.id} landlord=${landlordId}`);
    return { promotion: row, already: false };
  }

  /**
   * The first non-cancelled, not-yet-ended window whose days touch the proposed ones.
   *
   * Days are inclusive on both ends — a window that ends on the 30th and one that starts on the 30th
   * both claim the 30th — and a window that has already ended is not in the way: it is history, and
   * refusing a new special because an old one ran in July would mean a unit could never be discounted
   * twice.
   */
  static overlaps(rows = [], { startsOn, endsOn, exceptId = null, today = Promotion.today() } = {}) {
    const start = Promotion.day(startsOn);
    const end = Promotion.day(endsOn);
    if (!start || !end) return null;
    return rows.find((row) => {
      if (row.cancelled_at) return false;
      if (exceptId && String(row.id) === String(exceptId)) return false;
      const from = Promotion.day(row.starts_on);
      const to = Promotion.day(row.ends_on);
      if (!from || !to) return false;
      if (to < today) return false;
      return start <= to && end >= from;
    }) || null;
  }

  /** A DATE column or a bound string, as the day a landlord reads. */
  static dayText(value) {
    const day = Promotion.day(value);
    if (!day) return String(value ?? '');
    const two = (n) => String(n).padStart(2, '0');
    return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
  }

  /** The row a listing's page reads: its windows, and what is running today. */
  async forListingPage(landlordId, listingId) {
    const rows = await this.listFor(landlordId, { listingId });
    return {
      promotions: rows,
      live: rows.filter((row) => row.state === 'live'),
      upcoming: rows.filter((row) => row.state === 'scheduled'),
    };
  }
}

module.exports = { PromotionService };
