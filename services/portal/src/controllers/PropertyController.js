'use strict';
const { Controller } = require('./Controller');
const { Http } = require('../core/Http');
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');
const { PropertyService } = require('../services/PropertyService');

/**
 * The landlord portfolio (L1's property list, L2, L3's form, and the JSON both pages and the app
 * read).
 *
 * Reads are cheap and everywhere; the writes are the two this service owns: a building row, and the
 * join column that parents a unit. A material edit to that building is the one case where a property
 * write moves a listing, and `PropertyService.update` does it through ListingService so the status
 * history and the platform event are written by the path that owns them. Ownership failures are 404s,
 * never 403s — a property that is not yours does not exist as far as this service is concerned
 * (2-screens/02 §L2).
 */
class PropertyController extends Controller {
  /** GET /properties — the portfolio list, the stat strip and the ungrouped units picker. */
  async index(req, res) {
    const me = this.user(req);
    const overview = await this.propertyService.overview(me.id);
    res.render('properties', {
      title: 'Properties',
      heading: 'Properties',
      ...overview,
      active: 'properties',
    });
  }

  /** GET /properties/new — L3: one card, five required-ish fields, no wizard (2-screens/02 §L3). */
  async form(req, res) {
    const me = this.user(req);
    const overview = await this.propertyService.overview(me.id);
    res.render('property-form', {
      title: 'New property',
      heading: 'Add a property',
      property: null,
      values: { kind: 'house', name: '', address: '', suburb: '', city: '', postal_code: '', notes: '' },
      errors: {},
      cities: PropertyController.#cities(overview.options),
      kinds: Validators.PROPERTY_KINDS,
      formAction: '/properties',
      active: 'properties',
    });
  }

  /** GET /properties/:id/edit — the same card with the stored row in it. */
  async editForm(req, res) {
    const me = this.user(req);
    const propertyId = Controller.requireId(req.params.id);
    const property = await this.propertyService.find(me.id, propertyId);
    const overview = await this.propertyService.overview(me.id);
    res.render('property-form', {
      title: `Edit ${property.name}`,
      heading: `Edit ${property.name}`,
      property,
      values: property,
      errors: {},
      cities: PropertyController.#cities(overview.options),
      kinds: Validators.PROPERTY_KINDS,
      formAction: `/properties/${property.id}/save`,
      active: 'properties',
    });
  }

  /** GET /properties/:id — L2: one building, its units, each unit's next free day, the shared gallery. */
  async show(req, res) {
    const me = this.user(req);
    const propertyId = Controller.requireId(req.params.id);
    const { property, units } = await this.propertyService.show(me.id, propertyId);
    // L2's own band (2-screens/02 §L2, 3-states/01 §L2): the yard, gate and laundry that belong to
    // the address rather than to any one unit. Read with the page rather than fetched afterwards,
    // so the count and the thumbnails a landlord sees are the ones the block will post to.
    const photos = await this.propertyPhotoService.listForProperty(me.id, propertyId);
    const limit = this.config.uploads.maxPerListing;
    res.render('property', {
      title: property.name,
      property,
      units,
      photos,
      maxPhotos: limit,
      remaining: Math.max(0, limit - photos.length),
      active: 'properties',
    });
  }

  /** GET /api/properties — 2-screens/02 §L1: {properties:[…],unassigned:n} plus the strip totals. */
  async apiIndex(req, res) {
    const me = this.user(req);
    const o = await this.propertyService.overview(me.id);
    Http.ok(res, {
      properties: o.properties.map((p) => PropertyService.toApiProperty(p)),
      unassigned: o.unassigned.map((u) => PropertyService.toApiUnit(u)),
      totals: o.totals,
      waiting: o.waiting,
      stale: o.stale,
    });
  }

  /** GET /api/properties/:id — one property with its units and their derived dates. */
  async apiShow(req, res) {
    const me = this.user(req);
    const propertyId = Controller.requireId(req.params.id);
    const { property, units } = await this.propertyService.show(me.id, propertyId);
    Http.ok(res, {
      property: PropertyService.toApiProperty(property),
      units: units.map((u) => PropertyService.toApiUnit(u)),
    });
  }

  /**
   * POST /listings/:id/property + PUT /api/listings/:id/property {property_id} — group a unit, or
   * pass an empty value to move it back out. The landlord picks the building; nothing is guessed
   * from an address string (4-build-plan.md P1).
   */
  async setParent(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const raw = req.body.property_id ?? req.body.property ?? null;
    const propertyId = PropertyController.#parentId(raw);
    try {
      const row = await this.propertyService.setParent(me.id, listingId, propertyId);
      return this.done(req, res, {
        message: propertyId === null
          ? `“${row.title}” is no longer grouped under a property.`
          : `“${row.title}” is now part of your property.`,
        json: { listing: { id: String(row.id), title: row.title, status: row.status, property_id: row.property_id ? String(row.property_id) : null } },
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: '/properties' });
    }
  }

  /** '' | 'none' | '0' | null mean "no property"; anything else must be a positive integer. */
  static #parentId(raw) {
    const id = Validators.propertyRef(raw);
    if (id === undefined) throw HttpError.badRequest('Expected a numeric property id');
    return id;
  }

  /**
   * POST /properties + POST /api/properties — L3's Save on a new building.
   *
   * `Save` lands on L2 rather than back on the empty form: the building exists now, and the page
   * that shows it is where the landlord's attention belongs. `Save and add the first unit` goes one
   * step further and opens L4 already parented (`?property_id=`), which is the whole point of the
   * button: the landlord should never have to find the building again in a select.
   */
  async create(req, res) {
    const me = this.user(req);
    const { values, errors } = Validators.property(req.body);
    if (Object.keys(errors).length) return this.#invalid(req, res, errors, values, null);
    const firstUnit = String(req.body.action || '').toLowerCase() === 'unit';
    try {
      const property = await this.propertyService.create(me.id, values, { actor: me });
      return this.done(req, res, {
        status: 201,
        message: firstUnit
          ? `“${property.name}” is saved. Now the first unit in it — the building is already picked for you.`
          : `“${property.name}” is saved. Add a unit to it whenever you are ready.`,
        redirect: firstUnit ? `/listings/new?property_id=${property.id}` : `/properties/${property.id}`,
        json: { property: PropertyService.toApiProperty(property) },
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: '/properties/new' });
    }
  }

  /**
   * POST /properties/:id/save + PUT /api/properties/:id — L3's Save on an existing building. When
   * the address or the city moved, the message says how many live units went back for review,
   * because that is the part a landlord needs to know happened to their listings.
   */
  async update(req, res) {
    const me = this.user(req);
    const propertyId = Controller.requireId(req.params.id);
    const stored = await this.propertyService.find(me.id, propertyId);
    const { values, errors } = Validators.property(req.body);
    if (Object.keys(errors).length) return this.#invalid(req, res, errors, values, stored);
    try {
      const { property, requeued } = await this.propertyService.update(me.id, propertyId, values, { actor: me });
      return this.done(req, res, {
        // One sentence, read by the browser's flash strip and by the JSON body alike. The count is
        // in it because a material edit moves live listings, and a landlord has to hear that part.
        message: requeued.length
          ? `Saved. The address or city changed, so ${requeued.length} live unit${requeued.length === 1 ? '' : 's'} `
            + `${requeued.length === 1 ? 'is' : 'are'} back with AccoFinder for review: ${requeued.map((u) => `“${u.title}”`).join(', ')}.`
          : `“${property.name}” is saved.`,
        redirect: `/properties/${property.id}`,
        json: { property: PropertyService.toApiProperty(property), requeued },
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/properties/${propertyId}/edit` });
    }
  }

  /**
   * POST /properties/:id/delete + DELETE /api/properties/:id. Refused with 409 `property_not_empty`
   * while any unit points here — the join column is ON DELETE SET NULL, so the units would survive
   * and silently lose their building.
   */
  async remove(req, res) {
    const me = this.user(req);
    const propertyId = Controller.requireId(req.params.id);
    try {
      const gone = await this.propertyService.remove(me.id, propertyId);
      const released = Number(gone.photos_removed || 0);
      return this.done(req, res, {
        // The gallery is part of what the landlord loses, so the page names it: a delete that quietly
        // took two pictures with it would otherwise read as a missing feature.
        message: released
          ? `“${gone.name}” is deleted, and its ${released} shared photo${released === 1 ? '' : 's'} with it.`
          : `“${gone.name}” is deleted.`,
        redirect: '/properties',
        json: { deleted: gone.id, photos_removed: released },
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/properties/${propertyId}` });
    }
  }

  /**
   * POST /properties/geocode, POST /properties/:id/geocode, POST /api/properties/geocode — L3's
   * `Use this address`.
   *
   * It writes nothing. The coordinates come back into the card's own pin fields and the ordinary
   * Save stores them, which is what makes the failure path cheap: a lookup that finds nothing, times
   * out, or is not configured leaves the pin exactly as it was and says which of those happened
   * (3-states/01 §Error — geocode). An existing building's stored pin is therefore never cleared by a
   * failed lookup — only the two posted hidden fields can change it, and they are re-rendered as-is.
   *
   * Only the address half of `Validators.property` is enforced here. A name is required to save a
   * building but not to find one on a map, and refusing the lookup for a blank name field would be
   * this handler inventing a rule the save already owns.
   */
  async geocode(req, res) {
    const me = this.user(req);
    const propertyId = req.params.id ? Controller.requireId(req.params.id) : null;
    // Read through the session, never from the body: a guessed id here is a 404, not somebody
    // else's address book.
    const stored = propertyId === null ? null : await this.propertyService.find(me.id, propertyId);

    const { values, errors } = Validators.property(req.body);
    const addressErrors = {};
    for (const field of ['address', 'suburb', 'city', 'postal_code']) {
      if (errors[field]) addressErrors[field] = errors[field];
    }
    if (Object.keys(addressErrors).length) return this.#invalid(req, res, addressErrors, values, stored);

    const outcome = await this.geocoder.locate(values);
    if (this.wantsJson(req)) {
      return Http.ok(res, {
        placed: outcome.placed,
        lat: outcome.placed ? outcome.lat : null,
        lng: outcome.placed ? outcome.lng : null,
        label: outcome.label || null,
        reason: outcome.reason || null,
        message: outcome.message,
      });
    }

    const shown = outcome.placed ? { ...values, lat: outcome.lat, lng: outcome.lng } : values;
    return this.#card(req, res, {
      property: stored,
      values: shown,
      errors: {},
      heading: stored ? `Edit ${stored.name}` : 'Add a property',
      pinNote: { text: outcome.message, ok: outcome.placed },
    });
  }

  /**
   * GET /api/addresses/search?q= — the address box's typeahead (L3).
   *
   * The landlord's browser asks this service, never a vendor: the internal token and the Mapbox
   * key stay on this side, and a page can only ever spend the lookups the map service allows.
   * An empty list is a real answer ("no such street"); only a map service that is not answering
   * is a 502 — and the "Use this address" button below still works, because that path falls back.
   */
  async addressSearch(req, res) {
    const term = String(req.query.q || '').trim();
    if (term.length < 3) throw HttpError.unprocessable('Type at least three letters of a street, suburb or city.');
    const places = await this.maps.places(term.slice(0, 120));
    if (!places) throw HttpError.upstream('The map service is not answering, so no places could be listed. "Use this address" still works.');
    return Http.ok(res, { places: places.slice(0, 6).map(PropertyController.#place).filter(Boolean) });
  }

  /** A vendor display_name is not paste-proof: clamp it before a page prints it. */
  static #place(place) {
    const lat = Number(place.lat);
    const lng = Number(place.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    return {
      label: String(place.label || '').slice(0, 160),
      kind: String(place.kind || '').slice(0, 40),
      lat,
      lng,
    };
  }

  /** Field errors back to the card (.cf-form-error per field) or a 422 that names each field. */
  async #invalid(req, res, errors, values, property) {
    if (this.wantsJson(req)) {
      throw HttpError.validation(errors, 'Property could not be saved');
    }
    return this.#card(req, res, {
      property,
      values,
      errors,
      status: 422,
      heading: property ? `Edit ${property.name}` : 'Add a property',
      flashError: 'Property could not be saved',
    });
  }

  /**
   * L3's card, rendered from whatever the landlord just typed. One place builds its locals — the
   * refused save and `Use this address` both show the same card with the same fields back in it, and
   * a second copy of that list is how the two would drift.
   */
  async #card(req, res, { property = null, values, errors = {}, status = 200, heading = null, flashError = null, pinNote = null }) {
    const overview = await this.propertyService.overview(this.user(req).id);
    const locals = {
      title: property ? 'Edit property' : 'New property',
      heading: heading || (property ? `Edit ${property.name}` : 'Add a property'),
      property,
      values,
      errors,
      cities: PropertyController.#cities(overview.options),
      kinds: Validators.PROPERTY_KINDS,
      formAction: property ? `/properties/${property.id}/save` : '/properties',
      active: 'properties',
    };
    if (flashError) locals.flashError = flashError;
    // The pin answer belongs on the card, not in a flash cookie: this render is the page that shows
    // it, and req.flash() written before a res.render only surfaces on the landlord's next page.
    if (pinNote) locals.pinNote = pinNote;
    // L3's own map. Only a `pk.` public token reaches the page, and only the coordinates the
    // landlord already typed are used to place the camera — nothing of a seeker's is here.
    locals.map = {
      token: this.config.mapbox.forBrowser ? this.config.mapbox.accessToken : '',
      style: this.config.mapbox.style,
      lat: Number(values && values.lat),
      lng: Number(values && values.lng),
    };
    locals.scripts = ['property-map.js'];
    if (status !== 200) return res.status(status).render('property-form', locals);
    return res.render('property-form', locals);
  }

  /** L3's City is free text with the landlord's own cities offered (2-screens/02 §L3). */
  static #cities(options) {
    return [...new Set(options.map((o) => o.city).filter(Boolean))];
  }
}

module.exports = { PropertyController };
