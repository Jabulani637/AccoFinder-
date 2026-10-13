'use strict';

const Money = require('./Money');
const RelativeTime = require('./RelativeTime');
const User = require('./User');

/**
 * Listing — a marketplace row from `listings.listing` joined to its taxonomy
 * labels, amenities, photos and landlord. Plain data + validation only: no SQL,
 * no HTML. Rows arrive from the repository already aggregated (photos and
 * amenities come back as jsonb arrays, see ListingRepository.COLUMNS).
 */
class Listing {
  static MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  constructor(props = {}) {
    this.id = Listing.num(props.id);
    this.landlordId = Listing.num(props.landlordId ?? props.landlord_id);
    this.title = String(props.title || 'Untitled listing');
    this.description = String(props.description || '');
    this.address = String(props.address || '');
    this.city = String(props.city || '');
    this.suburb = String(props.suburb || '');
    this.postalCode = String(props.postalCode ?? props.postal_code ?? '');
    this.lat = Listing.num(props.lat, true);
    this.lng = Listing.num(props.lng, true);
    /** The property pin a unit inherits when it has no coordinates of its own. */
    this.propertyId = Listing.num(props.propertyId ?? props.property_id);
    this.propertyName = String(props.propertyName ?? props.property_name ?? '');
    /** Only present when the search was run around a pin; km, from `unit_location`. */
    this.distanceKm = Listing.num(props.distanceKm ?? props.distance_km, true);
    this.capacity = Listing.num(props.capacity) || 1;
    this.rooms = Listing.num(props.rooms) || 1;
    this.bathrooms = Listing.num(props.bathrooms) || 1;
    this.areaSqm = Listing.num(props.areaSqm ?? props.area_sqm, true);
    this.rentZar = Money.parse(props.rentZar ?? props.rent_zar);
    this.depositZar = Money.parse(props.depositZar ?? props.deposit_zar);
    this.period = ['week', 'month', 'year'].includes(props.period) ? props.period : 'month';
    this.minLeaseMonths = Listing.num(props.minLeaseMonths ?? props.min_lease_months) ?? 6;
    this.availableFrom = Listing.dateOnly(props.availableFrom ?? props.available_from);
    this.availableTo = Listing.dateOnly(props.availableTo ?? props.available_to);
    this.status = props.status || 'live';
    this.createdAt = props.createdAt ?? props.created_at ?? null;
    this.updatedAt = props.updatedAt ?? props.updated_at ?? null;

    this.categorySlug = props.categorySlug ?? props.category_slug ?? '';
    this.categoryName = props.categoryName ?? props.category_name ?? '';
    this.typeSlug = props.typeSlug ?? props.type_slug ?? '';
    this.typeName = props.typeName ?? props.type_name ?? '';

    /** @type {{slug:string,name:string}[]} */
    this.amenities = Listing.amenities(props.amenities);
    /** @type {{url:string,path:string,position:number}[]} ordered; portal's `url` is absolute (§8.1) */
    this.photos = Listing.photos(props.photos);
    /** @type {User|null} */
    this.landlord = props.landlord instanceof User ? props.landlord : (props.landlord ? User.fromRow(props.landlord) : null);
    /** @type {{label:string,km:number,kind?:string}[]} the maps service's answer, when fetched */
    this.nearby = Array.isArray(props.nearby) ? props.nearby : [];
    /** True when the row came from fixtures/listings.json instead of the DB. */
    this.isFixture = Boolean(props.isFixture);
  }

  static num(value, allowFloat = false) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return allowFloat ? n : Math.round(n);
  }

  /**
   * `YYYY-MM-DD`. pg returns a DATE column as a Date at local midnight — whose String() is
   * "Sun Nov 01 2026…" and whose UTC form is a day early in South Africa — so a Date is read
   * back in local fields. Strings (JSON APIs, date inputs) are already `YYYY-MM-DD` prefixed.
   */
  static dateOnly(value) {
    if (!value) return null;
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) return null;
      const pad = (n) => String(n).padStart(2, '0');
      return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
    }
    const s = String(value);
    return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : s;
  }

  static amenities(rows) {
    if (!Array.isArray(rows)) return [];
    return rows
      .map((r) => (typeof r === 'string'
        ? { slug: r, name: r }
        : { slug: String(r.slug || r.name || ''), name: String(r.name || r.slug || '') }))
      .filter((a) => a.name)
      .slice(0, 40);
  }

  static photos(rows) {
    if (!Array.isArray(rows)) return [];
    return rows
      .map((r, i) => (typeof r === 'string'
        ? { url: '', path: r, position: i }
        : {
          url: String(r.url || ''),
          path: String(r.path || ''),
          position: Number.isFinite(Number(r.position)) ? Number(r.position) : i,
        }))
      .filter((p) => p.path || p.url)
      .sort((a, b) => a.position - b.position)
      .slice(0, 8);
  }

  /** @param {object} row raw pg row @param {object} extra e.g. {landlord, isFixture} */
  static fromRow(row, extra = {}) {
    return new Listing({ ...row, ...extra });
  }

  /**
   * `available_from` as a UTC midnight Date, or null when the column is empty or
   * unreadable. Read in UTC because a pg DATE arrives as a local-midnight Date
   * (see dateOnly()) and a past-today date means "move in whenever you like".
   */
  get availableDate() {
    if (!this.availableFrom) return null;
    const from = new Date(`${this.availableFrom}T00:00:00Z`);
    if (Number.isNaN(from.getTime())) return null;
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    return from > today ? from : null;
  }

  get price() { return Money.format(this.rentZar); }
  get priceSuffix() { return Money.shortPeriod(this.period); }
  /** The long form the hi-fi price block stacks under the amount: "per month". */
  get periodLong() { return `per ${this.period}`; }
  get priceLabel() { return `${this.price} ${this.priceSuffix}`; }
  get deposit() { return Money.format(this.depositZar); }
  get area() { return this.areaSqm ? `${Math.round(this.areaSqm)} m²` : ''; }
  get hasPhoto() { return this.photos.length > 0; }
  get coverPath() { return this.photos.length ? this.photos[0].path : ''; }
  /** What an <img src> gets: portal's absolute url (§8.1), or the stored path on an older row. */
  get coverSrc() { return this.photos.length ? (this.photos[0].url || this.photos[0].path) : ''; }
  /** The same value per photo, in order — whatever the row arrived with, url first. */
  get photoRefs() { return this.photos.map((p) => p.url || p.path); }
  get amenitySlugs() { return this.amenities.map((a) => a.slug); }
  get typeLabel() { return this.typeName || this.categoryName || 'Listing'; }
  /**
   * What the seeker is allowed to see before they make contact: the suburb and city,
   * never the street. The pin is exact — the door number is what stays behind the gate.
   */
  get areaLabel() { return [this.suburb, this.city].filter(Boolean).join(', '); }
  get locationLabel() { return this.areaLabel || this.city; }
  get hasCoordinates() { return Number.isFinite(this.lat) && Number.isFinite(this.lng); }
  get mapCoordinates() { return this.hasCoordinates ? { lat: this.lat, lng: this.lng } : null; }
  get hasDistance() { return Number.isFinite(this.distanceKm); }
  /** "400 m" / "1.5 km" / "12 km" — the same rounding the marker popup and the card share. */
  get distanceLabel() { return Listing.kmLabel(this.distanceKm); }

  static kmLabel(km) {
    // `Number(null)` is 0, and "0 m" on a listing that was never measured would be a
    // distance claim the search did not make.
    if (km === null || km === undefined || km === '') return '';
    const n = Number(km);
    if (!Number.isFinite(n)) return '';
    if (n < 1) return `${Math.max(0, Math.round(n * 1000))} m`;
    return `${n.toFixed(n < 10 ? 1 : 0)} km`;
  }

  /**
   * The nearby places the maps service measured, grouped as the panel reads them. Empty
   * until they are fetched: printing an invented list would tell a seeker they are 8 minutes
   * from a university nobody checked.
   */
  get nearbyGroups() {
    return (Array.isArray(this.nearby) ? this.nearby : []).map((group) => ({
      label: String(group.label || group.bucket || 'Nearby'),
      bucket: String(group.bucket || ''),
      provider: group.provider || null,
      places: (Array.isArray(group.places) ? group.places : []).map((place) => ({
        label: String(place.label || 'Place'),
        distance: Listing.kmLabel(place.km),
        kind: String(place.kind || ''),
        lat: place.lat, lng: place.lng,
      })),
    })).filter((group) => group.places.length);
  }

  get nearbyPlaces() {
    return this.nearbyGroups.reduce((all, group) => all.concat(group.places), []);
  }

  get hasNearby() { return this.nearbyGroups.length > 0; }
  get approximateLocationText() {
    return this.hasCoordinates
      ? 'The pin is exact. The street address is shared by the landlord after the first message.'
      : 'No pin for this listing yet — the area shown is as close as it gets.';
  }
  get tileSeed() { return `${this.id}:${this.title}`; }

  get availableLabel() {
    if (this.availableDate) return `Available from ${this.availableFrom}`;
    return this.availableTo ? `Available now, until ${this.availableTo}` : 'Available now';
  }

  get leaseLabel() {
    if (!this.minLeaseMonths) return 'No minimum lease';
    if (this.minLeaseMonths % 12 === 0) {
      const years = this.minLeaseMonths / 12;
      return `Minimum ${years} ${years === 1 ? 'year' : 'years'}`;
    }
    return `Minimum ${this.minLeaseMonths} months`;
  }

  /** "12-month lease" — the compact form the detail page's price line uses. */
  get leaseShort() {
    if (!this.minLeaseMonths) return 'No minimum lease';
    return `${this.minLeaseMonths}-month lease`;
  }

  /** "2 beds" / "1 bath" — the bold-figure-then-grey-unit pair used in the fact strip. */
  static pair(n, singular, plural) {
    return { strong: String(n), weak: n === 1 ? singular : plural };
  }

  /**
   * The fact strip under the address: "1 bed  1 bath  Furnished  4 people
   * 78 m² floor  Available 1 Nov 2026  Lease 6 months". Every entry is a real
   * column on the row — the strip grows with the data, it never invents a fact
   * the listing does not carry.
   */
  get facts() {
    const facts = [];
    if (this.rooms) facts.push(Listing.pair(this.rooms, 'bed', 'beds'));
    if (this.bathrooms) facts.push(Listing.pair(this.bathrooms, 'bath', 'baths'));
    if (this.amenitySlugs.includes('furnished')) facts.push({ strong: 'Furnished', weak: '' });
    facts.push(Listing.pair(this.capacity, 'person', 'people'));
    if (this.areaSqm) facts.push({ strong: this.area, weak: 'floor' });
    facts.push({ strong: 'Available', weak: this.availableDateLabel });
    if (this.minLeaseMonths) facts.push({ strong: 'Lease', weak: `${this.minLeaseMonths} months` });
    return facts;
  }

  /** "1 Nov 2026", or "now" when the place is available today. */
  get availableDateLabel() {
    const from = this.availableDate;
    if (!from) return 'now';
    return `${from.getUTCDate()} ${Listing.MONTHS[from.getUTCMonth()]} ${from.getUTCFullYear()}`;
  }

  /** "Available 1 Nov" — the hi-fi meta row is date-short, not the sentence form. */
  get availableShort() {
    const from = this.availableDate;
    if (!from) return 'Available now';
    return `Available ${from.getUTCDate()} ${Listing.MONTHS[from.getUTCMonth()]}`;
  }

  /**
   * The compact fact row under a card title ("1 bed · 1 bath · Furnished ·
   * Available 1 Nov"). Amenity names fill the gap between the fixed numbers and
   * the date, capped so one listing with eight amenities cannot wrap the row.
   */
  get specLine() {
    const bits = [];
    if (this.rooms) bits.push(`${this.rooms} ${this.rooms === 1 ? 'bed' : 'beds'}`);
    if (this.bathrooms) bits.push(`${this.bathrooms} ${this.bathrooms === 1 ? 'bath' : 'baths'}`);
    for (const amenity of this.amenities) {
      if (bits.length >= 3) break;
      bits.push(amenity.name);
    }
    bits.push(this.availableShort);
    return bits.slice(0, 4);
  }

  /** "2 hours ago" from created_at; blank when the row carries no timestamp. */
  get postedAgo() { return RelativeTime.since(this.createdAt); }

  /** Who posted it, the way the byline reads: "Landlord · Observatory". */
  byline() {
    const roleWord = this.landlord ? this.landlord.roleWord : 'Landlord';
    const place = (this.landlord && this.landlord.city) || this.city || '';
    return place ? `${roleWord} · ${place}` : roleWord;
  }

  /** Feed cards show a compact capacity row: sleepers / bedrooms / bathrooms. */
  get capacityIcons() {
    const icons = [{ icon: '👤', value: this.capacity, label: `${this.capacity} ${this.capacity === 1 ? 'person' : 'people'}` }];
    if (this.rooms) icons.push({ icon: '🛏', value: this.rooms, label: `${this.rooms} ${this.rooms === 1 ? 'bedroom' : 'bedrooms'}` });
    if (this.bathrooms) icons.push({ icon: '🛁', value: this.bathrooms, label: `${this.bathrooms} ${this.bathrooms === 1 ? 'bathroom' : 'bathrooms'}` });
    if (this.areaSqm) icons.push({ icon: '📐', value: this.areaSqm, label: this.area });
    return icons;
  }

  landlordName(fallback = 'Landlord') {
    return this.landlord && this.landlord.fullName ? this.landlord.fullName : fallback;
  }

  /** The avatar letter. Without a landlord row the byline still says "Landlord", so "L" is true. */
  landlordInitials() {
    return this.landlord ? this.landlord.initials : this.byline().charAt(0).toUpperCase();
  }

  /** Public JSON shape (CONTRACTS §4 /api/listings). */
  toJSON() {
    return {
      id: this.id,
      title: this.title,
      description: this.description,
      city: this.city,
      address: this.address,
      suburb: this.suburb,
      postal_code: this.postalCode,
      property_name: this.propertyName || undefined,
      lat: this.lat,
      lng: this.lng,
      /** What a seeker may be shown before contact: area, not door. See `locationLabel`. */
      area: this.areaLabel,
      /** Only when the search was run around a pin; km from `listings.unit_location`. */
      distance_km: this.hasDistance ? this.distanceKm : undefined,
      distance_label: this.distanceLabel || undefined,
      capacity: this.capacity,
      rooms: this.rooms,
      bathrooms: this.bathrooms,
      area_sqm: this.areaSqm,
      rent_zar: this.rentZar,
      deposit_zar: this.depositZar,
      period: this.period,
      price_label: this.priceLabel,
      min_lease_months: this.minLeaseMonths,
      available_from: this.availableFrom,
      available_to: this.availableTo,
      status: this.status,
      /** Set by ApplicationService.attachStatuses() for a signed-in seeker. */
      application_status: this.applicationStatus || undefined,
      category: this.categorySlug ? { slug: this.categorySlug, name: this.categoryName } : null,
      type: this.typeSlug ? { slug: this.typeSlug, name: this.typeName } : null,
      amenities: this.amenities,
      // Whatever the row carried: portal's absolute url when it sent one, the stored path otherwise.
      photos: this.photoRefs,
      landlord: this.landlord
        ? { id: this.landlord.id, full_name: this.landlord.fullName, role: this.landlord.role }
        : null,
      created_at: this.createdAt,
      fixture: this.isFixture || undefined,
    };
  }
}

module.exports = Listing;
