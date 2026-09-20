'use strict';
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');
const { Logger } = require('../core/Logger');
const { IdentityClient } = require('../core/IdentityClient');

/**
 * Listing business rules: draft/full saving with amenities, and the CONTRACTS §5 lifecycle
 * (draft|rejected -> live for the landlord's own post, draft|rejected -> submitted for a listing
 * staff prepare, live -> deactivated by either hand, staff move a moderated row back to live).
 * Every transition writes listings.status_history + a platform.events('listing.status.changed')
 * row in one transaction.
 */
class ListingService {
  /** Transitions the landlord owns, used by submit/deactivate/reactivate. */
  static TRANSITIONS = {
    submit: { from: ['draft', 'rejected'], to: 'submitted' },
    publish: { from: ['draft', 'rejected'], to: 'live' },
    deactivate: { from: ['live'], to: 'deactivated' },
    reactivate: { from: ['deactivated'], to: 'live' },
    /** §5 moderation, offered to staff through /internal/listings/:id/transition (§8.3). */
    approve: { from: ['submitted', 'deactivated'], to: 'live' },
    reject: { from: ['submitted'], to: 'rejected' },
    takedown: { from: ['live'], to: 'deactivated' },
  };

  /** `to` values a staff caller may ask for, mapped to the action above. */
  static REVIEW_ACTIONS = {
    submitted: 'submit', live: 'approve', rejected: 'reject', deactivated: 'takedown',
  };

  constructor({ db, listings, photos, taxonomy, events, identity, config }) {
    this.db = db;
    this.listings = listings;
    this.photos = photos;
    this.taxonomy = taxonomy;
    this.events = events;
    this.identity = identity;
    this.config = config;
  }

  async list(landlordId, { status } = {}) {
    return this.listings.list(landlordId, { status });
  }

  /** @throws {HttpError} 404 when the listing is not this landlord's */
  async get(landlordId, listingId) {
    const listing = await this.listings.find(landlordId, listingId);
    if (!listing) throw HttpError.notFound('You have no listing with that id');
    return listing;
  }

  async photoUrls(landlordId, listingId) {
    return this.photos.listForListing(landlordId, listingId);
  }

  /**
   * Create or update a listing.
   * @param {string} mode 'draft' (lenient) or 'full' (strict, Save & Continue / PUT)
   * @returns {Promise<{listing: object|null, errors: object, mode: string}>}
   */
  async save(landlordId, payload, { mode = 'draft', listingId = null } = {}) {
    const { values, errors } = Validators.listing(payload, mode);
    await this.taxonomy.assertType(values.type_id, errors);
    const amenitiesSent = Object.prototype.hasOwnProperty.call(values, 'amenities');
    const amenitySlugs = values.amenities || [];
    delete values.amenities;
    const { ids: amenityIds, unknown } = await this.taxonomy.resolveAmenities(amenitySlugs);
    if (unknown.length) errors.amenities = `Unknown amenity: ${unknown.join(', ')}`;
    if (Object.keys(errors).length) return { listing: null, errors, mode };

    if (listingId) await this.get(landlordId, listingId);
    if (!listingId) values.status = 'draft';

    const saved = await this.db.tx(async (client) => {
      const row = listingId
        ? await this.listings.update(landlordId, listingId, values, client)
        : await this.listings.insert(landlordId, values, client);
      if (!row) throw HttpError.notFound('You have no listing with that id');
      if (amenitiesSent) await this.listings.replaceAmenities(client, row.id, amenityIds);
      return row;
    });
    Logger.info(`listing ${mode} saved id=${saved.id} landlord=${landlordId}`);
    return { listing: await this.get(landlordId, saved.id), errors: {}, mode };
  }

  /**
   * The landlord's "Save & Post", and staff §8.3's `submit=true`.
   *
   * Same completeness gate (CONTRACTS §5) either way, but the destination differs on purpose:
   * a landlord's own post goes straight to `live` — it is their accommodation and their call —
   * while a listing added by staff enters the `submitted` queue, because nobody should be able
   * to publish another member's property without a second pair of eyes.
   */
  async submit(landlordId, listingId, actor) {
    const listing = await this.get(landlordId, listingId);
    const photoCount = await this.photos.countForListing(landlordId, listingId);
    const missing = Validators.completeness(listing, photoCount);
    if (missing.length) {
      throw HttpError.unprocessable(`Cannot post yet — missing ${missing.join(', ')}`, { missing });
    }
    const byStaff = actor?.role === 'staff';
    return this.#transition(landlordId, listingId, byStaff ? 'submit' : 'publish', { actor });
  }

  /** §5 gaps that still block a post, in the landlord's words. Used by the photos page. */
  async readiness(landlordId, listingId) {
    const listing = await this.get(landlordId, listingId);
    const photoCount = await this.photos.countForListing(landlordId, listingId);
    return Validators.completeness(listing, photoCount);
  }

  async deactivate(landlordId, listingId, actor) {
    return this.#transition(landlordId, listingId, 'deactivate', { actor });
  }

  /** A listing staff took down stays down until staff put it back (§5 moderation). */
  async reactivate(landlordId, listingId, actor) {
    const listing = await this.get(landlordId, listingId);
    if (listing.status === 'deactivated' && listing.taken_down_by) {
      throw HttpError.forbidden(
        'Staff took this listing down, so only staff can put it back live.'
        + (listing.reject_reason ? ` Their reason: ${listing.reject_reason}` : ''),
      );
    }
    return this.#transition(landlordId, listingId, 'reactivate', { actor });
  }

  /**
   * Staff decision (§8.3): the row is portal's, so portal moves it. `actor` is the staff
   * member, taken from X-Acting-User, and only used for the history line.
   * @param {number|string} listingId
   * @param {{to: string, reason?: string, actor: object}} input
   */
  async decide(listingId, { to, reason = '', actor }) {
    const row = await this.listings.platformDetail(Number(listingId));
    if (!row) throw HttpError.notFound('No listing with that id');
    const action = ListingService.REVIEW_ACTIONS[to];
    if (!action) {
      throw HttpError.badRequest(`Staff can move a listing to ${Object.keys(ListingService.REVIEW_ACTIONS).join(', ')}, not ${to}`);
    }
    // 'submitted' is the landlord's own submit, so it carries the landlord's completeness gate.
    if (action === 'submit') return this.submit(row.landlord_id, row.id, actor);
    return this.#transition(row.landlord_id, row.id, action, { actor, reason: reason || null });
  }

  async #transition(landlordId, listingId, action, { actor = null, reason = null } = {}) {
    const spec = ListingService.TRANSITIONS[action];
    if (!spec) throw HttpError.badRequest(`Unknown listing action ${action}`);
    const takenDownBy = action === 'takedown' ? (actor?.id ?? null) : null;
    const result = await this.db.tx(async (client) => {
      const done = await this.listings.transition(landlordId, listingId, {
        from: spec.from, to: spec.to, reason, byUserId: actor?.id ?? null, takenDownBy,
      }, client);
      const event = await this.events.record('listing.status.changed', String(actor?.id ?? 'portal'), {
        listing_id: String(done.listing.id),
        landlord_id: String(done.listing.landlord_id),
        title: done.listing.title,
        status: done.listing.status,
        from: done.from,
        to: done.listing.status,
        reason,
        action,
        taken_down_by: takenDownBy ? String(takenDownBy) : null,
        changed_by: actor?.id ? String(actor.id) : 'portal',
        actor_role: actor?.role ?? 'portal',
      }, client);
      return { ...done, event };
    });
    Logger.info(`listing ${listingId} ${result.from} -> ${spec.to} by ${actor?.id ?? '?'}`);
    return {
      listing: await this.get(landlordId, listingId),
      from: result.from,
      to: spec.to,
      history: result.history,
      event_id: result.event?.id ?? null,
    };
  }

  async history(landlordId, listingId) {
    await this.get(landlordId, listingId);
    const rows = await this.listings.history(landlordId, listingId);
    const cards = await this.identity.users(rows.map((row) => row.by_user_id));
    return rows.map((row) => ({
      ...row,
      by_user_name: row.by_user_id
        ? IdentityClient.displayName(cards.get(String(row.by_user_id)), row.by_user_id)
        : 'staff',
    }));
  }

  async statusCounts(landlordId) {
    return this.listings.statusCounts(landlordId);
  }

  /** JSON shape for /api/listings* (ids as strings, dates ISO, money as numbers). */
  toApi(listing, photos = null) {
    return {
      id: String(listing.id),
      landlord_id: String(listing.landlord_id),
      status: listing.status,
      reject_reason: listing.reject_reason ?? null,
      taken_down_by: listing.taken_down_by ? String(listing.taken_down_by) : null,
      title: listing.title,
      description: listing.description,
      address: listing.address,
      city: listing.city,
      lat: listing.lat === null ? null : Number(listing.lat),
      lng: listing.lng === null ? null : Number(listing.lng),
      type: listing.type_id ? {
        id: String(listing.type_id),
        slug: listing.type_slug,
        name: listing.type_name,
        description: listing.type_description,
        category: listing.category_id ? { id: String(listing.category_id), slug: listing.category_slug, name: listing.category_name } : null,
      } : null,
      capacity: listing.capacity,
      rooms: listing.rooms,
      bathrooms: listing.bathrooms,
      area_sqm: listing.area_sqm === null ? null : Number(listing.area_sqm),
      rent_zar: Number(listing.rent_zar),
      deposit_zar: Number(listing.deposit_zar),
      period: listing.period,
      min_lease_months: listing.min_lease_months,
      available_from: listing.available_from,
      available_to: listing.available_to,
      amenities: listing.amenity_names ? String(listing.amenity_names).split(', ') : [],
      /** §10: the landlord's own acceptance wording, and how it should be delivered. */
      approval_letter: listing.approval_letter || '',
      approval_channels: Array.isArray(listing.approval_channels) && listing.approval_channels.length
        ? listing.approval_channels : ['inapp'],
      photo_count: listing.photo_count,
      application_count: listing.application_count,
      pending_application_count: listing.pending_application_count,
      created_at: listing.created_at,
      updated_at: listing.updated_at,
      photos: photos ? photos.map((p) => ({ id: String(p.id), path: p.path, url: p.url, position: p.position })) : undefined,
      links: {
        edit: `/listings/${listing.id}/edit`,
        photos: `/listings/${listing.id}/photos`,
        applications: `/applications?listing=${listing.id}`,
        self: `/api/listings/${listing.id}`,
      },
    };
  }
}

module.exports = { ListingService };
