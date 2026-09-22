'use strict';

const Money = require('./Money');
const User = require('./User');

/**
 * Listing — a marketplace row from `listings.listing` joined to its taxonomy
 * labels, amenities, photos and landlord. Plain data + validation only: no SQL,
 * no HTML. Rows arrive from the repository already aggregated (photos and
 * amenities come back as jsonb arrays, see ListingRepository.COLUMNS).
 */
class Listing {
  constructor(props = {}) {
    this.id = Listing.num(props.id);
    this.landlordId = Listing.num(props.landlordId ?? props.landlord_id);
    this.title = String(props.title || 'Untitled listing');
    this.description = String(props.description || '');
    this.address = String(props.address || '');
    this.city = String(props.city || '');
    this.lat = Listing.num(props.lat, true);
    this.lng = Listing.num(props.lng, true);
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

  get price() { return Money.format(this.rentZar); }
  get priceSuffix() { return Money.shortPeriod(this.period); }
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
  get locationLabel() { return [this.address, this.city].filter(Boolean).join(', '); }
  get tileSeed() { return `${this.id}:${this.title}`; }

  get availableLabel() {
    if (!this.availableFrom) return 'Available now';
    const from = new Date(`${this.availableFrom}T00:00:00Z`);
    if (Number.isNaN(from.getTime())) return `From ${this.availableFrom}`;
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    if (from <= today) return this.availableTo ? `Available now, until ${this.availableTo}` : 'Available now';
    return `Available from ${this.availableFrom}`;
  }

  get leaseLabel() {
    if (!this.minLeaseMonths) return 'No minimum lease';
    if (this.minLeaseMonths % 12 === 0) {
      const years = this.minLeaseMonths / 12;
      return `Minimum ${years} ${years === 1 ? 'year' : 'years'}`;
    }
    return `Minimum ${this.minLeaseMonths} months`;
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

  landlordInitials() {
    return this.landlord ? this.landlord.initials : '?';
  }

  /** Public JSON shape (CONTRACTS §4 /api/listings). */
  toJSON() {
    return {
      id: this.id,
      title: this.title,
      description: this.description,
      city: this.city,
      address: this.address,
      lat: this.lat,
      lng: this.lng,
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
