'use strict';

const SearchQuery = require('../models/SearchQuery');
const Proximity = require('../core/Proximity');

/**
 * "Can a seeker still get into this place?" — answered from the row plus `listings.room_inventory`,
 * so a search page of twenty-four cards costs no call to portal.
 *
 * The bed is the unit of availability: a room is open while at least one bed is free, reserved when
 * every free bed has been claimed by a 72-hour hold, and taken once the beds are lived in. A unit
 * with no beds at all (a whole flat) is open until its one accepted application, then taken — that
 * is the `ri.beds = 0` branch, and it also covers fixtures and listings whose inventory row has not
 * been written.
 *
 * `closed` is the honest answer for a room that has beds and free ones are none, but none of the
 * taken ones is a person or a hold either: every bed is out of service.
 */
const OCCUPANCY_SQL = `CASE
             WHEN ri.listing_id IS NULL OR ri.beds = 0 THEN
               CASE WHEN EXISTS (SELECT 1 FROM applications.application ap
                                  WHERE ap.listing_id = l.id AND ap.status = 'accepted')
                    THEN 'taken' ELSE 'open' END
             WHEN ri.room_state = 'under_maintenance' THEN 'closed'
             WHEN ri.available_beds > 0 THEN 'open'
             WHEN ri.occupied_beds >= ri.beds THEN 'taken'
             WHEN (ri.reserved_beds + ri.held_beds) > 0 THEN 'reserved'
             ELSE 'closed'
           END`;

/**
 * ListingRepository — SQL only, for the read-only `listings` schema.
 *
 * services/web never writes here: landlords own listing rows (services/portal)
 * and `status` transitions belong to services/staff. Every filter value from
 * SearchQuery is bound as a parameter; LIKE patterns are escaped so a search for
 * `100%` cannot turn into a wildcard.
 *
 * Every read goes through `listings.unit_location` for where a listing *is*. That view is
 * the platform's single answer — a unit's own pin, or the pin of the property it stands on
 * — so the map, the distance column and the proximity filter cannot each decide for
 * themselves which of the two numbers to use.
 */
class ListingRepository {
  static STATUSES = ['draft', 'submitted', 'live', 'rejected', 'deactivated'];
  static ORDER_SQL = {
    recent: 'l.created_at DESC, l.id DESC',
    price_asc: 'l.rent_zar ASC, l.id DESC',
    price_desc: 'l.rent_zar DESC, l.id DESC',
    // `distance_km` is an output column of the SELECT below, which Postgres lets ORDER BY
    // name. A unit with no pin anywhere is last, not dropped: an unmapped listing still
    // deserves to be found by the other filters, and silently vanishing one is worse than
    // showing it out of order.
    distance: 'distance_km ASC NULLS LAST, l.id DESC',
  };

  /** The columns of every read, up to but excluding FROM. */
  static COLUMNS = `
    SELECT l.id, l.landlord_id, l.type_id, l.title, l.description, l.capacity, l.rooms, l.bathrooms,
           l.area_sqm, l.rent_zar, l.deposit_zar, l.period, l.min_lease_months,
           l.pricing_mode,
           l.available_from, l.available_to, l.status, l.created_at, l.updated_at,
           ul.lat, ul.lng, ul.address, ul.city, ul.suburb, ul.postal_code,
           ul.property_id, ul.property_name,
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
           ), '[]'::jsonb) AS photos,
           ri.beds AS room_beds, ri.available_beds, ri.occupied_beds, ri.reserved_beds,
           ri.held_beds, ri.room_state, ri.room_number,
           ${OCCUPANCY_SQL} AS occupancy_status`;

  /**
   * `ul` is `listings.unit_location` — a unit's own pin, or the pin of the property it
   * stands on. Both the page and the count read through it, so a search cannot count rows
   * the map then refuses to place.
   */
  static FROM_SQL = `
    FROM listings.listing l
    LEFT JOIN listings.unit_location ul ON ul.listing_id = l.id
    LEFT JOIN listings.room_inventory ri ON ri.listing_id = l.id
    LEFT JOIN listings.taxonomy_type t ON t.id = l.type_id
    LEFT JOIN listings.taxonomy_category cat ON cat.id = t.category_id`;

  static SELECT = `${ListingRepository.COLUMNS}${ListingRepository.FROM_SQL}`;

  /**
   * The SELECT for one search. With a pin in play the distance column is added, and it
   * reads $1 and $2 — which is why `buildWhere` is told how many params the SELECT already
   * holds rather than assuming it is first.
   * @param {SearchQuery} query
   */
  static selectFor(query) {
    const distance = query && query.near
      ? `,\n           ${Proximity.distanceSql((i) => `$${i + 1}`)} AS distance_km`
      : '';
    return `${ListingRepository.COLUMNS}${distance}${ListingRepository.FROM_SQL}`;
  }

  /** @param {{db, logger?: object}} deps */
  constructor({ db, logger }) {
    this.db = db;
    this.logger = logger;
  }

  /**
   * Turns a validated SearchQuery into WHERE fragments + params.
   * @param {SearchQuery} query
   * @param {{statuses?: string[], firstIndex?: number}} opts `firstIndex` is how many
   *        params the SELECT already holds, so the two never collide on a number.
   */
  buildWhere(query, opts = {}) {
    const statuses = opts.statuses || ['live'];
    const held = Math.max(0, Number(opts.firstIndex) || 0);
    const where = [`l.status = ANY($${held + 1}::text[])`];
    const params = [statuses];

    const add = (clause, value) => {
      params.push(value);
      where.push(clause.replace('?', `$${held + params.length}`));
    };

    if (query.cat) add('cat.slug = ?', query.cat);
    if (query.types.length) add('t.slug = ANY(?::text[])', query.types);
    if (query.city) add('lower(ul.city) = lower(?)', query.city);
    if (query.term) {
      const pattern = `%${ListingRepository.likeEscape(query.term)}%`;
      const startIndex = held + params.length + 1;
      params.push(pattern, pattern, pattern, pattern);
      const clauses = [
        `l.title ILIKE $${startIndex} ESCAPE '\\'`,
        `l.description ILIKE $${startIndex + 1} ESCAPE '\\'`,
        `ul.address ILIKE $${startIndex + 2} ESCAPE '\\'`,
        // The box promises suburbs; an address string usually repeats the suburb, but "the
        // place" is its own column and a suburb must match even when the street does not.
        `ul.suburb ILIKE $${startIndex + 3} ESCAPE '\\'`,
      ];
      // "People": ids resolved from the identity directory by ListingService. No ids (or
      // identity down) means the text half stands on its own.
      if (query.landlordIds && query.landlordIds.length) {
        params.push(query.landlordIds);
        clauses.push(`l.landlord_id = ANY($${startIndex + 4}::bigint[])`);
      }
      where.push(`(${clauses.join('\n        OR ')})`);
    }
    if (query.min !== null) add('l.rent_zar >= ?', query.min);
    if (query.max !== null) add('l.rent_zar <= ?', query.max);
    if (query.lease !== null) add('l.min_lease_months <= ?', query.lease);
    if (query.capacity !== null) add('l.capacity >= ?', query.capacity);
    if (query.rooms !== null) add('l.rooms >= ?', query.rooms);
    /**
     * "Within R km of this pin". The box is what the (lat, lng) index can serve; the
     * circle is the answer. Both come from Proximity.filter, so a row cannot fall inside
     * one and outside the other.
     */
    if (query.near) {
      const filter = Proximity.filter(query.near, query.radius);
      if (filter) {
        const base = held + params.length;
        params.push(...filter.values);
        where.push(filter.sql((i) => `$${base + i + 1}`));
      }
    }
    if (query.available) {
      // "Free ON that day" is the calendar's answer, not the advertised date's. A unit can honestly
      // be free by the 10th and still be under renovation on the 10th, and only the second is what a
      // seeker standing there that month needs. AvailabilityService chains the same blocks forward
      // in JS; for any day at or after max(available_from, today) the two agree, which is what
      // test/availability-filter.test.js asserts rather than assumes.
      const on = held + params.length + 1;
      params.push(query.available);
      where.push(`(l.available_from <= $${on}::date
        AND (l.available_to IS NULL OR l.available_to >= $${on}::date)
        AND NOT EXISTS (SELECT 1 FROM listings.listing_block b
                         WHERE b.listing_id = l.id
                           AND b.starts_on <= $${on}::date
                           AND b.ends_on >= $${on}::date))`);
    }
    // A free bed is what a seeker can act on, so a search shows open rooms by default. The deliberate
    // "include taken" toggle widens it: full rooms stay visible with their badge and no Apply, so a
    // seeker who remembered a place can see that it is full rather than believe it vanished.
    if (!query.taken) where.push(`(${OCCUPANCY_SQL}) = 'open'`);

    return { sql: where.join(' AND '), params };
  }

  /**
   * Filtered page of listings + the total for pagination + the rent spread of the
   * whole filtered set (the Find heading's "from R…" line, which must survive paging).
   * @param {SearchQuery} query
   */
  async paginate(query) {
    // A search from a pin spends $1 and $2 on that pin, because the distance column in the
    // SELECT reads it. The count has no such column, so it starts at $1 — which is why the
    // two are built separately instead of one list being sliced to fit both.
    const pin = query.near ? [query.near.lat, query.near.lng] : [];
    const where = this.buildWhere(query, { firstIndex: pin.length });
    const countWhere = this.buildWhere(query);
    const order = ListingRepository.ORDER_SQL[query.sort] || ListingRepository.ORDER_SQL.recent;

    const countSql = `
      SELECT count(*) AS total, min(l.rent_zar) AS min_rent, max(l.rent_zar) AS max_rent
      ${ListingRepository.FROM_SQL}
      WHERE ${countWhere.sql}`;
    const tally = await this.db.one(countSql, countWhere.params);
    const total = Number(tally && tally.total) || 0;
    const rents = { minRent: ListingRepository.money(tally && tally.min_rent), maxRent: ListingRepository.money(tally && tally.max_rent) };
    if (!total) return { rows: [], total: 0, ...rents };

    const params = [...pin, ...where.params];
    const limitIndex = params.length + 1;
    const offsetIndex = params.length + 2;
    const rows = await this.db.all(
      `${ListingRepository.selectFor(query)} WHERE ${where.sql} ORDER BY ${order} LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      [...params, query.limit ?? query.perPage, query.offset],
    );
    return { rows, total, ...rents };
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

  /**
   * Every live room at one property, in room-number order. `unit_location` answers which
   * property a unit belongs to (its own row, or its building's), so this is the same
   * membership rule the map and the search already use. Rooms without a number sort last
   * rather than first, so a numbered grid reads 001, 002, … and the unnamed tail follows.
   */
  async findLiveByProperty(propertyId) {
    const num = Number(propertyId);
    if (!Number.isFinite(num) || num <= 0) return [];
    return this.db.all(
      `${ListingRepository.SELECT} WHERE ul.property_id = $1 AND l.status = 'live'
       ORDER BY NULLIF(btrim(ri.room_number), ''), l.id`,
      [Math.trunc(num)],
    );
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

  /**
   * Distinct cities with live stock — powers the search city datalist.
   *
   * Read through `unit_location`, because a unit whose own city cell is empty stands in a
   * city the property row names. Counting only what the unit repeats would leave that city
   * out of the list a seeker uses to find it.
   */
  async liveCities(limit = 30) {
    return this.db.all(`
      SELECT ul.city AS city, count(*) AS listings
      FROM listings.listing l
      JOIN listings.unit_location ul ON ul.listing_id = l.id
      WHERE l.status = 'live' AND COALESCE(ul.city, '') <> ''
      GROUP BY ul.city ORDER BY count(*) DESC, ul.city ASC LIMIT $1`, [Math.max(1, Math.min(100, limit))]);
  }

  /**
   * Live stock per property type — the home rail's "Browse by type" rows (the hi-fi
   * shows Rooms 42 / Apartments 67 / Houses 23 / Student housing 31). The taxonomy
   * holds 71 types and most have no stock, so only types with at least one live
   * listing are returned: a rail of 71 zeros is not navigation.
   */
  async liveTypeCounts(limit = 8) {
    return this.db.all(`
      SELECT t.slug, t.name, count(l.id) AS listings
      FROM listings.taxonomy_type t
      JOIN listings.listing l ON l.type_id = t.id AND l.status = 'live'
      GROUP BY t.id, t.slug, t.name
      ORDER BY count(l.id) DESC, t.name ASC LIMIT $1`, [Math.max(1, Math.min(24, limit))]);
  }

  /**
   * Cheapest and dearest live rent — the two ends of the Find rail's price slider,
   * so the slider's bounds are the market's own range rather than invented numbers.
   * @returns {Promise<{min: number|null, max: number|null}>}
   */
  async liveRentBounds() {
    const rows = await this.db.all(
      "SELECT min(rent_zar) AS lo, max(rent_zar) AS hi FROM listings.listing WHERE status = 'live' AND rent_zar > 0",
    );
    const row = rows[0] || {};
    return { min: row.lo === null ? null : Number(row.lo), max: row.hi === null ? null : Number(row.hi) };
  }

  /** numeric(12,2) comes back as a string; the view wants a plain integer rent. */
  static money(value) {
    if (value === null || value === undefined) return null;
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n) : null;
  }

  /** Escapes LIKE wildcards the user typed. */
  static likeEscape(value) {
    return String(value).replace(/[\\%_]/g, (ch) => `\\${ch}`);
  }
}

module.exports = ListingRepository;
