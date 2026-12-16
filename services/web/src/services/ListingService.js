'use strict';

const Listing = require('../models/Listing');
const User = require('../models/User');
const SearchQuery = require('../models/SearchQuery');
const HttpError = require('../core/HttpError');

/**
 * ListingService — business rules on top of ListingRepository + FixtureLoader:
 *  - which listings a visitor may see (CONTRACTS §5: only `live` in the public
 *    marketplace; a draft/submitted/rejected row is a 404, never a peek),
 *  - landlord hydration for the detail page,
 *  - the fixture fallback (CF_FIXTURES=1) that keeps the site demoable before
 *    services/portal exists,
 *  - JSON shapes for the public /api/listings surface.
 */
class ListingService {
  /** @param {{listingRepo, userRepo, fixtureLoader, logger?, statusesAllowed?: string[]}} deps */
  constructor({ listingRepo, userRepo, fixtureLoader, logger, statusesAllowed = ['live'] }) {
    this.listingRepo = listingRepo;
    this.userRepo = userRepo;
    this.fixtures = fixtureLoader;
    this.logger = logger ? logger.child('listings') : null;
    this.statusesAllowed = statusesAllowed;
  }

  get fixturesActive() { return this.fixtures.enabled; }

  /**
   * Filtered, paginated marketplace page. `rents` is the cheapest/dearest rent in the
   * whole filtered set (not just this page), which is what the Find heading quotes.
   * @param {SearchQuery} search
   * @returns {Promise<{items: Listing[], pagination: import('../core/Pagination'), rents: {min:number|null,max:number|null}, fixtures: boolean}>}
   */
  async paginate(search) {
    const query = search instanceof SearchQuery ? search : new SearchQuery(search);

    // "People" in the search box: the listing row carries only `landlord_id`, so the names
    // are resolved over HTTP first (CONTRACTS §1) and the SQL is filtered on the ids. A
    // directory outage costs the people half, never the page.
    if (query.term && !query.landlordIds.length && typeof this.userRepo.searchLandlordIds === 'function') {
      try {
        query.landlordIds = await this.userRepo.searchLandlordIds(query.term);
      } catch (err) {
        if (this.logger) this.logger.warn('landlord name search failed', { message: err.message });
      }
    }
    let liveDb = true;

    try {
      const { rows, total, minRent, maxRent } = await this.listingRepo.paginate(query);
      if (total > 0 || !this.fixturesActive) {
        return {
          items: await this.hydrate(rows),
          pagination: query.pagination(total),
          rents: { min: minRent ?? null, max: maxRent ?? null },
          fixtures: false,
        };
      }
      liveDb = total > 0;
    } catch (err) {
      if (!this.fixturesActive) throw err;
      if (this.logger) this.logger.warn('DB listing query failed, falling back to fixtures', { message: err.message });
    }

    if (!this.fixturesActive) {
      return { items: [], pagination: query.pagination(0), rents: { min: null, max: null }, fixtures: false };
    }

    // Fixtures honour the same filters, so /search keeps working while paginating.
    query.limit = query.perPage;
    const { rows, total } = this.fixtures.filter(query);
    const rents = rows.reduce((acc, r) => ({
      min: acc.min === null || Number(r.rent_zar) < acc.min ? Number(r.rent_zar) : acc.min,
      max: acc.max === null || Number(r.rent_zar) > acc.max ? Number(r.rent_zar) : acc.max,
    }), { min: null, max: null });
    return {
      items: await this.hydrate(rows, { forceFixture: true }),
      pagination: query.pagination(total),
      rents,
      fixtures: !liveDb,
    };
  }

  /** Home feed convenience (newest live, optionally several pages deep). */
  async feed({ limit = 24, page = 1 } = {}) {
    const search = new SearchQuery({ page });
    search.perPage = Math.max(1, Math.min(48, Number(limit) || 24));
    return this.paginate(search);
  }

  /**
   * Rows → Listing models, batch-loading landlord rows for listings that need
   * one (fixture rows may embed their landlord inline).
   */
  async hydrate(rows = [], { forceFixture = false } = {}) {
    const items = rows.map((row) => Listing.fromRow(row, forceFixture ? { isFixture: true } : {}));

    const missing = items.filter((l) => !l.landlord && l.landlordId).map((l) => l.landlordId);
    if (missing.length) {
      try {
        const users = await this.userRepo.findByIds(missing);
        const byId = new Map(users.map((u) => [Number(u.id), u]));
        for (const item of items) {
          const raw = byId.get(Number(item.landlordId));
          if (raw) item.landlord = User.fromRow(raw);
        }
      } catch (err) {
        if (this.logger) this.logger.warn('landlord lookup failed', { message: err.message });
      }
    }
    return items;
  }

  /**
   * Detail-page fetch. Throws 404 for unknown/non-live rows so nothing leaks
   * listings staff has not approved.
   * @returns {Promise<{listing: Listing, fixtures: boolean}>}
   */
  async findViewable(id) {
    const num = Number(id);
    if (!Number.isFinite(num) || num <= 0) throw HttpError.notFound('That listing does not exist.');

    let row = null;
    let dbBroken = false;
    try {
      row = await this.listingRepo.findById(num);
    } catch (err) {
      dbBroken = true;
      if (this.logger) this.logger.warn('findById failed', { message: err.message });
    }

    if (row) {
      if (!this.statusesAllowed.includes(String(row.status))) {
        throw HttpError.notFound('This listing is no longer published.');
      }
      const [listing] = await this.hydrate([row]);
      return { listing, fixtures: false };
    }

    if (!row && this.fixturesActive) {
      const fixture = this.fixtures.byId(num);
      if (fixture) {
        const [listing] = await this.hydrate([fixture], { forceFixture: true });
        return { listing, fixtures: true };
      }
    }
    throw HttpError.notFound('This listing is no longer published.');
  }

  /**
   * Every live room at one property — the public page behind "See every room at …" on a
   * listing. A property with nothing on the market is a 404: a page that exists only to
   * say it is empty would be a link that goes nowhere.
   * @returns {Promise<Listing[]>}
   */
  async propertyRooms(propertyId) {
    const num = Number(propertyId);
    if (!Number.isFinite(num) || num <= 0) throw HttpError.notFound('That property does not exist.');
    const rows = await this.listingRepo.findLiveByProperty(num);
    if (!rows.length) throw HttpError.notFound('No rooms at that property are on the market right now.');
    return this.hydrate(rows);
  }

  /** Ids of live listings, used to resolve `latest` for the feed. */
  async latestIds(limit = 24) {
    const rows = await this.listingRepo.liveFeed({ limit });
    return rows.map((r) => Number(r.id));
  }

  async countLive() {
    if (!this.fixturesActive) return this.listingRepo.countLive();
    const dbCount = await this.listingRepo.countLive().catch(() => 0);
    return dbCount || this.fixtures.live().length;
  }

  /**
   * Live stock per property type, for the home rail's "Browse by type" rows.
   * @returns {Promise<Array<{slug:string,name:string,listings:number}>>}
   */
  async typeCounts(limit = 8) {
    try {
      return await this.listingRepo.liveTypeCounts(limit);
    } catch (err) {
      if (this.logger) this.logger.warn('type counts failed', { message: err.message });
      return [];
    }
  }

  /**
   * The live market's own rent range, which sets the Find rail's price slider.
   * Falls back to the fixture rows when the database is not the source of truth.
   * @returns {Promise<{min:number|null,max:number|null}>}
   */
  async rentBounds() {
    try {
      const bounds = await this.listingRepo.liveRentBounds();
      if (bounds.min !== null || !this.fixturesActive) return bounds;
    } catch (err) {
      if (this.logger) this.logger.warn('rent bounds failed', { message: err.message });
    }
    const rents = this.fixtures.live()
      .map((r) => Number(r.rent_zar)).filter((n) => Number.isFinite(n) && n > 0);
    return rents.length
      ? { min: Math.min(...rents), max: Math.max(...rents) }
      : { min: null, max: null };
  }

  /** Cities with stock, for the search sidebar datalist. */  async cities(limit = 24) {    try {
      const rows = await this.listingRepo.liveCities(limit);
      if (rows.length || !this.fixturesActive) return rows;
      const tally = new Map();
      for (const r of this.fixtures.live()) {
        const city = String(r.city || '').trim();
        if (!city) continue;
        tally.set(city, (tally.get(city) || 0) + 1);
      }
      return [...tally.entries()].map(([city, count]) => ({ city, listings: count })).slice(0, limit);
    } catch (err) {
      if (this.logger) this.logger.warn('cities failed', { message: err.message });
      return [];
    }
  }

  /** Same category, different listing — the "more like this" strip. */
  async similar(listing, { limit = 6 } = {}) {
    if (!listing) return [];
    const search = new SearchQuery({ cat: listing.categorySlug || undefined, type: undefined });
    search.perPage = limit + 3;
    const { items } = await this.paginate(search);
    return items.filter((i) => Number(i.id) !== Number(listing.id)).slice(0, limit);
  }
}

module.exports = ListingService;
