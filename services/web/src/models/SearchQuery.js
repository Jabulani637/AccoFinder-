'use strict';

const Pagination = require('../core/Pagination');
const Money = require('./Money');
const Proximity = require('../core/Proximity');

/**
 * SearchQuery — validation + normalisation of the `/search` and `/api/listings`
 * filter vocabulary, in one place so the repository only ever sees trusted,
 * typed values (and still binds them as `$n` parameters).
 *
 * Accepted params (CONTRACTS §4): cat, type, q, city, min, max, lease, capacity,
 * rooms, available, near, radius, sort, page.
 */
class SearchQuery {
  static MAX_Q = 120;
  static MAX_CITY = 80;
  static MAX_TYPES = 12;
  static SORTS = ['recent', 'price_asc', 'price_desc', 'distance'];
  /** A seeker's "free on this day" — a plain ISO day, nothing else. */
  static DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
  /**
   * The radius chips. A seeker dragging a 5 km circle over a city that has stock 40 km
   * away must not conclude the city is empty, so the widest ring is a commute, not a
   * flight; the narrowest is a doorstep.
   */
  static RADII = [1, 3, 5, 10, 20, 40];
  static DEFAULT_RADIUS = 5;

  constructor(raw = {}) {
    const q = SearchQuery.clean(raw);
    this.cat = SearchQuery.slug(q.cat);
    /** Multi-valued: the Find rail's Property type group is a checkbox set. */
    this.types = SearchQuery.slugs(raw.type);
    this.type = this.types[0] || '';
    this.term = SearchQuery.text(q.q, SearchQuery.MAX_Q);
    /**
     * Landlord ids whose name matched `term`, filled by ListingService from the identity
     * directory. Never read from the URL: a caller cannot widen a search to arbitrary owners.
     * @type {number[]}
     */
    this.landlordIds = [];
    this.city = SearchQuery.text(q.city, SearchQuery.MAX_CITY);
    this.min = SearchQuery.money(q.min);
    this.max = SearchQuery.money(q.max);
    this.lease = SearchQuery.months(q.lease);
    this.capacity = SearchQuery.people(q.capacity);
    /** Bedrooms, the Find rail's "Bedrooms" chips — `l.rooms`, not sleeper capacity. */
    this.rooms = SearchQuery.bedrooms(q.rooms);
    /**
     * "Free on this day" (landlord package P2). A day the landlord's calendar has a block in is not
     * free, which is why the repository checks `listing_block` as well as the advertised date —
     * `available_from` is the promise, the blocks are what the landlord actually knows.
     */
    this.available = SearchQuery.day(q.available);
    /**
     * "Include rooms that are already taken". Off is the useful default — a seeker is looking for a
     * place they can apply to — and `?taken=1` widens the page to full rooms, which the cards then
     * badge and strip of their Apply action.
     */
    this.taken = ['1', 'true', 'on', 'yes'].includes(String(q.taken ?? q.include_taken ?? '').trim().toLowerCase());
    /**
     * "How far will I have to travel" — the pin the search is measured from. It arrives as
     * `near=lat,lng`, put there by a marker click, a map drag, or by resolving a typed
     * place through the maps service; a hand-typed value outside the earth's range is
     * dropped, which returns the seeker an ordinary city-wide list instead of a lie.
     */
    this.near = Proximity.pair(q.near);
    this.radius = SearchQuery.radius(q.radius, this.near);
    /** The words the seeker typed to get that pin, kept only to put back in the box. */
    this.place = SearchQuery.text(q.place, SearchQuery.MAX_Q);
    /** Distance order needs a pin; without one there is nothing to be near, so it is not an order. */
    this.sort = SearchQuery.SORTS.includes(q.sort)
      && !(q.sort === 'distance' && !this.near) ? q.sort : 'recent';
    this.page = Math.max(1, Math.min(500, Number.parseInt(q.page, 10) || 1));
    this.perPage = Pagination.DEFAULT_PER_PAGE;
    /** Override the SQL LIMIT when a caller wants a different page size. */
    this.limit = null;
    /** Filled in by TaxonomyService.decorate() for display, never by the query. */
    this.categoryName = '';
    this.typeName = '';
    /** @type {Array<{slug:string,name:string,types:object[]}>|null} */
    this.categories = null;

    // A reversed range is almost always a typo; flip it instead of returning 0.
    if (this.min !== null && this.max !== null && this.min > this.max) {
      const swap = this.min;
      this.min = this.max;
      this.max = swap;
    }
  }

  static clean(raw) {
    const out = {};
    for (const [k, v] of Object.entries(raw || {})) out[k] = Array.isArray(v) ? v[0] : v;
    return out;
  }

  static slug(value) {
    const s = String(value == null ? '' : value).trim().toLowerCase();
    if (!s || s.length > 80) return '';
    return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s) ? s : '';
  }

  /**
   * A checkbox group reaches us as `?type=rooms&type=flat`; an API caller may send
   * one comma-joined value instead. Both spellings mean the same filter.
   */
  static slugs(value) {
    const parts = Array.isArray(value) ? value : String(value == null ? '' : value).split(',');
    const seen = [];
    for (const part of parts) {
      const slug = SearchQuery.slug(part);
      if (slug && !seen.includes(slug)) seen.push(slug);
      if (seen.length === SearchQuery.MAX_TYPES) break;
    }
    return seen;
  }

  static text(value, max) {
    const s = String(value == null ? '' : value).replace(/[\u0000-\u001f]/g, ' ').trim();
    return s ? s.slice(0, max) : '';
  }

  static money(value) {
    if (value === undefined || value === null || value === '') return null;
    const n = Number(String(value).replace(/[^0-9.]/g, ''));
    if (!Number.isFinite(n) || n < 0) return null;
    return Math.round(Math.min(n, 10000000));
  }

  static months(value) {
    if (value === undefined || value === null || value === '') return null;
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.min(n, 120);
  }

  static people(value) {
    if (value === undefined || value === null || value === '') return null;
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.min(n, 20);
  }

  static bedrooms(value) {
    if (value === undefined || value === null || value === '') return null;
    const n = Number.parseInt(value, 10);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.min(n, 12);
  }

  /**
   * A `YYYY-MM-DD` day, or nothing. Like `sort`, a value we do not understand is dropped rather
   * than refused — a hand-typed `?available=12/11` gives the seeker the unfiltered list plus their
   * own text back in the box, which beats a page full of error.
   */
  static day(value) {
    const s = String(value == null ? '' : value).trim();
    const m = SearchQuery.DAY.exec(s);
    if (!m) return null;
    const [, y, mo, d] = m.map(Number);
    if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    // 2026-02-30 matches the shape but is not a day; Date rolls it over to March, so compare back.
    const proof = new Date(Date.UTC(y, mo - 1, d));
    if (proof.getUTCMonth() !== mo - 1 || proof.getUTCDate() !== d) return null;
    return s;
  }

  /**
   * Kilometres, accepted as typed and clamped to what a search can mean: 0.1 km is a
   * doorstep, 50 km is already the edge of a commute. Without a pin a radius filters
   * nothing, so it is dropped rather than kept as a number with no centre.
   */
  static radius(value, near) {
    if (!near) return null;
    if (value === undefined || value === null || value === '') return SearchQuery.DEFAULT_RADIUS;
    const n = Number(String(value).replace(/[^0-9.]/g, ''));
    if (!Number.isFinite(n) || n <= 0) return SearchQuery.DEFAULT_RADIUS;
    return Math.round(Math.min(50, Math.max(0.5, n)) * 10) / 10;
  }

  get hasTerm() { return Boolean(this.term); }

  get hasFilters() {
    return Boolean(this.cat || this.types.length || this.term || this.city)
      || this.min !== null || this.max !== null || this.lease !== null
      || this.capacity !== null || this.rooms !== null || this.available !== null
      || this.near !== null || this.taken;
  }

  get offset() { return (this.page - 1) * this.perPage; }

  /** Params suitable for links (drops defaults so URLs stay short). */
  asParams(overrides = {}) {
    const base = {
      cat: this.cat, type: this.types.join(','), q: this.term, city: this.city,
      min: this.min, max: this.max, lease: this.lease, capacity: this.capacity,
      rooms: this.rooms, available: this.available,
      taken: this.taken ? '1' : '',
      near: this.near ? `${this.near.lat},${this.near.lng}` : '',
      radius: this.near && this.radius !== SearchQuery.DEFAULT_RADIUS ? this.radius : '',
      place: this.place,
      sort: this.sort === 'recent' ? '' : this.sort,
      page: this.page,
    };
    const merged = { ...base, ...overrides };
    for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
    return merged;
  }

  /** Human label used on the page heading and in the "recent searches" stub. */
  describe() {
    const bits = [];
    if (this.term) bits.push(`"${this.term}"`);
    if (this.city) bits.push(`in ${this.city}`);
    if (this.types.length) bits.push(this.types.map((t) => t.replace(/-/g, ' ')).join(', '));
    else if (this.cat) bits.push(this.cat.replace(/-/g, ' '));
    if (this.min !== null || this.max !== null) {
      bits.push(`${Money.format(this.min ?? 0)}${this.max ? `–${Money.format(this.max)}` : '+'}`);
    }
    if (this.lease !== null) bits.push(`up to ${this.lease} months`);
    if (this.rooms !== null) bits.push(`${this.rooms}+ bedrooms`);
    if (this.capacity !== null) bits.push(`${this.capacity}+ sleepers`);
    if (this.available) bits.push(`free on ${SearchQuery.dayLabel(this.available)}`);
    if (this.near) bits.push(`within ${this.radius} km${this.place ? ` of ${this.place}` : ''}`);
    if (this.taken) bits.push('including taken');
    return bits.join(' ') || 'All listings';
  }

  /**
   * The Find page's H1. `describe()` is a flat list of filters (it labels a saved
   * search); this reads like a title — "Places in Observatory", "room / flat in
   * Rondebosch", and it keeps the rent range when one is set.
   */
  get heading() {
    const what = this.types.length
      ? this.types.map((t) => t.replace(/-/g, ' ')).join(' / ')
      : this.cat ? this.cat.replace(/-/g, ' ')
        : this.term ? `"${this.term}"` : 'Places';
    const parts = [`${what}${this.city ? ` in ${this.city}` : ''}`];
    if (this.min !== null || this.max !== null) {
      parts.push(`from ${Money.format(this.min ?? 0)}${this.max ? ` to ${Money.format(this.max)}` : '+'}`);
    }
    if (this.lease !== null) parts.push(`up to ${this.lease} months`);
    if (this.rooms !== null) parts.push(`${this.rooms}+ bedrooms`);
    if (this.capacity !== null) parts.push(`${this.capacity}+ sleepers`);
    if (this.available) parts.push(`free on ${SearchQuery.dayLabel(this.available)}`);
    if (this.near) parts.push(`within ${this.radius} km${this.place ? ` of ${this.place}` : ' of the pin'}`);
    return parts.join(' · ');
  }

  /** A search measured from a pin — the map and the cards both hang their distances off this. */
  get isProximity() { return Boolean(this.near); }

  /** Distance order, but only when there is a pin to measure from. */
  get sortsByDistance() { return this.sort === 'distance' && Boolean(this.near); }

  /** 'YYYY-MM-DD' -> '15 Nov 2026', read off the parts so no timezone can shift the day. */
  static dayLabel(iso) {
    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const [y, m, d] = iso.split('-').map(Number);
    return `${d} ${MONTHS[m - 1]} ${y}`;
  }

  /** Stable, short key used for localStorage "recent searches" and caching. */
  token() {
    return JSON.stringify(this.asParams({ page: undefined }));
  }

  pagination(total) {
    return new Pagination({ total, page: this.page, perPage: this.perPage });
  }
}

module.exports = SearchQuery;
