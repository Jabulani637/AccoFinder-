'use strict';

/**
 * All promotion SQL — `listings.promotion`, the window a listing's price is discounted for.
 *
 * Two shapes are worth naming before the methods:
 *
 * - **Every landlord-facing statement joins `listings.listing`.** A promotion row has no
 *   `landlord_id` of its own; its owner is whoever owns the unit it discounts. Joining on every read
 *   and every write means a guessed promotion id on somebody else's listing answers "no such
 *   promotion" rather than reaching it, and the id never has to be trusted to be paired with the
 *   right landlord elsewhere.
 * - **Nothing here knows about today.** `scheduled` / `live` / `ended` are derived in
 *   `Promotion.state()` from `starts_on`, `ends_on` and `cancelled_at`, because this deployment has no
 *   job to flip a status column (docs/hybrid-pricing-brief.md §4 settled the doctrine in phase 1). The
 *   only state this repository writes is `cancelled_at`, and only because a person pressed a button.
 *
 * The `platform*` statements at the bottom are unscoped on purpose, exactly as in
 * `ListingRepository`: they exist only behind portal's `/internal/…` routes for `services/web`, which
 * the shared internal token guards, and they are what lets a search page read one price per card
 * without one request per result.
 */
class PromotionRepository {
  static COLUMNS = ['kind', 'label', 'off_zar', 'off_pct', 'starts_on', 'ends_on'];

  /** The promotion, and the six listing columns every rule about it is measured against. */
  static SELECT = `
    p.*,
    l.landlord_id, l.title AS listing_title, l.city AS listing_city, l.status AS listing_status,
    l.rent_zar AS listing_rent_zar, l.price_floor_zar AS listing_floor_zar,
    l.pricing_tier AS listing_pricing_tier, l.available_from AS listing_available_from`;

  static FROM = `
    FROM listings.promotion p
    JOIN listings.listing l ON l.id = p.listing_id`;

  constructor(db) {
    this.db = db;
  }

  static #pick(values) {
    const cols = [];
    const params = [];
    for (const col of PromotionRepository.COLUMNS) {
      if (Object.prototype.hasOwnProperty.call(values, col)) {
        cols.push(col);
        params.push(values[col]);
      }
    }
    return { cols, params };
  }

  /** One promotion, scoped to the landlord who owns its unit. @returns {Promise<object|null>} */
  async find(landlordId, id, client = null) {
    return this.db.one(`SELECT ${PromotionRepository.SELECT} ${PromotionRepository.FROM}
                        WHERE l.landlord_id = $1 AND p.id = $2`, [landlordId, id], client);
  }

  /**
   * A landlord's promotions, newest window first. `listingId` narrows to one unit; `kindsOf` and
   * `states` are filtered in the service rather than here, because a state is a date comparison the
   * database would have to repeat in SQL every time the rule changed in one place.
   */
  async list(landlordId, { listingId = null } = {}, client = null) {
    const params = [landlordId];
    let sql = `SELECT ${PromotionRepository.SELECT} ${PromotionRepository.FROM} WHERE l.landlord_id = $1`;
    if (listingId) {
      params.push(listingId);
      sql += ` AND p.listing_id = $${params.length}`;
    }
    // A scheduled window someone has not cancelled yet is the row a landlord is most likely to be
    // editing, so it sorts first; after that, whatever they did most recently.
    sql += ' ORDER BY (p.cancelled_at IS NULL AND p.starts_on > CURRENT_DATE) DESC, p.starts_on DESC, p.id DESC';
    return this.db.all(sql, params, client);
  }

  /**
   * Lock the unit before the overlap guard reads it.
   *
   * `forListing()` under READ COMMITTED cannot see a window another save is about to commit, so
   * the read-then-insert pair was a check two simultaneous saves both passed. Locking the listing
   * row inside the caller's transaction makes the second save wait and then see the first.
   */
  async lockListing(listingId, client) {
    await this.db.query('SELECT id FROM listings.listing WHERE id = $1 FOR UPDATE', [listingId], client);
  }

  /** Every window on one unit, open rows included: the overlap guard reads this and answers in days. */
  async forListing(listingId, client = null) {
    return this.db.all(`SELECT ${PromotionRepository.SELECT} ${PromotionRepository.FROM}
                        WHERE p.listing_id = $1 ORDER BY p.starts_on, p.id`, [listingId], client);
  }

  async insert(listingId, values, createdBy = null, client = null) {
    const { cols, params } = PromotionRepository.#pick(values);
    const columns = ['listing_id', ...cols, 'created_by'];
    const placeholders = columns.map((_, i) => `$${i + 1}`);
    const sql = `INSERT INTO listings.promotion (${columns.join(', ')})
                 VALUES (${placeholders.join(', ')}) RETURNING id`;
    const row = await this.db.one(sql, [listingId, ...params, createdBy], client);
    return this.findListingRow(row.id, listingId, client);
  }

  /** The landlord-scoped read, re-run by listing id so a write cannot echo back an unscoped row. */
  async findListingRow(id, listingId, client = null) {
    return this.db.one(`SELECT ${PromotionRepository.SELECT} ${PromotionRepository.FROM}
                        WHERE p.id = $1 AND p.listing_id = $2`, [id, listingId], client);
  }

  async update(landlordId, id, values, client = null) {
    const { cols, params } = PromotionRepository.#pick(values);
    if (!cols.length) return this.find(landlordId, id, client);
    const set = cols.map((c, i) => `${c} = $${i + 3}`).join(', ');
    const sql = `UPDATE listings.promotion p SET ${set}, updated_at = now()
                 FROM listings.listing l
                 WHERE p.id = $1 AND l.id = p.listing_id AND l.landlord_id = $2
                 RETURNING p.id`;
    const row = await this.db.one(sql, [id, landlordId, ...params], client);
    if (!row) return null;
    return this.find(landlordId, id, client);
  }

  /**
   * Cancel: one row, only if it is the landlord's and only if a person has not already cancelled it.
   * @returns {Promise<object|null>} the row, or null when nothing moved
   */
  async cancel(landlordId, id, client = null) {
    const row = await this.db.one(`
      UPDATE listings.promotion p SET cancelled_at = now(), updated_at = now()
      FROM listings.listing l
      WHERE p.id = $1 AND l.id = p.listing_id AND l.landlord_id = $2 AND p.cancelled_at IS NULL
      RETURNING p.id`, [id, landlordId], client);
    if (!row) return null;
    return this.find(landlordId, id, client);
  }

  // ------------------------------------------------------- unscoped (services/web, /internal)

  /**
   * The windows on a set of listings, in one round trip: what a search page of thirty cards asks for.
   *
   * Deliberately not filtered by date. Whether a window is live today, and what it does to the price
   * a seeker reads, is `Promotion`'s answer and `ListingService`'s clamp; handing web only the rows
   * that this service's clock liked at read time would put a second copy of that rule in a second
   * service, and the two would drift the first time one of them learned about a leap month.
   */
  async platformForListings(listingIds) {
    const ids = (listingIds || []).map((v) => Number(v)).filter((v) => Number.isFinite(v) && v > 0);
    if (!ids.length) return [];
    const rows = await this.db.all(`SELECT ${PromotionRepository.SELECT} ${PromotionRepository.FROM}
                                    WHERE p.listing_id = ANY($1::bigint[])`, [ids]);
    return rows;
  }

  /** One listing's windows, unscoped, behind `/internal/listings/:id/promotions`. */
  async platformForListing(listingId) {
    return this.db.all(`SELECT ${PromotionRepository.SELECT} ${PromotionRepository.FROM}
                        WHERE p.listing_id = $1 ORDER BY p.starts_on, p.id`, [listingId]);
  }
}

module.exports = { PromotionRepository };
