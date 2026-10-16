'use strict';
const { Controller } = require('./Controller');
const { Http } = require('../core/Http');
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');
const { Logger } = require('../core/Logger');
const { Promotion } = require('../models/Promotion');
const { AvailabilityService } = require('../services/AvailabilityService');

/**
 * Listing CRUD + lifecycle endpoints. Each handler is mounted twice: once as an HTML form
 * action (302 + flash, or the form re-rendered with .cf-form-error) and once as the JSON API
 * flavour of CONTRACTS §4 (X-Requested-With guarded).
 */
class ListingController extends Controller {
  /** GET /api/taxonomy — category -> type tree + amenity catalogue for the form. */
  async taxonomy(req, res) {
    const tree = await this.taxonomyService.tree({ live: req.query.live === '1' });
    Http.ok(res, {
      categories: tree.categories,
      amenities: tree.amenities,
      periods: ['week', 'month', 'year'],
    });
  }

  /** GET /api/listings/mine */
  async mine(req, res) {
    const rows = await this.listingService.list(this.user(req).id, { status: req.query.status });
    Http.ok(res, { listings: rows.map((r) => this.listingService.toApi(r)), count: rows.length });
  }

  /** GET /api/listings/:id */
  async show(req, res) {
    const listingId = Controller.requireId(req.params.id);
    const listing = await this.listingService.get(this.user(req).id, listingId);
    const photos = await this.photoService.listForListing(this.user(req).id, listingId);
    const amenities = await this.taxonomyService.slugsForListing(listingId);
    Http.ok(res, {
      listing: { ...this.listingService.toApi(listing, photos), amenity_slugs: amenities },
      history: await this.listingService.history(this.user(req).id, listingId),
    });
  }

  /**
   * GET /api/listings/:id/price-history — §7's "show how every price was worked out", as the landlord
   * reads it: every rent this unit has had, newest first, with the reason each one arrived.
   *
   * Separate from `show`'s `history` (a status trail: submitted, live, requeued), because a promotion's
   * struck-through figure is only ever provable against *this* trail — and `open_since` says plainly
   * whether one would be allowed today rather than making a client redo the seven-day arithmetic.
   */
  async priceHistory(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const { listing, history } = await this.listingService.rentHistory(me.id, listingId, {
      limit: Controller.id(req.query.limit) || 12,
    });
    const open = history.find((row) => !row.valid_until) || null;
    // Measured to today, because there is no window being asked about here: this is "could a struck
    // price be drawn on this rent *now*", which is the same seven-day rule §3 applies to a schedule.
    const days = open ? Promotion.daysBetween(open.valid_from, Promotion.today()) : null;
    Http.ok(res, {
      listing_id: String(listing.id),
      rent_zar: Number(listing.rent_zar),
      open_since: open ? open.valid_from : null,
      struck_days: days,
      struck_allowed: days !== null && days >= Promotion.GENUINE_MIN_DAYS,
      history: history.map((row) => ({
        id: String(row.id),
        rent_zar: Number(row.rent_zar),
        from_rent_zar: row.from_rent_zar === null || row.from_rent_zar === undefined ? null : Number(row.from_rent_zar),
        reason: row.reason,
        note: row.note || '',
        valid_from: row.valid_from,
        valid_until: row.valid_until,
        open: row.valid_until === null || row.valid_until === undefined,
      })),
    });
  }

  /** POST /listings + POST /api/listings — create a draft (action=draft) or validate fully (continue/post). */
  async create(req, res) {
    const me = this.user(req);
    const { mode, action } = ListingController.#intent(req);
    try {
      const { listing, errors } = await this.listingService.save(me.id, req.body, { mode });
      if (listing) return this.#saved(req, res, listing, { action, mode, created: true });
      return this.#invalid(req, res, errors, req.body, null, 'Draft could not be saved');
    } catch (err) {
      return this.fail(req, res, err, { redirect: '/listings/new' });
    }
  }

  /** POST /listings/:id/save + PUT /api/listings/:id — update an existing own listing. */
  async update(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id ?? req.body.id);
    const existing = await this.listingService.get(me.id, listingId);
    const { mode, action } = ListingController.#intent(req, this.wantsJson(req) ? 'full' : 'draft');
    try {
      const submitted = { ...(req.body.listing || {}), ...req.body, id: undefined };
      const payload = { ...ListingController.formToPayload(existing), ...submitted };
      const { listing, errors, warnings = {}, review = null, requeued = null } = await this.listingService.save(me.id, payload, { mode, listingId, actor: me });
      if (listing) return this.#saved(req, res, listing, { action, mode, created: false, requeued });
      if (review) {
        // Nothing is wrong with the value — it needs a second press, and the typed date has to stay
        // on screen so that press saves what the landlord wrote rather than what the page defaults to.
        return this.#invalid(req, res, errors, payload, existing, review.message, { warnings, review });
      }
      return this.#invalid(req, res, errors, payload, existing, 'Changes could not be saved', { warnings });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/listings/${listingId}/edit` });
    }
  }

  /** POST /listings/:id/submit + POST /api/listings/:id/submit — draft|rejected -> live (landlord). */
  async submit(req, res) {
    return this.#lifecycle(req, res, 'submit', (result) => (
      result.to === 'live'
        ? 'Posted — your accommodation is live on www.accofinder.com and seekers can apply now.'
        : 'Submitted for review — staff will decide shortly.'
    ));
  }

  /** POST /listings/:id/deactivate + POST /api/listings/:id/deactivate — live -> deactivated. */
  async deactivate(req, res) {
    return this.#lifecycle(req, res, 'deactivate', 'Listing deactivated. Seekers can no longer see it.');
  }

  /** POST /listings/:id/reactivate + POST /api/listings/:id/reactivate — deactivated -> live. */
  async reactivate(req, res) {
    return this.#lifecycle(req, res, 'reactivate', 'Listing reactivated and visible again.');
  }

  async #lifecycle(req, res, action, message) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    try {
      const result = await this.listingService[action](me.id, listingId, me);
      Logger.info(`${action} listing=${listingId} -> ${result.to} by=${me.id}`);
      return this.done(req, res, {
        message: typeof message === 'function' ? message(result) : message,
        redirect: '/listings',
        json: {
          listing: this.listingService.toApi(result.listing),
          from: result.from,
          to: result.to,
          event_id: result.event_id ? String(result.event_id) : null,
        },
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: '/listings' });
    }
  }

  #saved(req, res, listing, { action, mode, created, requeued = null }) {
    const api = this.listingService.toApi(listing);
    // A save that already put the row into the review queue has posted it as far as it can go. The
    // landlord pressed Save & Post, and `publish` does not read `submitted` as a starting state, so
    // the honest answer is the queue sentence — not a second transition that would fail.
    if (action === 'post' && requeued) {
      return this.done(req, res, {
        message: requeued.message,
        redirect: '/listings',
        json: { listing: api, created, posted: false, requeued },
      });
    }
    if (action === 'post') return this.#posted(req, res, listing, api, created);
    if (this.wantsJson(req)) {
      return Http.ok(res, {
        listing: api,
        mode,
        requeued,
        next: action === 'continue' ? `/listings/${listing.id}/photos` : `/listings/${listing.id}/edit`,
      }, created ? 201 : 200);
    }
    if (action === 'continue') {
      return this.done(req, res, {
        message: requeued ? requeued.message : 'Nearly there — add at least one photo, then post it live.',
        redirect: requeued ? '/listings' : `/listings/${listing.id}/photos`,
      });
    }
    return this.done(req, res, {
      message: requeued ? requeued.message : (created ? 'Draft created' : 'Draft saved'),
      redirect: '/listings',
    });
  }

  /**
   * Save & Post in one click. The save already happened, so a row that still lacks a photo is
   * kept as the draft it is and sent to the photo step — the listing is never thrown away.
   */
  async #posted(req, res, listing, api, created) {
    const me = this.user(req);
    try {
      const result = await this.listingService.submit(me.id, listing.id, me);
      Logger.info(`post listing=${listing.id} -> ${result.to} by=${me.id}`);
      return this.done(req, res, {
        message: result.to === 'live'
          ? 'Posted — your accommodation is live on www.accofinder.com and seekers can apply now.'
          : 'Submitted for review — staff will decide shortly.',
        redirect: `/listings/${listing.id}/photos`,
        status: created ? 201 : 200,
        json: {
          listing: this.listingService.toApi(result.listing),
          created,
          from: result.from,
          to: result.to,
          event_id: result.event_id ? String(result.event_id) : null,
        },
      });
    } catch (err) {
      if (err instanceof HttpError && err.status === 422) {
        const missing = (err.details && err.details.missing) || [];
        if (this.wantsJson(req)) {
          return Http.ok(res, { listing: api, created, posted: false, status: listing.status, missing }, 201);
        }
        return this.done(req, res, {
          type: 'error',
          message: `Saved — but still needed before it can go live: ${missing.join(', ')}.`,
          redirect: `/listings/${listing.id}/photos`,
        });
      }
      return this.fail(req, res, err, { redirect: `/listings/${listing.id}/edit` });
    }
  }

  /** Re-render the form with per-field .cf-form-error text (HTML) or 422 details (JSON). */
  async #invalid(req, res, errors, values, listing, message, { warnings = {}, review = null } = {}) {
    if (this.wantsJson(req)) {
      // A caller without a form to press twice gets the refusal and the field, in one round trip.
      if (review) {
        throw new HttpError(409, 'available_from_needs_review', review.message, { field: review.field, confirm: 'confirm_earlier_date' });
      }
      throw HttpError.validation(errors, message);
    }
    const tree = await this.taxonomyService.tree();
    return res.status(422).render('listing-form', {
      title: listing ? 'Edit listing' : 'New listing',
      heading: listing ? 'Edit listing' : 'Create a listing',
      listing,
      values,
      errors,
      warnings,
      review,
      tree,
      maxPhotos: this.config.uploads.maxPerListing,
      formAction: listing ? `/listings/${listing.id}/save` : '/listings',
      flashError: message,
      active: listing ? 'listings' : 'new',
      ...await ListingController.formExtras(this, this.user(req).id, listing ? listing.id : null),
    });
  }

  /**
   * What L4's property block and its availability line read: the landlord's own buildings — each
   * one carrying the address, city and pin a unit inherits, so choosing a different building needs
   * no round trip — and the day the calendar can free this unit. A unit that does not exist yet has
   * no blocks to chain over, so it is free from today.
   */
  static async formExtras({ propertyService, availabilityService }, landlordId, listingId = null) {
    const properties = await propertyService.selectOptions(landlordId);
    if (!listingId) return { properties, today: AvailabilityService.today(), next_free: null };
    const calendar = await availabilityService.show(landlordId, listingId);
    return { properties, today: calendar.today, next_free: calendar.next_free };
  }

  /** 'continue' / 'post' / mode=full run strict validation; anything else saves a lenient draft. */
  static #intent(req, defaultMode = 'draft') {
    const body = req.body || {};
    // `confirm_earlier_date` is the second press on L4's warning, and carries the action that was
    // pressed, because one button can only submit one name/value pair.
    const action = String(body.action || body.submit_as || body.confirm_earlier_date || '').toLowerCase();
    const strict = action === 'continue' || action === 'post';
    const mode = body.mode ? String(body.mode).toLowerCase() : (strict ? 'full' : defaultMode);
    return { mode: mode === 'full' ? 'full' : 'draft', action: action || (mode === 'full' ? 'continue' : 'draft') };
  }

  /** Stored row -> form payload shape, so PUT/POST partial bodies keep the rest of the data. */
  static formToPayload(listing) {
    return {
      type_id: listing.type_id ?? '',
      // The building the unit belongs to today, so a PUT that says nothing about grouping keeps the
      // unit where it is rather than silently un-grouping it. '' is what `Unassigned` posts.
      property_id: listing.property_id ?? '',
      title: listing.title,
      description: listing.description,
      address: listing.address,
      city: listing.city,
      rooms: listing.rooms,
      bathrooms: listing.bathrooms,
      capacity: listing.capacity,
      area_sqm: listing.area_sqm ?? '',
      rent_zar: listing.rent_zar,
      deposit_zar: listing.deposit_zar,
      period: listing.period,
      min_lease_months: listing.min_lease_months,
      available_from: Validators.dateOnly(listing.available_from),
      available_to: Validators.dateOnly(listing.available_to),
      lat: listing.lat ?? '',
      lng: listing.lng ?? '',
      approval_letter: listing.approval_letter || '',
      approval_channels: Array.isArray(listing.approval_channels) && listing.approval_channels.length
        ? listing.approval_channels : ['inapp'],
    };
  }
}

module.exports = { ListingController };
