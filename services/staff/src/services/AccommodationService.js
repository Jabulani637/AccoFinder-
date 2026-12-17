'use strict';

/**
 * AccommodationService — "an admin adds an accommodation".
 *
 * Staff is a CLIENT of the listing domain, never its owner (CONTRACTS §8.3): every write
 * here is a call to portal, which validates the fields, owns the row, stores the photos and
 * runs the §5 lifecycle. So this service does three things and no more — pick the fields the
 * form is allowed to set, ask the identity owner who the accommodation belongs to, and move
 * the row along the same path a landlord's own form takes (draft → photos → submitted).
 */
class AccommodationService {
  /** Fields portal's Validators know; anything else in the body is ignored, not forwarded. */
  static FIELDS = [
    'title', 'description', 'address', 'city', 'period',
    'available_from', 'available_to', 'lat', 'lng',
  ];

  static INT_FIELDS = ['type_id', 'rooms', 'bathrooms', 'capacity', 'min_lease_months', 'landlord_user_id'];
  static NUM_FIELDS = ['area_sqm', 'rent_zar', 'deposit_zar'];

  constructor({ market, directory, logger, media }) {
    this.market = market;
    this.directory = directory;
    this.logger = logger;
    this.media = media;
  }

  /** The add form's option lists: taxonomy from portal, member accounts from the directory. */
  async formOptions() {
    const [taxonomy, landlords] = await Promise.all([
      this.market.taxonomy(),
      /* The accounts a listing can belong to, asked as a desk rather than as a word (#59): `role='landlord'`
         returns a member whose host grant a reviewer withdrew — and a listing written for them would be a
         listing the Host Portal then refuses to show them — while the member approved after sign-up, whose row
         still reads `seeker`, is missing from the list entirely. */
      this.directory.search({ capability: 'host', perPage: 100 }),
    ]);
    return { categories: taxonomy.categories, amenities: taxonomy.amenities, landlords: landlords.users };
  }

  /** Body → the payload §8.3 accepts. Empty strings become absent, not 0. */
  static toPayload(body = {}) {
    const out = {};
    for (const field of AccommodationService.FIELDS) {
      const value = String(body[field] ?? '').trim();
      if (value !== '') out[field] = value;
    }
    for (const field of AccommodationService.INT_FIELDS) {
      const n = parseInt(body[field], 10);
      if (Number.isFinite(n) && n > 0) out[field] = n;
    }
    for (const field of AccommodationService.NUM_FIELDS) {
      const n = Number(body[field]);
      if (Number.isFinite(n) && String(body[field]).trim() !== '') out[field] = n;
    }
    const amenities = Array.isArray(body.amenities) ? body.amenities : (body.amenities ? [body.amenities] : []);
    out.amenities = amenities.map((slug) => String(slug).trim()).filter(Boolean);
    return out;
  }

  /** @returns {Promise<{listing: object, submission: object}>} 201 from portal */
  async create(body, actorId) {
    const payload = AccommodationService.toPayload(body);
    const created = await this.market.create(payload, actorId);
    this.logger.info(`accommodation ${created.listing && created.listing.id} added for landlord ${payload.landlord_user_id} by staff ${actorId}`);
    return created;
  }

  async show(listingId) {
    const listing = await this.market.detail(listingId);
    if (!listing) return null;
    // The photos page puts these straight in an <img src>, and the stored path alone does not load.
    return {
      ...listing,
      photos: (listing.photos || []).map((p) => ({ ...p, url: this.media.photo(p.url || p.path) })),
    };
  }

  /** Multipart passthrough to portal's photo store (§7). */
  async addPhotos(listingId, req, actorId) {
    return this.market.uploadPhotos(listingId, req, actorId);
  }

  /** draft → submitted, still gated by portal's completeness rule (§5). */
  async submit(listingId, actorId) {
    return this.market.transition(listingId, { to: 'submitted', reason: 'Added by staff', by: actorId });
  }
}

module.exports = { AccommodationService };
