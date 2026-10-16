'use strict';
const { Controller } = require('./Controller');
const { Http } = require('../core/Http');
const { HttpError } = require('../core/HttpError');
const { PromotionService } = require('../services/PromotionService');
const { Promotion } = require('../models/Promotion');
const { PricingTier } = require('../models/PricingTier');

/**
 * PromotionController — brief §3's scheduled discounts, on the landlord's side and the seeker's.
 *
 * Three faces, one set of rules. The landlord's page (`/listings/:id/promotions`) and its JSON mirror
 * (`/api/listings/:id/promotions`) both call `PromotionService.save`, so a discount scheduled from a
 * phone is measured against the same floor, the same window and the same overlap as one scheduled from
 * a browser. `services/web` never gets a write: it asks `/internal/listings/:id/promotions` — or the
 * batch form, one request for a page of cards — what a seeker is allowed to be *shown*, and the answer
 * already carries whether the old price may be crossed out.
 *
 * The page deliberately prints the honesty rule next to the form rather than only after a refusal. A
 * landlord who schedules R800 off a rent that became the price last Tuesday is about to be told no, and
 * the reason ("it needs seven days of being the real price first") is the part that changes how they
 * price next time.
 */
class PromotionController extends Controller {
  /** §3's four reasons, in the order a landlord reads them on a form. */
  static KIND_ORDER = ['move_in', 'vacancy', 'student_season', 'custom'];

  // ============================================================ landlord pages

  /**
   * GET /listings/:id/promotions — this unit's windows, what each one does to the price, and the form
   * that schedules the next one.
   */
  async index(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const listing = await this.listingService.get(me.id, listingId);
    const rows = await this.promotionService.listFor(me.id, { listingId });
    // `?edit=` is a link and not a second screen: a window is usually corrected because today's answer
    // surprised the landlord, and the row they are looking at is the row they mean.
    const editId = Controller.id(req.query.edit);
    const editing = editId ? await this.promotionService.get(me.id, editId) : null;
    return this.#render(req, res, {
      listing,
      rows,
      values: editing ? PromotionController.ofRow(editing) : PromotionController.values(listing),
      errors: {},
      warnings: {},
      editing,
    });
  }

  /**
   * POST /listings/:id/promotions + POST /api/listings/:id/promotions — schedule a window.
   *
   * A refused save re-renders the page with the landlord's own dates and figure back in the boxes, the
   * same way the pricing screen does: the fields that failed are the fields that need looking at, and a
   * redirect would drop both.
   */
  async create(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const back = `/listings/${listingId}/promotions`;
    try {
      const listing = await this.listingService.get(me.id, listingId);
      const result = await this.promotionService.save(me.id, { ...req.body, listing_id: listingId }, { actor: me });
      if (!result.promotion) {
        const errors = result.errors || {};
        if (this.wantsJson(req)) throw HttpError.validation(errors, 'The discount could not be scheduled');
        return this.#render(req, res, {
          listing,
          rows: await this.promotionService.listFor(me.id, { listingId }),
          values: { ...PromotionController.values(listing), ...PromotionController.posted(req.body) },
          errors,
          warnings: result.warnings || {},
          flashError: Object.keys(errors).length
            ? 'Check the highlighted fields — nothing was scheduled.'
            : 'The discount could not be scheduled.',
        });
      }
      const said = PromotionController.said(result.promotion);
      return this.done(req, res, {
        message: said,
        redirect: `${back}?saved=1`,
        json: {
          promotion: result.promotion,
          warnings: result.warnings || {},
          message: said,
        },
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: back });
    }
  }

  /** POST /promotions/:id/save — change a window that has not been cancelled yet. */
  async update(req, res) {
    const me = this.user(req);
    const promotionId = Controller.requireId(req.params.id);
    let listingId = Controller.id(req.body.listing_id);
    let listing = null;
    try {
      const current = await this.promotionService.get(me.id, promotionId);
      listingId = listingId || Number(current.listing_id);
      listing = await this.listingService.get(me.id, listingId);
      const result = await this.promotionService.save(me.id, req.body, { id: promotionId, actor: me });
      if (!result.promotion) {
        const errors = result.errors || {};
        if (this.wantsJson(req)) throw HttpError.validation(errors, 'The discount could not be saved');
        return this.#render(req, res, {
          listing,
          rows: await this.promotionService.listFor(me.id, { listingId }),
          values: { ...PromotionController.values(listing), ...PromotionController.posted(req.body) },
          errors,
          warnings: result.warnings || {},
          flashError: 'Check the highlighted fields — nothing was saved.',
          editing: current,
        });
      }
      const said = `Saved. ${PromotionController.said(result.promotion)}`;
      return this.done(req, res, {
        message: said,
        redirect: `/listings/${listingId}/promotions?saved=1`,
        json: { promotion: result.promotion, message: said },
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: listingId ? `/listings/${listingId}/promotions` : '/listings' });
    }
  }

  /**
   * POST /promotions/:id/cancel — take a window back.
   *
   * Cancelling a running discount is the one case where a seeker may already have seen the lower price,
   * so the flash says what happens to the page rather than only that a row moved.
   */
  async cancel(req, res) {
    const me = this.user(req);
    const promotionId = Controller.requireId(req.params.id);
    let listingId = null;
    try {
      const result = await this.promotionService.cancel(me.id, promotionId, me);
      listingId = Number(result.promotion.listing_id);
      // What the window was doing *before* the cancel, because `cancelled_at` now wins the answer: a
      // seeker who was reading a discounted price has to be reading the asking price instead, and the
      // landlord is entitled to know that this is the case rather than deducing it from silence.
      const when = Promotion.state({ ...result.promotion, cancelled_at: null });
      const said = result.already
        ? 'That discount was already cancelled.'
        : `Taken back. ${when === 'live'
          ? 'It was running today, so this unit is back to its asking price on the seeker page now.'
          : when === 'scheduled'
            ? 'It had not started yet, so nothing a seeker has seen needs correcting.'
            : 'It had already ended, so this only keeps your history straight.'}`;
      return this.done(req, res, {
        message: said,
        redirect: `/listings/${listingId}/promotions`,
        json: { promotion: result.promotion, already: result.already, message: said },
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: listingId ? `/listings/${listingId}/promotions` : '/listings' });
    }
  }

  // ============================================================ landlord JSON API

  /** GET /api/listings/:id/promotions — the same windows a phone shows, in the same words. */
  async mine(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const rows = await this.promotionService.listFor(me.id, {
      listingId,
      state: PromotionController.state(req.query.state),
    });
    Http.ok(res, { promotions: rows, count: rows.length });
  }

  // ============================================================ internal (services/web)

  /**
   * GET /internal/listings/:id/promotions — what one card and one detail page are allowed to show.
   *
   * The reply is a decision and not a row set: `price` is null when the landlord's own floor wins, and
   * `strike.show` is false when the figure has not stood long enough to be crossed out. Web draws what
   * it is told, which is the only way a card and the page it links to can be proved to agree.
   */
  async internalListing(req, res) {
    const listingId = Controller.requireId(req.params.id);
    Http.ok(res, await this.promotionService.advertisedOfListing(listingId));
  }

  /**
   * GET /internal/promotions?ids=12,13,14 — the same answer for a page of cards, one round trip.
   *
   * Listings with nothing in force are absent from the map, so a search page reads "keep the asking
   * price you already have" without web having to ask which ones it should have asked about.
   */
  async internalBatch(req, res) {
    const ids = PromotionController.ids(req.query.ids);
    const found = await this.promotionService.advertisedBatch(ids);
    Http.ok(res, {
      promotions: Array.from(found.entries()).map(([id, answer]) => ({ listing_id: id, ...answer })),
      count: found.size,
    });
  }

  // ============================================================ rendering

  /**
   * The promotions screen, drawn the same way whether it opened clean, refused a save, or is editing an
   * existing window: the rows, the form, and the two rules that decide whether a seeker reads a discount.
   */
  async #render(req, res, {
    listing, rows, values, errors, warnings, flashError = null, editing = null,
  }) {
    const me = this.user(req);
    const promotionAllowed = PricingTier.allowsPromotion(listing.pricing_tier);
    res.render('promotions', {
      title: `Discounts — ${listing.title}`,
      listing,
      values,
      errors,
      warnings,
      // A window's `state` is a date, so it is computed here and not stored: the four buckets are what
      // the page groups by, and `cancelled` wins over a live window because a person said so.
      rows,
      live: rows.filter((row) => row.state === 'live'),
      scheduled: rows.filter((row) => row.state === 'scheduled'),
      ended: rows.filter((row) => row.state === 'ended'),
      cancelled: rows.filter((row) => row.state === 'cancelled'),
      editing,
      kinds: PromotionController.KIND_ORDER.map((kind) => ({
        kind, label: Promotion.LABELS[kind], note: PromotionController.KIND_NOTE[kind] || '',
      })),
      stateText: (row) => PromotionController.STATE_TEXT[row.state] || row.state,
      maxOffPct: Promotion.MAX_OFF_PCT,
      genuineDays: Promotion.GENUINE_MIN_DAYS,
      windowDays: Promotion.MAX_WINDOW_DAYS,
      // The two gates the form will not get past, said before a landlord writes anything: the tier §3
      // reserves discounts for, and the account-level rollout switch.
      promotionAllowed,
      tierLabel: PricingTier.label(listing.pricing_tier),
      hybrid: this.promotionService.enabledFor(me.id),
      flashError,
      active: 'listings',
    });
  }

  /** The boxes as the row has them, so a first visit is the listing's own truth and not a placeholder. */
  static values(listing) {
    return {
      listing_id: String(listing.id),
      kind: 'move_in',
      label: '',
      off_zar: '',
      off_pct: '',
      starts_on: '',
      ends_on: '',
    };
  }

  /** A stored window, back into the boxes that would have written it. */
  static ofRow(row) {
    const day = (value) => PromotionService.dayText(value);
    return {
      listing_id: String(row.listing_id),
      kind: String(row.kind || 'custom'),
      label: String(row.label || ''),
      off_zar: row.off_zar === null || row.off_zar === undefined ? '' : String(row.off_zar),
      off_pct: row.off_pct === null || row.off_pct === undefined ? '' : String(row.off_pct),
      starts_on: day(row.starts_on),
      ends_on: day(row.ends_on),
    };
  }

  /**
   * Only the promotion's own fields, out of whatever the form posted.
   *
   * `off_zar` and `off_pct` both travel even though only one of them survives a save: the landlord
   * posted a figure in one box and an error landed on the other, and clearing the box they typed into
   * is how a form teaches someone to stop using it.
   */
  static posted(body = {}) {
    const out = {};
    for (const key of ['kind', 'label', 'off_zar', 'off_pct', 'starts_on', 'ends_on', 'listing_id']) {
      if (Object.prototype.hasOwnProperty.call(body, key)) out[key] = body[key];
    }
    return out;
  }

  /**
   * The most units one internal batch read will answer for. A ceiling, not a feature: the door is opened
   * by a search page that has twenty-four cards on it, and a request naming ten thousand units would turn
   * one `= ANY($1)` read into a query no index rescues. Ids past the limit are dropped rather than
   * refused, because the caller is drawing a grid of cards and a 400 would cost it all of them.
   */
  static MAX_BATCH = 100;

  /** The comma list a search page sends, as ids. Anything that is not a positive integer is dropped. */
  static ids(raw) {
    const list = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
    const out = [];
    for (const value of list) {
      const n = Controller.id(String(value).trim());
      if (n !== null && !out.includes(n)) out.push(n);
    }
    return out.slice(0, PromotionController.MAX_BATCH);
  }

  /** A query filter is not a route: an unknown state answers `all` rather than a 400. */
  static state(raw) {
    const value = String(raw || '');
    return ['scheduled', 'live', 'ended', 'cancelled'].includes(value) ? value : null;
  }

  /** The sentence a landlord gets after a save, in the shape of what they just asked for. */
  static said(promotion) {
    const off = PromotionController.offText(promotion);
    return `${off} is scheduled from ${PromotionService.dayText(promotion.starts_on)} `
      + `to ${PromotionService.dayText(promotion.ends_on)} (${Promotion.labelOf(promotion)}). `
      + 'A seeker reads the discounted price only while the window runs; your asking rent is unchanged.';
  }

  static offText(promotion) {
    const zar = Number(promotion && promotion.off_zar);
    if (Number.isFinite(zar) && zar > 0) return `R${Math.round(zar)}`;
    const pct = Number(promotion && promotion.off_pct);
    return Number.isFinite(pct) && pct > 0 ? `${pct}% off` : 'The discount';
  }

  static KIND_NOTE = {
    move_in: 'A special for someone who can move in while the unit is standing empty.',
    vacancy: 'Needs the unit to have been advertised as free for at least 30 days.',
    student_season: 'Names the January and June–September intakes.',
    custom: 'Any other reason, in your own words.',
  };

  static STATE_TEXT = {
    scheduled: 'Scheduled — not shown to seekers yet',
    live: 'Running now',
    ended: 'Over',
    cancelled: 'Cancelled',
  };
}

module.exports = { PromotionController };
