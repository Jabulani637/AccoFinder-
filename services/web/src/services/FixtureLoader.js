'use strict';

const fs = require('fs');
const path = require('path');

const Proximity = require('../core/Proximity');

/**
 * FixtureLoader — renders the marketplace when the `listings` table has no live
 * rows yet (the portal/staff teams own listing creation, and services/web is
 * granted SELECT only, so it cannot seed one itself).
 *
 * Enabled with CF_FIXTURES=1: rows are read from `fixtures/listings.json` and
 * shaped exactly like ListingRepository output, so models/views/JSON APIs are
 * identical either way. Fixture listings are always `status: 'live'`.
 */
class FixtureLoader {
  static DEFAULT_FILE = 'listings.json';
  static REQUIRED = ['id', 'title', 'rent_zar'];

  /** @param {{fixturesDir: string, enabled?: boolean, file?: string, logger?: object}} opts */
  constructor({ fixturesDir, enabled = false, file = FixtureLoader.DEFAULT_FILE, logger = null }) {
    this.fixturesDir = fixturesDir;
    this.file = file;
    this.enabled = enabled;
    this.logger = logger;
    this.rows = null;
    this.loadedAt = null;
    this.error = null;
  }

  get filePath() { return path.join(this.fixturesDir, this.file); }

  /** @returns {object[]} repository-shaped rows */
  load() {
    if (this.rows && !this.isStale) return this.rows;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      const list = Array.isArray(raw) ? raw : (Array.isArray(raw.listings) ? raw.listings : []);
      this.rows = list.filter((row) => FixtureLoader.isValid(row));
      this.error = null;
    } catch (err) {
      this.rows = [];
      this.error = err.code === 'ENOENT' ? `missing ${this.file}` : err.message;
      if (this.logger) this.logger.warn('fixtures unavailable', { file: this.filePath, message: err.message });
    }
    this.loadedAt = Date.now();
    return this.rows;
  }

  get isStale() { return Date.now() - (this.loadedAt || 0) > 5000; }

  static isValid(row) {
    return !!row && typeof row === 'object'
      && FixtureLoader.REQUIRED.every((k) => row[k] !== undefined && row[k] !== null && row[k] !== '')
      && Number.isFinite(Number(row.id));
  }

  /** Only the ones the feed may show. */
  live() {
    return this.load().filter((r) => String(r.status || 'live') === 'live');
  }

  byId(id) {
    const num = Number(id);
    return this.live().find((r) => Number(r.id) === num) || null;
  }

  ids() { return this.live().map((r) => Number(r.id)); }

  /**
   * In-memory equivalent of ListingRepository.paginate(), sharing its semantics:
   * exact category/type/city match, substring q, rent range, lease, capacity, rooms.
   * @param {import('../models/SearchQuery')} query
   */
  filter(query) {
    let rows = this.live();
    if (query.cat) rows = rows.filter((r) => String(r.category_slug) === query.cat);
    if (query.types && query.types.length) {
      rows = rows.filter((r) => query.types.includes(String(r.type_slug)));
    } else if (query.type) rows = rows.filter((r) => String(r.type_slug) === query.type);
    if (query.city) rows = rows.filter((r) => String(r.city || '').toLowerCase() === query.city.toLowerCase());
    if (query.term) {
      const needle = query.term.toLowerCase();
      // Same four text columns as ListingRepository, plus the embedded landlord name so the
      // demo flag behaves like the live search box it stands in for.
      rows = rows.filter((r) => [r.title, r.description, r.address, r.suburb,
        r.landlord && r.landlord.full_name]
        .some((v) => String(v || '').toLowerCase().includes(needle)));
    }
    if (query.min !== null) rows = rows.filter((r) => Number(r.rent_zar) >= query.min);
    if (query.max !== null) rows = rows.filter((r) => Number(r.rent_zar) <= query.max);
    if (query.lease !== null) rows = rows.filter((r) => Number(r.min_lease_months ?? 0) <= query.lease);
    if (query.capacity !== null) rows = rows.filter((r) => Number(r.capacity ?? 0) >= query.capacity);
    if (query.rooms !== null) rows = rows.filter((r) => Number(r.rooms ?? 0) >= query.rooms);

    if (query.near) {
      rows = rows
        .map((r) => {
          const km = Proximity.haversineKm(query.near, { lat: Number(r.lat), lng: Number(r.lng) });
          return km === null || km > query.radius ? null : { ...r, distance_km: Math.round(km * 100) / 100 };
        })
        .filter(Boolean);
    }

    const sorted = [...rows];
    if (query.sortsByDistance) sorted.sort((a, b) => Number(a.distance_km) - Number(b.distance_km) || Number(b.id) - Number(a.id));
    else if (query.sort === 'price_asc') sorted.sort((a, b) => Number(a.rent_zar) - Number(b.rent_zar));
    else if (query.sort === 'price_desc') sorted.sort((a, b) => Number(b.rent_zar) - Number(a.rent_zar));
    else sorted.sort((a, b) => Number(b.id) - Number(a.id));

    const limit = Number.isFinite(Number(query.limit)) && Number(query.limit) > 0 ? Number(query.limit) : query.perPage;
    const offset = Number(query.offset) || 0;
    return { rows: sorted.slice(offset, offset + limit), total: sorted.length };
  }

  describe() {
    return { enabled: this.enabled, file: this.filePath, count: this.live().length, error: this.error };
  }
}

module.exports = FixtureLoader;
