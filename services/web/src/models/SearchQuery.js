'use strict';

const Pagination = require('../core/Pagination');

/**
 * SearchQuery — validation + normalisation of the `/search` and `/api/listings`
 * filter vocabulary, in one place so the repository only ever sees trusted,
 * typed values (and still binds them as `$n` parameters).
 *
 * Accepted params (CONTRACTS §4): cat, type, q, city, min, max, lease, page.
 */
class SearchQuery {
  static MAX_Q = 120;
  static MAX_CITY = 80;
  static SORTS = ['recent', 'price_asc', 'price_desc'];

  constructor(raw = {}) {
    const q = SearchQuery.clean(raw);
    this.cat = SearchQuery.slug(q.cat);
    this.type = SearchQuery.slug(q.type);
    this.term = SearchQuery.text(q.q, SearchQuery.MAX_Q);
    this.city = SearchQuery.text(q.city, SearchQuery.MAX_CITY);
    this.min = SearchQuery.money(q.min);
    this.max = SearchQuery.money(q.max);
    this.lease = SearchQuery.months(q.lease);
    this.capacity = SearchQuery.people(q.capacity);
    this.sort = SearchQuery.SORTS.includes(q.sort) ? q.sort : 'recent';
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

  get hasTerm() { return Boolean(this.term); }

  get hasFilters() {
    return Boolean(this.cat || this.type || this.term || this.city)
      || this.min !== null || this.max !== null || this.lease !== null || this.capacity !== null;
  }

  get offset() { return (this.page - 1) * this.perPage; }

  /** Params suitable for links (drops defaults so URLs stay short). */
  asParams(overrides = {}) {
    const base = {
      cat: this.cat, type: this.type, q: this.term, city: this.city,
      min: this.min, max: this.max, lease: this.lease, capacity: this.capacity,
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
    if (this.type) bits.push(this.type.replace(/-/g, ' '));
    else if (this.cat) bits.push(this.cat.replace(/-/g, ' '));
    if (this.min !== null || this.max !== null) {
      bits.push(`R${this.min ?? 0}${this.max ? `–R${this.max}` : '+'}`);
    }
    if (this.lease !== null) bits.push(`up to ${this.lease} months`);
    if (this.capacity !== null) bits.push(`${this.capacity}+ sleepers`);
    return bits.join(' ') || 'All listings';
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
