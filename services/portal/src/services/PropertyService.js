'use strict';
const { HttpError } = require('../core/HttpError');
const { Logger } = require('../core/Logger');
const { Validators } = require('../core/Validators');
const { AvailabilityService } = require('./AvailabilityService');

/**
 * The landlord's portfolio. Reads come from listings.property and listings.property_rollup through
 * PropertyRepository, and the calendar numbers from AvailabilityService — nothing here recomputes
 * either, which is the point of splitting them: L1, L2 and the app's M1 all see the same figures
 * because they ask the same two objects.
 *
 * It writes buildings (L3) and the join column that parents a unit. It writes no listing row and
 * owns no status transition of its own: when a material property edit pulls a live unit back to
 * `submitted`, that move goes through ListingService, because the history line and the platform
 * event belong to the listing's lifecycle, not to this table (03-rules §edits).
 */
class PropertyService {
  constructor({ properties, availability, photos = null, propertyPhotos = null, db = null, listingService = null }) {
    this.properties = properties;
    this.availability = availability;
    // Only to turn a stored cover path into the URL a page can actually load, and to release the
    // bytes a deleted building used to hold.
    this.photos = photos;
    // listings.property_photo, read the way PhotoRepository is read: paths, before the cascade takes
    // them with the building.
    this.propertyPhotos = propertyPhotos;
    // The one connection a material edit needs its two writes on: the building row and every live
    // unit it pulls back for review either all happen or none do.
    this.db = db;
    this.listingService = listingService;
  }

  /** L1: every property with its roll-up, plus the next-free dates its units add up to. */
  async overview(landlordId) {
    const [properties, allUnits, options] = await Promise.all([
      this.properties.list(landlordId),
      this.properties.allUnits(landlordId),
      this.properties.options(landlordId),
    ]);
    const today = AvailabilityService.today();
    const dated = await this.availability.datesForUnits(landlordId, allUnits);
    const units = allUnits.map((u) => this.#decorate(u, dated));
    const ofProperty = (propertyId) => units.filter((u) => String(u.property_id) === String(propertyId));
    const unassigned = units.filter((u) => u.property_id === null);

    return {
      properties: properties.map((p) => this.#withCalendar(p, ofProperty(p.id))),
      // The units a landlord has not grouped yet, with the picker they are grouped from. Nothing is
      // guessed from an address string (4-build-plan.md P1).
      unassigned,
      options,
      // Counted from the rows this page already lists, so a tile and the rows under it cannot
      // disagree. Per-property numbers stay on listings.property_rollup (02-data-model.md §4).
      totals: {
        properties: properties.length,
        units: units.length,
        live: units.filter((u) => u.status === 'live').length,
        grouped: units.length - unassigned.length,
      },
      waiting: units.reduce((n, u) => n + Number(u.applicants_waiting || 0), 0),
      stale: units.filter((u) => u.stale_from).length,
      // L1's attention band: a live unit still promising a day that has gone by. Distinct from
      // `stale`, which is a promise a block is standing in — the calendar's, not the landlord's.
      past_advertised: units.filter((u) => u.status === 'live' && u.available_from && u.available_from < today).length,
    };
  }

  /**
   * L3's card for one building: the stored row with its roll-up counts, and no calendar read. L2
   * needs each unit's next free day; the edit form needs what is in the column.
   * @throws {HttpError} 404 when the row is not this landlord's
   */
  async find(landlordId, propertyId) {
    const property = await this.properties.find(landlordId, propertyId);
    if (!property) throw HttpError.notFound('You have no property with that id');
    return property;
  }

  /** L2: one property and its units with their calendar state. */
  async show(landlordId, propertyId) {
    const property = await this.find(landlordId, propertyId);
    const units = await this.properties.units(landlordId, propertyId);
    const dated = await this.availability.datesForUnits(landlordId, units);
    const decorated = units.map((u) => this.#decorate(u, dated));
    return {
      property: this.#withCalendar(property, decorated),
      units: decorated,
    };
  }

  /**
   * L4's property block: the landlord's own buildings, each carrying the address, city and pin a
   * unit inherits from it. Deliberately not `overview()` — the unit editor names a building, it does
   * not need every roll-up and calendar number in the portfolio.
   */
  async selectOptions(landlordId) {
    return this.properties.options(landlordId);
  }

  async setParent(landlordId, listingId, propertyId) {
    if (propertyId !== null) {
      const target = await this.properties.bare(landlordId, propertyId);
      if (!target) throw HttpError.notFound('You have no property with that id');
    }
    const row = await this.properties.setParent(landlordId, listingId, propertyId);
    if (!row) throw HttpError.notFound('You have no listing with that id');
    return row;
  }

  /**
   * L3's Save on a new building. `landlord_id` is the session's, never a body field, so a crafted
   * form cannot hand a property to somebody else; the address floor and the kind list already ran in
   * Validators.property. The row is re-read through `find` so what comes back has the roll-up's
   * zero counts and the same shape every other property read has.
   */
  async create(landlordId, values, { actor = null } = {}) {
    const created = await this.properties.create(landlordId, values);
    if (!created) throw HttpError.badRequest('The property could not be created');
    Logger.info(`property created id=${created.id} landlord=${landlordId} by=${actor?.id ?? '?'}`);
    return this.properties.find(landlordId, created.id);
  }

  /**
   * L3's Save on an existing building, with 03-rules §edits' material-change gate: a street address
   * or city that is not what it was is a change to the public identity every unit under this row
   * inherits, so each **live** unit goes back to `submitted` for review in the same transaction as
   * the edit itself. A draft and a deactivated unit are untouched — neither is a promise a seeker is
   * reading right now.
   *
   * The unit's own `address`/`city` columns are deliberately **not** rewritten from the property:
   * six units at one address are six rows a landlord edits individually, and the platform's answer
   * to a stale public identity is re-review, not a silent bulk write. L4 shows what the building
   * says next to what the unit says, which is where the landlord fixes the units they want to.
   *
   * @returns {{property: object, requeued: Array<{id: string, title: string}>}}
   */
  async update(landlordId, propertyId, values, { actor = null } = {}) {
    const saved = await this.db.tx(async (client) => {
      const stored = await this.properties.find(landlordId, propertyId, client);
      if (!stored) throw HttpError.notFound('You have no property with that id');

      const changed = PropertyService.identityChanged(stored, values);
      const row = await this.properties.update(landlordId, propertyId, values, client);
      if (!row) throw HttpError.notFound('You have no property with that id');

      const requeued = [];
      if (changed.length) {
        const reason = `The property’s ${changed.join(' and ')} changed`;
        for (const listingId of await this.properties.liveUnitIds(landlordId, propertyId, client)) {
          const moved = await this.listingService.requeueForPropertyChange(landlordId, listingId, { actor, reason, client });
          requeued.push({ id: String(moved.listing.id), title: moved.listing.title });
        }
      }
      return { id: row.id, requeued };
    });

    if (saved.requeued.length) {
      Logger.info(`property ${propertyId} identity changed: ${saved.requeued.length} live unit(s) requeued landlord=${landlordId}`);
    }
    const property = await this.properties.find(landlordId, saved.id);
    return { property, requeued: saved.requeued };
  }

  /**
   * L2's Delete. Refused while any unit still points here (02-data-model §2): the column is
   * `ON DELETE SET NULL`, so a cascade-free delete would leave six live listings silently
   * ungrouped rather than deleted — which is a portfolio change nobody asked for. The count is read
   * from the units, not the roll-up, because the roll-up is a snapshot of a moment.
   */
  async remove(landlordId, propertyId) {
    const stored = await this.properties.find(landlordId, propertyId);
    if (!stored) throw HttpError.notFound('You have no property with that id');
    const units = await this.properties.unitCount(landlordId, propertyId);
    if (units > 0) {
      throw new HttpError(409, 'property_not_empty',
        `“${stored.name}” still has ${units} unit${units === 1 ? '' : 's'} in it. Move them to another property or delete them first, and this delete will work.`,
        { units });
    }
    // Read the shared gallery first: listings.property_photo cascades away with the row, and a
    // database cannot reach a blob store. The bytes are released after the delete succeeded, in the
    // order PhotoService keeps — row first, object second — so a failed unlink leaves a file nobody
    // reads rather than a picture whose row is gone.
    const gallery = this.propertyPhotos ? await this.propertyPhotos.listForProperty(landlordId, propertyId) : [];
    await this.properties.remove(landlordId, propertyId);
    for (const photo of gallery) {
      if (this.photos && this.photos.remove) await this.photos.remove(photo.path).catch(() => false);
    }
    Logger.info(`property deleted id=${propertyId} landlord=${landlordId}${gallery.length ? ` · ${gallery.length} shared photo(s) released` : ''}`);
    return { id: String(propertyId), name: stored.name, photos_removed: gallery.length };
  }

  /**
   * The two columns that are a building's public identity to a seeker (03-rules §edits), named the
   * way a status_history line has to name them. Compared the way the search index reads them —
   * trimmed, single-spaced, case aside — so retyping the same address without the full stop is not
   * an identity change and does not pull six live units into a review queue.
   *
   * @returns {string[]} empty when nothing material moved
   */
  static identityChanged(stored, values) {
    const same = (a, b) => String(a ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
      === String(b ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
    const labels = [];
    if (!same(stored.address, values.address)) labels.push('street address');
    if (!same(stored.city, values.city)) labels.push('city');
    return labels;
  }

  /**
   * A building's calendar figures, derived from the units we already have dated. L1's row, L2's
   * header and the app's M1 all read these fields, so the derivation lives here once — a property's
   * `next_free` on one screen cannot disagree with the same property on another.
   */
  #withCalendar(property, ownUnits) {
    const nextDates = ownUnits.map((u) => u.next_free).filter(Boolean).sort();
    return {
      ...property,
      units_total: Number(property.units),
      vacant_30: ownUnits.filter((u) => u.availability && u.availability.vacant_30).length,
      blocked: ownUnits.filter((u) => u.availability && u.availability.blocked_today).length,
      next_free: nextDates[0] || null,
      stale_units: ownUnits.filter((u) => u.stale_from).length,
    };
  }

  #decorate(unit, dated) {
    const state = dated.get(String(unit.id)) || null;
    return {
      ...unit,
      available_from: Validators.dateOnly(unit.available_from),
      cover_url: unit.cover_path && this.photos ? this.photos.publicUrl(unit.cover_path) : null,
      next_free: state ? state.next_free : null,
      stale_from: state ? state.stale_from : null,
      availability: state,
    };
  }

  /**
   * JSON shape for L1's row and L2's header. Ids are strings (BIGINT through pg) and every DATE is
   * the `YYYY-MM-DD` the page already shows — never a Date, whose UTC form is the day before in
   * this country. `listings.property_rollup` supplies units/live/drafts, so nothing is recounted
   * here.
   */
  static toApiProperty(row) {
    return {
      id: String(row.id),
      name: row.name,
      address: row.address,
      suburb: row.suburb || '',
      city: row.city,
      postal_code: row.postal_code || '',
      kind: row.kind,
      notes: row.notes || '',
      lat: row.lat === null || row.lat === undefined ? null : Number(row.lat),
      lng: row.lng === null || row.lng === undefined ? null : Number(row.lng),
      units: Number(row.units_total !== undefined ? row.units_total : row.units),
      live: Number(row.live || 0),
      drafts: Number(row.drafts || 0),
      deactivated: Number(row.deactivated || 0),
      vacant_30: Number(row.vacant_30 || 0),
      blocked: Number(row.blocked || 0),
      next_free: row.next_free || null,
      applicants_waiting: Number(row.applicants_waiting || 0),
      earliest_available: Validators.dateOnly(row.earliest_available) || null,
    };
  }

  /** L2's unit row and the app's M2 list: identity, money, status pill, derived availability. */
  static toApiUnit(unit) {
    return {
      id: String(unit.id),
      property_id: unit.property_id ? String(unit.property_id) : null,
      property_name: unit.property_name || null,
      title: unit.title,
      status: unit.status,
      city: unit.city,
      address: unit.address,
      type_name: unit.type_name || null,
      rent_zar: Number(unit.rent_zar),
      period: unit.period,
      available_from: unit.available_from,
      next_free: unit.next_free || null,
      stale_from: unit.stale_from || null,
      blocked_today: !!(unit.availability && unit.availability.blocked_today),
      vacant_30: !!(unit.availability && unit.availability.vacant_30),
      applicants_waiting: Number(unit.applicants_waiting || 0),
      cover_url: unit.cover_url || null,
    };
  }
}

module.exports = { PropertyService };
