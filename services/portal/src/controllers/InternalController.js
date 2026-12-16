'use strict';

const { Controller } = require('./Controller');
const { Http } = require('../core/Http');
const { HttpError } = require('../core/HttpError');

/**
 * InternalController — portal's side of CONTRACTS §8.1/§8.3: the listing domain served
 * over HTTP to the other services instead of them reading `listings.*` by SQL.
 *
 * Every route here is guarded by InternalAuth (X-Internal-Token) and takes no cookie:
 * the caller is a service, and `X-Acting-User` only names the human for the history line.
 * `landlord_user_id` is therefore accepted explicitly — staff adds an accommodation ON
 * BEHALF of a member, and that member's id is what the row is owned by, so the landlord's
 * own portal keeps working on it unchanged.
 */
class InternalController extends Controller {
  constructor(deps) {
    super(deps);
    /** Same multer handler the landlord's own upload form uses. */
    this.uploader = this.photos.uploader(this.config.uploads.maxPerListing);
  }

  /** GET /internal/taxonomy → {categories, amenities, periods} (§8.1, same shape as /api/taxonomy) */
  async taxonomy(req, res) {
    const tree = await this.taxonomyService.tree();
    return Http.ok(res, {
      categories: tree.categories,
      amenities: tree.amenities,
      periods: ['week', 'month', 'year'],
    });
  }

  /** GET /internal/listings?status=&q=&page=&limit= → {listings, total, page, limit} */
  async search(req, res) {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
    const page = Math.max(1, Number(req.query.page) || 1);
    const status = String(req.query.status || '');
    const q = String(req.query.q || '').trim();
    const rows = await this.listings.platformList({
      status, q, limit, offset: (page - 1) * limit,
      order: status === 'submitted' ? 'fifo' : 'recent',
    });
    const total = await this.listings.platformCount({ status, q });
    return Http.ok(res, { listings: rows.map((row) => this.shape(row)), total, page, limit });
  }

  /** GET /internal/listings/:id → {listing} with photos, amenities and history */
  async show(req, res) {
    const row = await this.listings.platformDetail(Controller.requireId(req.params.id));
    if (!row) throw HttpError.notFound('No listing with that id');
    return Http.ok(res, { listing: this.detail(row) });
  }

  /**
   * GET /internal/properties/:id → {property} — id, owner, name, place (§8.1).
   *
   * Deliberately a thin row: the two callers are `services/provider`'s contract and host-raised-job
   * writes, and both need exactly one decision out of this service — "is <this landlord> the one who
   * owns <this building>". Photos, units and roll-ups are not what a maintenance agreement is scoped by,
   * and answering with them would make every later field a contract other services depend on.
   */
  async property(req, res) {
    const row = await this.properties.platform(Controller.requireId(req.params.id));
    if (!row) throw HttpError.notFound('No property with that id');
    return Http.ok(res, {
      property: {
        id: String(row.id),
        landlord_id: row.landlord_id === null || row.landlord_id === undefined ? null : String(row.landlord_id),
        name: row.name,
        address: row.address ?? '',
        suburb: row.suburb ?? '',
        city: row.city ?? '',
        kind: row.kind ?? '',
        units: Number(row.units) || 0,
        live: Number(row.live) || 0,
      },
    });
  }

  /**
   * POST /internal/listings {landlord_user_id, ...fields, submit?, by?} → 201 {listing, submission}
   * §8.3 write: portal validates and owns the row, so this is the same save path a
   * landlord's own form goes through — no second set of rules for staff.
   *
   * `submit=true` is answered with the row either way: a listing that is complete except for
   * a photo is a real draft worth keeping, so the reply says what is still missing
   * (§5 completeness) rather than throwing the save away.
   */
  async create(req, res) {
    const landlordId = Number(req.body.landlord_user_id);
    if (!Number.isFinite(landlordId) || landlordId <= 0) {
      throw HttpError.badRequest('An accommodation is added on behalf of a member: landlord_user_id is required');
    }
    /* The internal §8.3 caller acts as the back office: the token that reached this route is that claim, and
       `capabilities` states it in the vocabulary the rules below actually ask about (#59). `role` stays because
       `#transition` snapshots it into the audit row as the label the account carried at the time. */
    const actor = { id: Controller.id(req.body.by) || req.actingUserId, role: 'staff', capabilities: ['staff'] };
    const { listing, errors } = await this.listingService.save(landlordId, req.body, { mode: 'full' });
    if (!listing) throw HttpError.validation(errors);

    const submission = { ok: false, status: listing.status, missing: [] };
    if (req.body.submit === true || String(req.body.submit) === 'true') {
      try {
        const moved = await this.listingService.submit(landlordId, listing.id, actor);
        submission.ok = true;
        submission.status = moved.to;
        submission.from = moved.from;
        submission.event_id = moved.event_id ? String(moved.event_id) : null;
      } catch (err) {
        if (!(err instanceof HttpError) || err.status !== 422) throw err;
        submission.missing = (err.details && err.details.missing) || [];
        submission.message = err.message;
      }
    }
    const full = await this.listings.platformDetail(Number(listing.id));
    return Http.ok(res, { ok: true, listing: this.detail(full), submission }, 201);
  }

  /**
   * POST /internal/listings/:id/photos (multipart, field `photos`) → 201 {listing_id, photos, remaining}
   * §8.1: photos are portal's storage, so an adding staff member uploads here rather than
   * writing rows another service cannot see. The landlord's own photos page shows them as-is.
   */
  async uploadPhotos(req, res) {
    const listingId = Controller.requireId(req.params.id);
    const row = await this.listings.platformDetail(listingId);
    if (!row) throw HttpError.notFound('No listing with that id');

    let files = [];
    try {
      files = await this.uploader(req, res);
      req.files = files;
      const result = await this.photoService.upload(row.landlord_id, listingId, req);
      return Http.ok(res, {
        listing_id: String(listingId),
        photos: result.photos.map((p) => ({ id: String(p.id), path: this.photoUrl(p.path), position: Number(p.position) || 0 })),
        remaining: result.remaining,
      }, 201);
    } catch (err) {
      await this.photos.discard(files).catch(() => {});
      throw err;
    }
  }

  /** POST /internal/listings/:id/transition {to, reason, by?} → {ok, from, to, listing, event_id} */
  async transition(req, res) {
    const to = String(req.body.to || '');
    const actorId = Controller.id(req.body.by) || req.actingUserId;
    const result = await this.listingService.decide(Controller.requireId(req.params.id), {
      to,
      reason: String(req.body.reason || ''),
      actor: { id: actorId, role: 'staff', capabilities: ['staff'] },
    });
    const full = await this.listings.platformDetail(Number(result.listing.id));
    return Http.ok(res, {
      ok: true,
      from: result.from,
      to: result.to,
      listing: this.detail(full),
      status_history: result.history,
      event_id: result.event_id ? String(result.event_id) : null,
    });
  }

  /** Row → JSON. Money and ids are numbers/strings exactly as /api/listings serves them. */
  shape(row) {
    return {
      id: String(row.id),
      landlord_id: String(row.landlord_id),
      status: row.status,
      reject_reason: row.reject_reason ?? null,
      taken_down_by: row.taken_down_by ? String(row.taken_down_by) : null,
      title: row.title,
      description: row.description,
      address: row.address,
      city: row.city,
      lat: row.lat === null ? null : Number(row.lat),
      lng: row.lng === null ? null : Number(row.lng),
      type_id: row.type_id === null ? null : String(row.type_id),
      type_name: row.type_name,
      type_slug: row.type_slug,
      category_name: row.category_name,
      category_slug: row.category_slug,
      capacity: Number(row.capacity) || 0,
      rooms: Number(row.rooms) || 0,
      bathrooms: Number(row.bathrooms) || 0,
      area_sqm: row.area_sqm === null ? null : Number(row.area_sqm),
      rent_zar: Number(row.rent_zar) || 0,
      deposit_zar: Number(row.deposit_zar) || 0,
      period: row.period,
      min_lease_months: Number(row.min_lease_months) || 0,
      available_from: row.available_from,
      available_to: row.available_to,
      photo_count: Number(row.photo_count) || 0,
      application_count: Number(row.application_count) || 0,
      pending_application_count: Number(row.pending_application_count) || 0,
      amenities: row.amenity_names ? String(row.amenity_names).split(', ') : [],
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  /** shape() plus the json_agg columns platformDetail carries. */
  detail(row) {
    const base = this.shape(row);
    const photos = Array.isArray(row.photos) ? row.photos : [];
    return {
      ...base,
      photos: photos.map((p) => ({ id: String(p.id), path: this.photoUrl(p.path), position: Number(p.position) || 0 })),
      cover_path: this.photoUrl(photos.length ? photos[0].path : null),
      amenities: Array.isArray(row.amenities) ? row.amenities.map((a) => ({ id: String(a.id), name: a.name, slug: a.slug })) : base.amenities,
      status_history: Array.isArray(row.status_history) ? row.status_history.map((h) => ({
        id: String(h.id), from_status: h.from_status, to_status: h.to_status, reason: h.reason,
        by_user_id: h.by_user_id === null || h.by_user_id === undefined ? null : String(h.by_user_id), at: h.at,
      })) : [],
    };
  }

  /**
   * §8.1: image URLs served here are absolute, because the caller is another service's
   * page and cannot know where a photo actually lives. `photos/<uuid>.jpg` is what the row
   * stores; the media backend (disk, or Azure Blob on a CDN) owns the origin in front of it.
   */
  photoUrl(stored) {
    return this.photos.publicUrl(stored);
  }
}

module.exports = { InternalController };
