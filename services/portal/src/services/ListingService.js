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
    /**
     * L4's date field promising an *earlier* day than seekers already read. It is the one
     * availability edit that widens what was promised, so a live unit goes back to the review queue
     * with the landlord's own reason in the history line (3-states/02-calendar-lanes.md §3).
     */
    requeue: { from: ['live'], to: 'submitted' },
  };

  /** `to` values a staff caller may ask for, mapped to the action above. */
  static REVIEW_ACTIONS = {
    submitted: 'submit', live: 'approve', rejected: 'reject', deactivated: 'takedown',
  };

  /** The sentence on L4's first press. The typed date stays on screen; this says what a second press does. */
  static REQUEUE_WARNING = 'This is earlier than the date seekers are reading, so posting it goes back to AccoFinder for review. Press Save again to keep this date and send it for review.';

  /**
   * 03-rules-and-permissions.md §edits, the unit's half: the fields whose change means a seeker is
   * no longer looking at the place they shortlisted. Everything else a live edit can do — the
   * description, the amenities, a photo, a price **down**, a later date — stays live.
   */
  static MATERIAL_FIELDS = {
    rooms: 'rooms', bathrooms: 'bathrooms', capacity: 'the sleeps count', type_id: 'the property type',
    address: 'the street address', city: 'the city',
  };

  /**
   * The rent tolerance as a percentage. A negative or unparsable value is a misconfigured
   * deployment (`CF_PRICE_REVIEW_PCT=abc` reaches here as NaN straight from Config), and the safe
   * answer to that is the documented default: not "any rise at all", and never "no rule at all".
   */
  static priceRiseTolerance(risePct) {
    const n = Number(risePct);
    return Number.isFinite(n) && n >= 0 ? n : 20;
  }

  /**
   * Which of this save's values break the rule above. Only keys the save actually writes count —
   * `Validators.listing` leaves an unsent field out of `values`, so a JSON PUT that says nothing
   * about the rent cannot requeue a unit for a change it did not make.
   *
   * @returns {Array<{field: string, label: string, from: *, to: *}>}
   */
  static materialChanges(existing, values, risePct = 20) {
    const changed = [];
    // Only a rise counts, and only past the threshold: the platform's tolerance is a deployment
    // value (CF_PRICE_REVIEW_PCT), and a cheaper unit is never a promise broken to the seeker shown it.
    if (values.rent_zar !== undefined) {
      const was = Number(existing.rent_zar);
      const now = Number(values.rent_zar);
      const limit = was * (1 + ListingService.priceRiseTolerance(risePct) / 100);
      if (now > limit) changed.push({ field: 'rent_zar', label: 'the rent', from: was, to: now });
    }
    for (const [field, label] of Object.entries(ListingService.MATERIAL_FIELDS)) {
      if (!Object.prototype.hasOwnProperty.call(values, field)) continue;
      const text = field === 'address' || field === 'city';
      const same = text
        ? ListingService.#sameText(existing[field], values[field])
        : Number(existing[field] ?? 0) === Number(values[field] ?? 0);
      if (!same) changed.push({ field, label, from: existing[field], to: values[field] });
    }
    return changed;
  }

  /** Retyping `14 klipfontein ROAD` is not a different place — the same reading PropertyService uses. */
  static #sameText(a, b) {
    const fold = (v) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    return fold(a) === fold(b);
  }

  constructor({ db, listings, photos, taxonomy, events, identity, config, availability = null, properties }) {
    this.db = db;
    this.listings = listings;
    this.photos = photos;
    this.taxonomy = taxonomy;
    this.events = events;
    this.identity = identity;
    this.config = config;
    // The calendar's read of a date the landlord is about to publish. Optional so a listing write
    // with no availability layer wired still works.
    this.availability = availability;
    // L4's property select writes a real column, so the save asks the portfolio whether that
    // building is this landlord's — a guessed id must not point a unit at somebody else's address.
    this.properties = properties;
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
   * The unit's own price trail, newest first — §7's "show how every price was worked out", and the
   * evidence §3's struck-through figure is measured against.
   *
   * Read through `get` so the ownership check is the one this service already has: a landlord asking for
   * a listing that is not theirs gets a 404 here rather than an empty timeline that looks like a
   * listing nobody has ever repriced.
   *
   * @returns {Promise<Array<object>>} `listing_price_history` rows
   */
  async rentHistory(landlordId, listingId, { limit = 12 } = {}) {
    const listing = await this.get(landlordId, listingId);
    const rows = await this.listings.rentHistory(listing.id, { limit });
    return { listing, history: rows || [] };
  }

  /**
   * Create or update a listing.
   * @param {string} mode 'draft' (lenient) or 'full' (strict, Save & Continue / PUT)
   * @param {{reason?: string, note?: string}} [price] why the rent is moving, for the history row:
   * `suggestion` with a note naming the suggestion is how §6's "the landlord applied it" is recorded.
   * Everything that does not pass one gets `landlord`, `staff` or `listed` from who is saving.
   * @returns {Promise<{listing: object|null, errors: object, warnings: object, review: object|null, mode: string, requeued: object|null}>}
   * `requeued` says the save moved a live row back into the review queue, with the landlord's own
   * sentence in `message` — the rule is §edits, and an interface must not have to guess why.
   */
  async save(landlordId, payload, { mode = 'draft', listingId = null, actor = null, price = null } = {}) {
    const { values, errors } = Validators.listing(payload, mode);
    await this.taxonomy.assertType(values.type_id, errors);
    if (values.property_id) {
      // `bare` is the existence check that scoping by landlord_id: a building that is not yours is
      // not offered as a choice at all, and naming its id in a body changes nothing.
      const target = await this.properties.bare(landlordId, values.property_id);
      if (!target) errors.property_id = 'Choose one of your own properties, or Unassigned';
    }
    const amenitiesSent = Object.prototype.hasOwnProperty.call(values, 'amenities');
    const amenitySlugs = values.amenities || [];
    delete values.amenities;
    const { ids: amenityIds, unknown } = await this.taxonomy.resolveAmenities(amenitySlugs);
    if (unknown.length) errors.amenities = `Unknown amenity: ${unknown.join(', ')}`;
    if (Object.keys(errors).length) return { listing: null, errors, warnings: {}, review: null, mode };

    const existing = listingId ? await this.get(landlordId, listingId) : null;
    if (!listingId) values.status = 'draft';

    // §edits, the unit's half: a live row whose rent, rooms, bathrooms, sleeps, type, street address
    // or city changed is no longer the place a shortlisted seeker saw. Read from `values`, not from
    // the raw body, so it is exactly the set of columns this save is about to write.
    const material = existing && existing.status === 'live'
      ? ListingService.materialChanges(existing, values, this.config.review?.priceRisePct ?? 20)
      : [];

    // L4's date field, checked against the calendar before anything is written (02-calendar-lanes
    // §3). Two answers, deliberately different: a day one of the unit's own blocks covers is a
    // refusal that writes nothing, and an earlier day on a live unit is a warning that needs a
    // second press because it widens what seekers were promised.
    const guard = listingId && this.availability && values.available_from
      ? await this.availability.checkAdvertisedDate(landlordId, listingId, values.available_from, { status: existing.status })
      : null;
    if (guard && !guard.ok) {
      return { listing: null, errors: { available_from: guard.message }, warnings: {}, review: null, mode };
    }
    const confirmed = (() => {
      const raw = String(payload.confirm_earlier_date ?? '').trim().toLowerCase();
      return !!raw && raw !== '0' && raw !== 'false';
    })();
    if (guard && guard.needs_review && !confirmed) {
      return {
        listing: null,
        errors: {},
        warnings: { available_from: guard.message || ListingService.REQUEUE_WARNING },
        review: { field: 'available_from', message: ListingService.REQUEUE_WARNING },
        mode,
      };
    }

    const saved = await this.db.tx(async (client) => {
      const row = listingId
        ? await this.listings.update(landlordId, listingId, values, client)
        : await this.listings.insert(landlordId, values, client);
      if (!row) throw HttpError.notFound('You have no listing with that id');
      if (amenitiesSent) await this.listings.replaceAmenities(client, row.id, amenityIds);
      // §3's proof, in the same transaction as the price itself. A rent that did not move writes
      // nothing — a history of "R6 500 → R6 500" every time a landlord fixes a typo in the title
      // would bury the two or three rows anyone is actually going to read.
      //
      // It belongs here rather than in the caller because this is the only method that writes
      // `listings.listing.rent_zar`, and the whole value of the history is that a promotion can be
      // measured against it: a second writer that skipped it would quietly make that listing unable
      // ever to show a struck price.
      const was = existing ? Number(existing.rent_zar) : null;
      const now = Number(row.rent_zar);
      if (!existing || was !== now) {
        const reason = price && price.reason ? price.reason
          : (!existing ? 'listed' : (IdentityClient.actsAsStaff(actor, landlordId) ? 'staff' : 'landlord'));
        await this.listings.recordRent(row.id, {
          fromRent: existing ? was : null,
          rent: now,
          reason,
          note: (price && price.note) || '',
          by: actor && actor.id ? actor.id : null,
        }, client);
      }
      return row;
    });
    // One transition per save, whatever the cause, because `requeue` reads `from: ['live']` and a
    // second call on the row it just moved would fail. Both reasons are named in the history line
    // staff read; the landlord gets the plainer sentence.
    const causes = [];
    const dateMoved = !!(guard && guard.needs_review && confirmed);
    if (dateMoved) causes.push('Advertised date moved earlier');
    if (material.length) {
      causes.push(`Material change: ${material.map((m) => `${m.field} ${m.field === 'rent_zar' ? `R${m.from}` : m.from} → ${m.field === 'rent_zar' ? `R${m.to}` : m.to}`).join(', ')}`);
    }
    let requeued = null;
    if (causes.length) {
      const moved = await this.#transition(landlordId, saved.id, 'requeue', { actor, reason: causes.join(' · ') });
      // Every cause is named in the landlord's sentence as well as in staff's history line. A save
      // that went back for two reasons and explains only one reads as a bug to the person who
      // pressed Save once.
      const named = material.map((m) => m.label);
      if (dateMoved) named.push('the earlier advertised date');
      requeued = {
        from: moved.from,
        to: moved.listing.status,
        reason: causes.join(' · '),
        fields: named,
        message: !material.length
          ? 'Saved — the earlier date you promised is back with AccoFinder for review. Seekers stop seeing it until staff approve it.'
          : `Saved — but ${named.join(' and ')} changed on a live listing, so it goes back to AccoFinder for review. Seekers stop seeing it until staff approve it.`,
      };
    }
    Logger.info(`listing ${mode} saved id=${saved.id} landlord=${landlordId}${requeued ? ` requeued=${requeued.to}` : ''}`);
    return { listing: await this.get(landlordId, saved.id), errors: {}, warnings: {}, review: null, mode, requeued };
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
    // Whose listing is this to the person pressing the button? `me` on the host desk is the owner and publishes
    // (§5's "it is their accommodation and their call"); the §8.3 internal caller is the back office preparing a
    // member's row and queues it. Asked of the grant plus the id, not of the role word, so a member who both
    // hosts and works the console still publishes their own flat themselves (#59).
    const byStaff = IdentityClient.actsAsStaff(actor, landlordId);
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
   * A building's public identity changed underneath its units (L3, 03-rules §edits). A live unit is
   * what a seeker shortlisted at *this* address, so it cannot stay live on the strength of an
   * address that no longer describes it: each one goes back to `submitted` through the same
   * transition L4's confirmed earlier date uses, which writes the status_history row and the
   * platform event with the reason in the line. Nothing is copied here.
   */
  async requeueForPropertyChange(landlordId, listingId, { actor = null, reason, client = null }) {
    return this.#transition(landlordId, listingId, 'requeue', { actor, reason, client });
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

  async #transition(landlordId, listingId, action, { actor = null, reason = null, client = null } = {}) {
    const spec = ListingService.TRANSITIONS[action];
    if (!spec) throw HttpError.badRequest(`Unknown listing action ${action}`);
    const takenDownBy = action === 'takedown' ? (actor?.id ?? null) : null;
    // `client ? step(client) : this.db.tx(step)` is the repository's own rule for a caller that is
    // already inside a transaction (a material property edit moves its units in the same breath).
    const step = async (client) => {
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
    };
    const result = client ? await step(client) : await this.db.tx(step);
    Logger.info(`listing ${listingId} ${result.from} -> ${spec.to} by ${actor?.id ?? '?'}`);
    return {
      // A caller that passed its own client is still inside an uncommitted transaction, and a fresh
      // read here would run on a second connection and see the row as it was before this write.
      // `done.listing` is the row as this very statement returned it.
      listing: client ? result.listing : await this.get(landlordId, listingId),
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
      // The building this unit belongs to. Read from the same row the write path uses, so a client
      // that moves a unit between buildings (L4, or the app's unit screen) can see where it is now.
      property_id: listing.property_id === null || listing.property_id === undefined ? null : String(listing.property_id),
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
