'use strict';

const SearchQuery = require('../models/SearchQuery');

/**
 * ListingRepository — SQL only, for the read-only `listings` schema.
 *
 * services/web never writes here: landlords own listing rows (services/portal)
 * and `status` transitions belong to services/staff. Every filter value from
 * SearchQuery is bound as a parameter; LIKE patterns are escaped so a search for
 * `100%` cannot turn into a wildcard.
 */
class ListingRepository {
  static STATUSES = ['draft', 'submitted', 'live', 'rejected', 'deactivated'];
  static ORDER_SQL = {
    recent: 'l.created_at DESC, l.id DESC',
    price_asc: 'l.rent_zar ASC, l.id DESC',
    price_desc: 'l.rent_zar DESC, l.id DESC',
  };

  static SELECT = `
    SELECT l.id, l.landlord_id, l.type_id, l.title, l.description, l.address, l.city,
           l.lat, l.lng, l.capacity, l.rooms, l.bathrooms, l.area_sqm,
           l.rent_zar, l.deposit_zar, l.period, l.min_lease_months,
           l.available_from, l.available_to, l.status, l.created_at, l.updated_at,
           cat.slug AS category_slug, cat.name AS category_name,
           t.slug   AS type_slug,   t.name   AS type_name,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object('slug', a.slug, 'name', a.name) ORDER BY a.name)
             FROM listings.listing_amenity la
             JOIN listings.amenity a ON a.id = la.amenity_id
             WHERE la.listing_id = l.id
           ), '[]'::jsonb) AS amenities,
           COALESCE((
             SELECT jsonb_agg(jsonb_build_object('path', p.path, 'position', p.position) ORDER BY p.position)
             FROM listings.listing_photo p
             WHERE p.listing_id = l.id
           ), '[]'::jsonb) AS photos
    FROM listings.listing l
    LEFT JOIN listings.taxonomy_type t ON t.id = l.type_id
    LEFT JOIN listings.taxonomy_category cat ON cat.id = t.category_id`;

  /** @param {{db, logger?: object}} deps */
  constructor({ db, logger }) {
    this.db = db;
    this.logger = logger;
  }

  /**
   * Turns a validated SearchQuery into WHERE fragments + params.
   * @param {SearchQuery} query
   * @param {{statuses?: string[]}} opts
   */
  buildWhere(query, opts = {}) {
    const statuses = opts.statuses || ['live'];
    const where = ['l.status = ANY($1::text[])'];
    const params = [statuses];

    const add = (clause, value) => {
      params.push(value);
      where.push(clause.replace('?', `$${params.length}`));
    };

    if (query.cat) add('cat.slug = ?', query.cat);
    if (query.type) add('t.slug = ?', query.type);
    if (query.city) add('lower(l.city) = lower(?)', query.city);
    if (query.term) {
      const pattern = `%${ListingRepository.likeEscape(query.term)}%`;
      const startIndex = params.length + 1;
      params.push(pattern, pattern, pattern);
      where.push(`(l.title ILIKE $${startIndex} ESCAPE '\\'
        OR l.description ILIKE $${startIndex + 1} ESCAPE '\\'
        OR l.address ILIKE $${startIndex + 2} ESCAPE '\\')`);
    }
    if (query.min !== null) add('l.rent_zar >= ?', query.min);
    if (query.max !== null) add('l.rent_zar <= ?', query.max);
    if (query.lease !== null) add('l.min_lease_months <= ?', query.lease);
    if (query.capacity !== null) add('l.capacity >= ?', query.capacity);

    return { sql: where.join(' AND '), params };
  }

  /**
   * Filtered page of listings + the total for pagination.
   * @param {SearchQuery} query
   */
  async paginate(query) {
    const { sql, params } = this.buildWhere(query);
    const order = ListingRepository.ORDER_SQL[query.sort] || ListingRepository.ORDER_SQL.recent;

    const countSql = `
      SELECT count(*) AS total
      FROM listings.listing l
      LEFT JOIN listings.taxonomy_type t ON t.id = l.type_id
      LEFT JOIN listings.taxonomy_category cat ON cat.id = t.category_id
      WHERE ${sql}`;
    const total = Number(await this.db.value(countSql, params)) || 0;
    if (!total) return { rows: [], total: 0 };

    const limitIndex = params.length + 1;
    const offsetIndex = params.length + 2;
    const rows = await this.db.all(
      `${ListingRepository.SELECT} WHERE ${sql} ORDER BY ${order} LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      [...params, query.limit ?? query.perPage, query.offset],
    );
    return { rows, total };
  }

  /** Home feed convenience: newest live listings. */
  async liveFeed({ limit = 24, offset = 0 } = {}) {
    return this.db.all(`${ListingRepository.SELECT} WHERE l.status = 'live' ORDER BY ${ListingRepository.ORDER_SQL.recent} LIMIT $1 OFFSET $2`,
      [Math.max(1, Math.min(60, Number(limit) || 24)), Math.max(0, Number(offset) || 0)]);
  }

  /** One listing at any status (the service decides what is viewable). */
  async findById(id) {
    const num = Number(id);
    if (!Number.isFinite(num) || num <= 0) return null;
    return this.db.one(`${ListingRepository.SELECT} WHERE l.id = $1`, [Math.trunc(num)]);
  }

  /** Ids used by the "similar listings" strip; live only. */
  async findLiveByIds(ids) {
    const clean = [...new Set((ids || []).map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0))].slice(0, 24);
    if (!clean.length) return [];
    return this.db.all(`${ListingRepository.SELECT} WHERE l.id = ANY($1::bigint[]) AND l.status = 'live'`, [clean]);
  }

  async countLive() {
    return Number(await this.db.value("SELECT count(*) FROM listings.listing WHERE status = 'live'")) || 0;
  }

  /** Distinct cities with live stock — powers the search city datalist. */
  async liveCities(limit = 30) {
    return this.db.all(`
      SELECT city, count(*) AS listings
      FROM listings.listing
      WHERE status = 'live' AND city <> ''
      GROUP BY city ORDER BY count(*) DESC, city ASC LIMIT $1`, [Math.max(1, Math.min(100, limit))]);
  }

  /** Escapes LIKE wildcards the user typed. */
  static likeEscape(value) {
    return String(value).replace(/[\\%_]/g, (ch) => `\\${ch}`);
  }
}

module.exports = ListingRepository;
