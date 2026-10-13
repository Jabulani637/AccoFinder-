'use strict';

/**
 * Input validation (framework layer, no SQL, no HTTP).
 * `draft` mode is forgiving — a landlord may park a half-finished listing.
 * `full` mode is the strict shape used by Save & Continue, PUT /api/listings and Submit.
 * Returns { values, errors } where `values` is DB-ready and `errors` maps field -> message
 * (rendered as .cf-form-error in the form, or as error.details in JSON).
 */
class Validators {
  static PERIODS = ['week', 'month', 'year'];
  static DECISIONS = ['accept', 'decline'];
  static MODES = ['draft', 'full'];
  /** The notify engine's channel vocabulary (CONTRACTS §4 services/notify). */
  static APPROVAL_CHANNELS = ['inapp', 'email', 'sms'];
  /** The seven `listings.property.kind` values — mirrors the CHECK constraint in schema.sql. */
  static PROPERTY_KINDS = ['house', 'block_of_flats', 'townhouse', 'student_accommodation',
    'backyard_room', 'guesthouse', 'commercial'];
  /** The four `listings.listing_block.reason` values, shared with AvailabilityService.REASONS. */
  static BLOCK_REASONS = ['occupied', 'renovation', 'owner_use', 'manual'];

  static LIMITS = {
    title: { min: 8, max: 120 },
    description: { min: 40, max: 5000 },
    address: { min: 6, max: 300 },
    city: { min: 2, max: 80 },
    rooms: { min: 0, max: 30 },
    bathrooms: { min: 0, max: 20 },
    capacity: { min: 1, max: 20 },
    areaSqm: { min: 1, max: 20000 },
    rent: { min: 1, max: 10_000_000 },
    deposit: { min: 0, max: 10_000_000 },
    lease: { min: 1, max: 120 },
    note: { max: 1000 },
    /** The engine caps a notification body at 2000; a letter must fit well inside that. */
    letter: { max: 1600 },
    /** L3 — a building, not a listing (landlord design package, 2-screens/02 §L3). */
    propertyName: { max: 60 },
    suburb: { max: 80 },
    notes: { max: 500 },
    /** L5 block popover note (3-states/02 §"note textarea ≤ 200"). */
    blockNote: { max: 200 },
  };

  static #text(value) {
    return typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : (value == null ? '' : String(value).trim());
  }

  static #int(value) {
    if (value === '' || value === null || value === undefined) return null;
    const n = Number(value);
    return Number.isFinite(n) ? Math.trunc(n) : undefined;
  }

  static #num(value) {
    if (value === '' || value === null || value === undefined) return null;
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : undefined;
  }

  static #date(value) {
    const text = Validators.#text(value);
    if (!text) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return undefined;
    const parsed = new Date(`${text}T00:00:00Z`);
    return Number.isNaN(parsed.getTime()) ? undefined : text;
  }

  /**
   * A stored DATE as a date input (and a letter) wants it: `YYYY-MM-DD`, or ''.
   * pg returns a DATE as a Date at local midnight, whose UTC form is the day before in
   * South Africa, so a Date is read back through its local fields rather than toISOString.
   */
  static dateOnly(value) {
    if (!value) return '';
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) return '';
      const pad = (n) => String(n).padStart(2, '0');
      return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
    }
    const head = String(value).slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(head) ? head : Validators.#text(value);
  }

  /**
   * A property reference from a form or a JSON body. `''` / `'none'` / `'0'` / null all mean "no
   * building yet" — the value an `Unassigned` option posts — and anything that is not a positive
   * integer is `undefined` so the caller can refuse it. One rule, because L4's select and the app's
   * grouping action send the same field and must not disagree about what blank means.
   * @returns {number|null|undefined}
   */
  static propertyRef(value) {
    const text = Validators.#text(value).toLowerCase();
    if (!text || text === 'none' || text === '0') return null;
    const n = Number(text);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  }

  static #range(errors, field, value, { min, max }, label) {
    if (value === null || value === undefined) return;
    if (min !== undefined && value < min) errors[field] = `${label} must be at least ${min}`;
    if (max !== undefined && value > max) errors[field] = `${label} must be ${max} or less`;
  }

  /**
   * @param {object} payload raw body (form fields or JSON)
   * @param {'draft'|'full'} mode
   * @returns {{values: object, errors: object, mode: string}}
   */
  static listing(payload = {}, mode = 'draft') {
    const useMode = Validators.MODES.includes(mode) ? mode : 'draft';
    const L = Validators.LIMITS;
    const errors = {};
    const values = {};
    const src = payload.listing && typeof payload.listing === 'object' ? payload.listing : payload;

    const title = Validators.#text(src.title);
    values.title = title.slice(0, L.title.max + 40);
    if (!title) errors.title = 'A title is required';
    else if (title.length > L.title.max) errors.title = `Title must be ${L.title.max} characters or fewer`;
    else if (useMode === 'full' && title.length < L.title.min) errors.title = `Title must be at least ${L.title.min} characters`;

    const description = Validators.#text(src.description);
    values.description = description.slice(0, L.description.max);
    if (description.length > L.description.max) errors.description = `Description must be ${L.description.max} characters or fewer`;
    else if (useMode === 'full' && description.length < L.description.min) errors.description = `Describe the place in at least ${L.description.min} characters`;

    const address = Validators.#text(src.address);
    values.address = address.slice(0, L.address.max);
    if (address.length > L.address.max) errors.address = `Address must be ${L.address.max} characters or fewer`;
    else if (useMode === 'full' && address.length < L.address.min) errors.address = 'Street address is required';

    const city = Validators.#text(src.city);
    values.city = city.slice(0, L.city.max);
    if (city.length > L.city.max) errors.city = `City must be ${L.city.max} characters or fewer`;
    else if (useMode === 'full' && !city) errors.city = 'City is required';

    // The building this unit belongs to (L4's property select). Sent as a key at all is the only
    // thing that touches the column, so a JSON PUT that says nothing about the property cannot
    // silently un-group a unit that has one.
    if (Object.prototype.hasOwnProperty.call(src, 'property_id')
      || Object.prototype.hasOwnProperty.call(src, 'propertyId')) {
      const propertyId = Validators.propertyRef(src.property_id ?? src.propertyId);
      if (propertyId === undefined) errors.property_id = 'Choose one of your own properties, or Unassigned';
      else values.property_id = propertyId;
    }

    const typeId = Validators.#int(src.type_id ?? src.typeId);
    if (typeId === undefined) errors.type_id = 'Choose a listing category and type';
    else values.type_id = typeId === null ? null : typeId;
    if (useMode === 'full' && !values.type_id) errors.type_id = 'Choose the property type';

    const intFields = [
      ['rooms', 'Rooms', L.rooms],
      ['bathrooms', 'Bathrooms', L.bathrooms],
      ['capacity', 'Capacity', L.capacity],
      ['min_lease_months', 'Minimum lease', L.lease],
    ];
    for (const [field, label, range] of intFields) {
      const n = Validators.#int(src[field]);
      if (n === undefined) errors[field] = `${label} must be a whole number`;
      else if (n !== null) {
        values[field] = n;
        Validators.#range(errors, field, n, range, label);
      }
    }
    if (useMode === 'full') {
      for (const [field, label] of [['rooms', 'Rooms'], ['bathrooms', 'Bathrooms'], ['capacity', 'Capacity']]) {
        if (values[field] === undefined) errors[field] = `${label} is required`;
      }
    }

    const area = Validators.#num(src.area_sqm ?? src.areaSqm);
    if (area === undefined) errors.area_sqm = 'Floor area must be a number';
    else if (area !== null) {
      values.area_sqm = area;
      Validators.#range(errors, 'area_sqm', area, L.areaSqm, 'Floor area');
    }

    const rent = Validators.#num(src.rent_zar ?? src.rentZar);
    if (rent === undefined) errors.rent_zar = 'Rent must be a number';
    else if (rent === null) {
      if (useMode === 'full') errors.rent_zar = 'Rent is required';
    } else if (rent < 0) errors.rent_zar = 'Rent cannot be negative';
    else if (rent > L.rent.max) errors.rent_zar = `Rent must be R${L.rent.max} or less`;
    else {
      values.rent_zar = rent;
      if (useMode === 'full' && rent < L.rent.min) errors.rent_zar = `Rent must be at least R${L.rent.min}`;
    }

    const deposit = Validators.#num(src.deposit_zar ?? src.depositZar);
    if (deposit === undefined) errors.deposit_zar = 'Deposit must be a number';
    else if (deposit !== null) {
      values.deposit_zar = deposit;
      Validators.#range(errors, 'deposit_zar', deposit, L.deposit, 'Deposit');
    }

    const period = Validators.#text(src.period) || 'month';
    if (!Validators.PERIODS.includes(period)) errors.period = 'Period must be week, month or year';
    else values.period = period;

    const from = Validators.#date(src.available_from ?? src.availableFrom);
    if (from === undefined) errors.available_from = 'Use the date format YYYY-MM-DD';
    else if (from !== null) values.available_from = from;
    else if (useMode === 'full') errors.available_from = 'First available date is required';

    const to = Validators.#date(src.available_to ?? src.availableTo);
    if (to === undefined) errors.available_to = 'Use the date format YYYY-MM-DD';
    else if (to !== null) {
      values.available_to = to;
      if (values.available_from && to < values.available_from) errors.available_to = 'Move-out date must be after the move-in date';
    }

    const amenitiesProvided = Object.prototype.hasOwnProperty.call(src, 'amenities')
      || Object.prototype.hasOwnProperty.call(src, 'amenity_slugs');
    if (amenitiesProvided) {
      let amenities = src.amenities ?? src.amenity_slugs;
      if (typeof amenities === 'string') amenities = amenities.split(',');
      if (!Array.isArray(amenities)) amenities = [];
      values.amenities = Array.from(new Set(amenities.map((a) => Validators.#text(a)).filter(Boolean))).slice(0, 40);
    }

    const letter = Validators.#text(src.approval_letter ?? src.approvalLetter);
    if (letter.length > L.letter.max) {
      errors.approval_letter = `The acceptance letter must be ${L.letter.max} characters or fewer`;
    } else values.approval_letter = letter;

    if (Object.prototype.hasOwnProperty.call(src, 'approval_channels')) {
      let channels = src.approval_channels;
      if (typeof channels === 'string') channels = channels.split(',');
      if (!Array.isArray(channels)) channels = [];
      const chosen = Array.from(new Set(
        channels.map((c) => Validators.#text(c).toLowerCase()).filter((c) => Validators.APPROVAL_CHANNELS.includes(c)),
      ));
      // In-app is not a choice: it is where a member re-reads the letter later, and the
      // notification engine delivers it for free. Email and SMS are the opt-ins.
      values.approval_channels = chosen.includes('inapp') ? chosen : ['inapp', ...chosen];
    }

    const lat = Validators.#num(src.lat);
    if (src.lat === '' || src.lat == null) values.lat = null;
    else if (lat === undefined || Math.abs(lat) > 90) errors.lat = 'Latitude must be between -90 and 90';
    else values.lat = lat;

    const lng = Validators.#num(src.lng);
    if (src.lng === '' || src.lng == null) values.lng = null;
    else if (lng === undefined || Math.abs(lng) > 180) errors.lng = 'Longitude must be between -180 and 180';
    else values.lng = lng;

    return { values, errors, mode: useMode };
  }

  /** PUT /api/applications/:id/decision body. */
  static decision(payload = {}) {
    const errors = {};
    const decision = Validators.#text(payload.decision ?? payload.accept).toLowerCase();
    const normalised = decision === 'true' ? 'accept' : decision === 'false' ? 'decline' : decision;
    if (!Validators.DECISIONS.includes(normalised)) errors.decision = 'decision must be accept or decline';
    const note = Validators.#text(payload.note ?? payload.decision_note ?? payload.message);
    if (note.length > Validators.LIMITS.note.max) errors.note = `Note must be ${Validators.LIMITS.note.max} characters or fewer`;
    return { decision: normalised, note, errors };
  }

  /**
   * Fields still missing before a draft can be submitted for review (CONTRACTS §5).
   * @param {object} listing stored row
   * @param {number} photoCount stored photos for the listing
   */
  static completeness(listing, photoCount = 0) {
    const L = Validators.LIMITS;
    const missing = [];
    const text = (v) => Validators.#text(v);
    if (photoCount < 1) missing.push('at least one photo');
    if (!listing.type_id) missing.push('property type');
    if (text(listing.title).length < L.title.min) missing.push(`title of ${L.title.min}+ characters`);
    if (text(listing.description).length < L.description.min) missing.push(`description of ${L.description.min}+ characters`);
    if (text(listing.address).length < L.address.min) missing.push('street address');
    if (!text(listing.city)) missing.push('city');
    if (!(Number(listing.rent_zar) > 0)) missing.push('rent above R0');
    if (!(Number(listing.capacity) >= L.capacity.min)) missing.push('occupant capacity');
    if (!(Number(listing.rooms) >= 1)) missing.push('number of rooms');
    if (!(Number(listing.bathrooms) >= 1)) missing.push('number of bathrooms');
    if (!listing.available_from) missing.push('first available date');
    return missing;
  }

  /**
   * POST/PUT /api/properties (L3). Deliberately its own function rather than a branch inside
   * listing(): a building is not a listing and the address floor is the only rule they share.
   * The pin is optional by design — a failed geocode leaves it empty and the save still happens.
   */
  static property(payload = {}) {
    const L = Validators.LIMITS;
    const errors = {};
    const src = payload.property && typeof payload.property === 'object' ? payload.property : payload;
    const values = {};

    const name = Validators.#text(src.name);
    if (!name) errors.name = 'A name is required — this is how you refer to the place';
    else if (name.length > L.propertyName.max) errors.name = `Name must be ${L.propertyName.max} characters or fewer`;
    values.name = name;

    // The same street-address floor a listing has (CONTRACTS §5), so "1" cannot become a building.
    const address = Validators.#text(src.address);
    if (!address) errors.address = 'A street address is required';
    else if (address.length < L.address.min) errors.address = `Address must be at least ${L.address.min} characters`;
    else if (address.length > L.address.max) errors.address = `Address must be ${L.address.max} characters or fewer`;
    values.address = address;

    const city = Validators.#text(src.city);
    if (!city) errors.city = 'A city is required — seekers filter on it';
    else if (city.length < L.city.min) errors.city = `City must be at least ${L.city.min} characters`;
    else if (city.length > L.city.max) errors.city = `City must be ${L.city.max} characters or fewer`;
    values.city = city;

    const suburb = Validators.#text(src.suburb);
    if (suburb.length > L.suburb.max) errors.suburb = `Suburb must be ${L.suburb.max} characters or fewer`;
    values.suburb = suburb;

    const postalCode = Validators.#text(src.postal_code);
    if (postalCode && !/^\d{4}$/.test(postalCode)) errors.postal_code = 'A South African postal code is 4 digits';
    values.postal_code = postalCode;

    const kind = Validators.#text(src.kind) || 'house';
    if (!Validators.PROPERTY_KINDS.includes(kind)) {
      errors.kind = `Kind must be one of: ${Validators.PROPERTY_KINDS.join(', ')}`;
    }
    values.kind = kind;

    // Landlord-only operational notes: gate codes and body corporate contacts. Never public.
    const notes = Validators.#text(src.notes);
    if (notes.length > L.notes.max) errors.notes = `Notes must be ${L.notes.max} characters or fewer`;
    values.notes = notes;

    for (const [field, bound] of [['lat', 90], ['lng', 180]]) {
      if (src[field] === undefined) continue;
      const num = Validators.#num(src[field]);
      if (src[field] === '' || src[field] === null) values[field] = null;
      else if (num === undefined || Math.abs(num) > bound) errors[field] = `${field === 'lat' ? 'Latitude' : 'Longitude'} must be between -${bound} and ${bound}`;
      else values[field] = num;
    }

    return { values, errors };
  }

  /**
   * POST /api/listings/:id/blocks (L5). Only shape is checked here; whether the range collides
   * with an existing block or a pending application is AvailabilityService's job, because that
   * answer needs the database and a 409 rather than a field message.
   */
  static block(payload = {}) {
    const errors = {};
    const src = payload.block && typeof payload.block === 'object' ? payload.block : payload;
    const values = {};

    for (const field of ['starts_on', 'ends_on']) {
      const raw = Validators.#text(src[field]);
      if (!raw) { errors[field] = field === 'starts_on' ? 'Pick the first day' : 'Pick the last day'; continue; }
      const iso = Validators.dateOnly(raw);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) { errors[field] = 'Use the date picker, not typed text'; continue; }
      values[field] = iso;
    }
    if (values.starts_on && values.ends_on && values.ends_on < values.starts_on) {
      errors.ends_on = 'The last day cannot be before the first day';
    }

    const reason = Validators.#text(src.reason) || 'manual';
    if (!Validators.BLOCK_REASONS.includes(reason)) {
      errors.reason = `Reason must be one of: ${Validators.BLOCK_REASONS.join(', ')}`;
    }
    values.reason = reason;

    const note = Validators.#text(src.note);
    if (note.length > Validators.LIMITS.blockNote.max) {
      errors.note = `Note must be ${Validators.LIMITS.blockNote.max} characters or fewer`;
    }
    values.note = note;

    return { values, errors };
  }
}

module.exports = { Validators };
