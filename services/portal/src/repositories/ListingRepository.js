'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * All listing SQL. The landlord-facing statements are every scoped by landlord_id — a portal
 * request can never read or mutate another landlord's row, even with a guessed id. The
 * `platform*` statements at the bottom are unscoped on purpose: they exist only behind
 * /internal/listings (§8.1), which the service guards with the shared internal token.
 */
class ListingRepository {
  static COLUMNS = [
    'type_id', 'property_id', 'title', 'description', 'address', 'city', 'lat', 'lng', 'capacity',
    'rooms',
    'bathrooms', 'area_sqm', 'rent_zar', 'deposit_zar', 'period', 'min_lease_months',
    'available_from', 'available_to', 'status', 'reject_reason',
    'approval_letter', 'approval_channels',
    // Hybrid pricing (docs/hybrid-pricing-brief.md §2–§4). `#pick` only writes a column the save
    // actually carries, so a listing form that knows nothing about offers cannot reset a floor.
    'pricing_mode', 'pricing_tier', 'price_floor_zar', 'auto_accept_zar', 'auto_reject_zar',
    'max_offer_rounds', 'offer_turn_hours', 'offer_collect_hours',
    // §6's ceiling, and the number a suggestion may not go above. Written by the same screen.
    'price_cap_zar',
  ];

  /**
   * The four reasons `listings.listing_price_history` allows, and the fallback for a caller that names
   * something else. Normalised here rather than trusted from the caller because the CHECK would refuse
   * the row outright, and a listing with no history is a listing that can never show a struck price —
   * the write failing loudly in a transaction nobody reads is the worse outcome.
   */
  static RENT_REASONS = ['listed', 'landlord', 'staff', 'suggestion'];

  static SELECT_COLUMNS = `
    l.*, t.name AS type_name, t.slug AS type_slug, t.description AS type_description,
    c.name AS category_name, c.slug AS category_slug, c.id AS category_id,
    (SELECT count(*) FROM listings.listing_photo p WHERE p.listing_id = l.id)::int AS photo_count,
    (SELECT count(*) FROM applications.application a WHERE a.listing_id = l.id)::int AS application_count,
    (SELECT count(*) FROM applications.application a
      WHERE a.listing_id = l.id AND a.status = 'pending')::int AS pending_application_count,
    -- The public Questions block's two numbers for this unit, so the listing row can offer the
    -- button without a per-row read. "Unanswered" is the same rule the dashboard band counts:
    -- a visible root question with no visible landlord reply under it.
    (SELECT count(*) FROM listings.listing_post p
      WHERE p.listing_id = l.id AND p.parent_id IS NULL AND p.status = 'visible')::int AS question_count,
    (SELECT count(*) FROM listings.listing_post p
      WHERE p.listing_id = l.id AND p.parent_id IS NULL AND p.status = 'visible'
        AND NOT EXISTS (SELECT 1 FROM listings.listing_post r
          WHERE r.parent_id = p.id AND r.status = 'visible' AND r.author_role = 'landlord'))::int AS unanswered_question_count,
    COALESCE((SELECT string_agg(a.name, ', ' ORDER BY a.name)
      FROM listings.listing_amenity la JOIN listings.amenity a ON a.id = la.amenity_id
      WHERE la.listing_id = l.id), '') AS amenity_names,
    -- The room's bed inventory, so the landlord list can say "2 of 3 free" without a second read.
    -- These are listings.room_inventory's own counts (the view Phase 3 already owns), not a copy.
    ri.beds AS room_beds, ri.available_beds, ri.occupied_beds, ri.reserved_beds, ri.held_beds,
    ri.room_state`;

  static FROM_SQL = `
    FROM listings.listing l
    LEFT JOIN listings.room_inventory ri ON ri.listing_id = l.id
    LEFT JOIN listings.taxonomy_type t ON t.id = l.type_id
    LEFT JOIN listings.taxonomy_category c ON c.id = t.category_id`;

  static SELECT_SQL = `SELECT ${ListingRepository.SELECT_COLUMNS} ${ListingRepository.FROM_SQL}`;

  /** §8.1 detail: the same row plus its photos, amenities and history as json, one round trip. */
  static PLATFORM_SELECT_SQL = `SELECT
    ${ListingRepository.SELECT_COLUMNS},
    COALESCE((SELECT json_agg(json_build_object('id', p.id, 'path', p.path, 'position', p.position)
                               ORDER BY p.position, p.id)
      FROM listings.listing_photo p WHERE p.listing_id = l.id), '[]'::json) AS photos,
    COALESCE((SELECT json_agg(json_build_object('id', a.id, 'name', a.name, 'slug', a.slug) ORDER BY a.name)
      FROM listings.listing_amenity la JOIN listings.amenity a ON a.id = la.amenity_id
      WHERE la.listing_id = l.id), '[]'::json) AS amenities,
    COALESCE((SELECT json_agg(json_build_object('id', h.id, 'from_status', h.from_status, 'to_status', h.to_status,
                                                'reason', h.reason, 'by_user_id', h.by_user_id, 'at', h.at)
                               ORDER BY h.at DESC, h.id DESC)
      FROM listings.status_history h WHERE h.listing_id = l.id), '[]'::json) AS status_history
    ${ListingRepository.FROM_SQL}`;

  static FIND_SQL = `${ListingRepository.SELECT_SQL}
    WHERE l.landlord_id = $1`;

  constructor(db) {
    this.db = db;
  }

  static #pick(values) {
    const cols = [];
    const params = [];
    for (const col of ListingRepository.COLUMNS) {
      if (Object.prototype.hasOwnProperty.call(values, col)) {
        cols.push(col);
        params.push(values[col]);
      }
    }
    return { cols, params };
  }

  async list(landlordId, { status } = {}) {
    const params = [landlordId];
    let sql = ListingRepository.FIND_SQL;
    if (status) {
      params.push(status);
      sql += ` AND l.status = $${params.length}`;
    }
    sql += ' ORDER BY l.updated_at DESC, l.id DESC';
    return this.db.all(sql, params);
  }

  async find(landlordId, listingId, client = null) {
    return this.db.one(`${ListingRepository.FIND_SQL} AND l.id = $2`, [landlordId, listingId], client);
  }

  async findBare(landlordId, listingId, client = null) {
    return this.db.one('SELECT * FROM listings.listing WHERE landlord_id = $1 AND id = $2', [landlordId, listingId], client);
  }

  async insert(landlordId, values, client = null) {
    const { cols, params } = ListingRepository.#pick(values);
    const columns = ['landlord_id', ...cols];
    const placeholders = columns.map((_, i) => `$${i + 1}`);
    const sql = `INSERT INTO listings.listing (${columns.join(', ')})
                 VALUES (${placeholders.join(', ')}) RETURNING *`;
    return this.db.one(sql, [landlordId, ...params], client);
  }

  async update(landlordId, listingId, values, client = null) {
    const { cols, params } = ListingRepository.#pick(values);
    if (!cols.length) return this.find(landlordId, listingId, client);
    const set = cols.map((c, i) => `${c} = $${i + 3}`).join(', ');
    const sql = `UPDATE listings.listing SET ${set}, updated_at = now()
                 WHERE landlord_id = $1 AND id = $2 RETURNING *`;
    return this.db.one(sql, [landlordId, listingId, ...params], client);
  }

  /**
   * The listing's own price history — the rows a promotion is measured against.
   *
   * Two statements in the caller's transaction, never one: closing the open row and opening the new
   * one have to be atomic, because a failure between them leaves a listing with no open price at all,
   * and "what does this unit cost, and since when" is exactly the question §3's struck-through figure
   * asks. `listing_price_history_one_open` (the partial unique index) is what stops a second writer
   * racing in between the two — it loses with an index error rather than writing a second open row.
   */
  async recordRent(listingId, { fromRent = null, rent, reason = 'landlord', note = '', by = null }, client = null) {
    if (!ListingRepository.RENT_REASONS.includes(reason)) reason = 'landlord';
    await this.db.all(
      'UPDATE listings.listing_price_history SET valid_until = now() WHERE listing_id = $1 AND valid_until IS NULL',
      [listingId], client,
    );
    return this.db.one(
      `INSERT INTO listings.listing_price_history
         (listing_id, rent_zar, from_rent_zar, reason, note, changed_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
      [listingId, rent, fromRent, reason, note, by], client,
    );
  }

  /** The open row: the price in force now, and since when. Null only for a listing never written. */
  async openRent(listingId, client = null) {
    return this.db.one(
      `SELECT * FROM listings.listing_price_history
        WHERE listing_id = $1 AND valid_until IS NULL ORDER BY valid_from DESC LIMIT 1`,
      [listingId], client,
    );
  }

  /**
   * The open rows for a set of listings, in one read.
   *
   * This is what lets a page of thirty promotions answer "how long has this rent been the price" in two
   * queries instead of thirty-one. `Promotion.strike` needs one `valid_from` per listing and nothing
   * else from the history table, so the map key is the listing id and the value is that row.
   *
   * @returns {Promise<Array<object>>} rows shaped like `openRent`'s; a listing with no history is absent
   */
  async openRents(listingIds = [], client = null) {
    const ids = (listingIds || []).map((v) => Number(v)).filter((v) => Number.isInteger(v) && v > 0);
    if (!ids.length) return [];
    return this.db.all(
      `SELECT * FROM listings.listing_price_history
        WHERE valid_until IS NULL AND listing_id = ANY($1::bigint[])
        ORDER BY valid_from DESC, id DESC`,
      [ids], client,
    );
  }

  /**
   * The rent that stood on this unit a given number of days ago — §6's "maximum change per week"
   * measured against the price rather than against whatever the arithmetic wanted.
   *
   * The row is found by the window it covers, not by a `valid_from` nearest before the moment:
   * `valid_from <= then AND (valid_until IS NULL OR valid_until > then)`. That distinction is the
   * whole answer. A landlord who repriced yesterday would otherwise be compared against the price
   * that came *after* the week began, and a suggestion that moves R 500 on top of a rise that already
   * moved R 900 in six days is exactly the "surge a person watches happen through a number they cannot
   * interpret" §6 says it must never be.
   *
   * Null when no window reaches that far back — a unit priced three days ago has no week-ago rent, and
   * `PriceSuggestion` prints the weekly rule as not applying rather than inventing a baseline.
   */
  async rentOn(listingId, { daysAgo = 7 } = {}, client = null) {
    const id = Number(listingId);
    if (!Number.isInteger(id) || id <= 0) return null;
    const back = Math.max(1, Math.min(Number(daysAgo) || 7, 365));
    return this.db.one(
      `SELECT * FROM listings.listing_price_history
        WHERE listing_id = $1
          AND valid_from <= now() - ($2::int * interval '1 day')
          AND (valid_until IS NULL OR valid_until > now() - ($2::int * interval '1 day'))
        ORDER BY valid_from DESC LIMIT 1`,
      [id, back], client,
    );
  }

  /** The landlord's own price trail, newest first — §7's "show how every price was worked out". */
  async rentHistory(listingId, { limit = 12 } = {}, client = null) {
    const cap = Math.max(1, Math.min(Number(limit) || 12, 50));
    return this.db.all(
      `SELECT * FROM listings.listing_price_history WHERE listing_id = $1
        ORDER BY valid_from DESC, id DESC LIMIT $2`,
      [listingId, cap], client,
    );
  }

  async statusCounts(landlordId) {
    const rows = await this.db.all(
      'SELECT status, count(*)::int AS n FROM listings.listing WHERE landlord_id = $1 GROUP BY status',
      [landlordId],
    );
    const out = { draft: 0, submitted: 0, live: 0, rejected: 0, deactivated: 0, total: 0 };
    for (const row of rows) {
      out[row.status] = row.n;
      out.total += row.n;
    }
    return out;
  }

  /** Own-listing ids, used to scope application queries. */
  async ids(landlordId) {
    const rows = await this.db.all('SELECT id FROM listings.listing WHERE landlord_id = $1', [landlordId]);
    return rows.map((r) => r.id);
  }

  /**
   * Titles and cities for a set of ids, still scoped to the landlord who owns them, in one read.
   * The rent ledger names every unit a stay runs on and would otherwise cost one query per stay; the
   * ownership filter stays in the SQL because a stay this host cannot see must not gain a label on
   * their page. Ids that are not theirs, or no longer there, simply miss the Map — the caller prints
   * `Listing #9` and the money still shows.
   */
  async labelsFor(landlordId, ids) {
    const list = (ids || []).map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0);
    if (!list.length) return new Map();
    const rows = await this.db.all(`
      SELECT id, title, city FROM listings.listing
       WHERE landlord_id = $1 AND id = ANY($2::bigint[])`, [landlordId, list]);
    return new Map(rows.map((row) => [String(row.id), row]));
  }

  async replaceAmenities(client, listingId, amenityIds) {
    await client.query('DELETE FROM listings.listing_amenity WHERE listing_id = $1', [listingId]);
    for (const amenityId of amenityIds) {
      await client.query(
        'INSERT INTO listings.listing_amenity (listing_id, amenity_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [listingId, amenityId],
      );
    }
    return amenityIds.length;
  }

  /**
   * Ownership-checked status transition + listings.status_history (CONTRACTS §5).
   * Pass `client` to join a caller's transaction; otherwise one is opened here.
   * Throws 404 when the row is not yours, 409 when it is not in `from`.
   *
   * `takenDownBy` is the staff member moderating a live listing away. It is the only
   * reason a deactivated row carries a `reject_reason`: a landlord who takes their own
   * listing down has nothing to read back, and must not be able to undo a takedown.
   */
  async transition(landlordId, listingId, { from, to, reason = null, byUserId = null, takenDownBy = null } = {}, client = null) {
    const step = async (cl) => {
      const current = await this.db.one(
        'SELECT * FROM listings.listing WHERE id = $1 AND landlord_id = $2 FOR UPDATE',
        [listingId, landlordId], cl,
      );
      if (!current) throw HttpError.notFound('You have no listing with that id');
      if (from && !from.includes(current.status)) {
        throw HttpError.conflict(`A listing that is ${current.status} cannot be moved to ${to}`);
      }
      const listing = await this.db.one(
        `UPDATE listings.listing
           SET status = $3,
               reject_reason = CASE WHEN $3 = 'rejected' THEN $4
                                    WHEN $3 = 'deactivated' THEN $5
                                    ELSE NULL END,
               taken_down_by = CASE WHEN $3 = 'deactivated' THEN $6::bigint ELSE NULL END,
               updated_at = now()
         WHERE id = $1 AND landlord_id = $2
         RETURNING *`,
        [listingId, landlordId, to, reason, to === 'deactivated' ? reason : null, takenDownBy], cl,
      );
      const history = await this.db.one(
        `INSERT INTO listings.status_history (listing_id, from_status, to_status, reason, by_user_id)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [listingId, current.status, to, reason, byUserId], cl,
      );
      return { listing, from: current.status, history };
    };
    return client ? step(client) : this.db.tx(step);
  }

  /** Reviewer names are hydrated from the identity API by ListingService (never SQL on `account`). */
  async history(landlordId, listingId) {
    return this.db.all(`
      SELECT h.* FROM listings.status_history h
      JOIN listings.listing l ON l.id = h.listing_id
      WHERE l.landlord_id = $1 AND h.listing_id = $2
      ORDER BY h.at DESC, h.id DESC`, [landlordId, listingId]);
  }

  // ------------------------------------------------- platform reads (§8.1 only)

  static #platformWhere({ status, q }) {
    const where = [];
    const params = [];
    if (status && status !== 'all') {
      params.push(status);
      where.push(`l.status = $${params.length}`);
    }
    if (q) {
      params.push(`%${q}%`);
      where.push(`(l.title ILIKE $${params.length} OR l.city ILIKE $${params.length} OR l.address ILIKE $${params.length})`);
    }
    return { sql: where.length ? ` WHERE ${where.join(' AND ')}` : '', params };
  }

  async platformList({ status = '', q = '', limit = 50, offset = 0, order = 'fifo' } = {}) {
    const { sql, params } = ListingRepository.#platformWhere({ status, q });
    const sort = order === 'recent' ? 'l.updated_at DESC' : 'l.updated_at ASC';
    return this.db.all(
      `${ListingRepository.SELECT_SQL}${sql} ORDER BY ${sort}, l.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, Number(limit) || 50, Number(offset) || 0],
    );
  }

  async platformCount({ status = '', q = '' } = {}) {
    const { sql, params } = ListingRepository.#platformWhere({ status, q });
    const row = await this.db.one(`SELECT count(*)::int AS n FROM listings.listing l${sql}`, params);
    return row ? Number(row.n) : 0;
  }

  /** One listing with its photos, amenity names and full status history, in one round trip. */
  async platformDetail(listingId) {
    return this.db.one(`${ListingRepository.PLATFORM_SELECT_SQL} WHERE l.id = $1`, [listingId]);
  }
}

module.exports = { ListingRepository };
