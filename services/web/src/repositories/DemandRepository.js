'use strict';

/**
 * DemandRepository — SQL only, for `listings.listing_demand_event`: the two things a seeker does to a
 * place they are interested in, which are the whole of what brief §6 calls demand.
 *
 * The table lives in the `listings` schema — the landlord service's own — and this is the one row in
 * that schema services/web is allowed to write. It is worth the exception: the fact being stored is the
 * *seeker's* act on the *public* page, so waiting for portal to record it would mean a round trip
 * through a service that is not in the request. `db-apply.js` re-issues
 * `GRANT … ON ALL TABLES IN SCHEMA listings TO acco_service` after every apply, so this table needs no
 * grant work of its own; `core/Db.js` keeps the sentence about what the role may now write.
 *
 * Both writes are `ON CONFLICT … DO NOTHING`, which is the whole deduplication rule:
 *
 * - a **view** counts once per seeker per listing per day, because somebody who pages back through six
 *   cards in one evening is one interested seeker. The conflict target names the index's predicate —
 *   `WHERE kind = 'view'` — because Postgres only infers a partial unique index when the target says so.
 * - a **save** is a state, not an event: `kind = 'save'` is unique per (listing, seeker), so saving
 *   twice is still one save and un-saving is a DELETE rather than a second row.
 *
 * Neither write takes a `day` from the clock in JavaScript: the column defaults to `CURRENT_DATE`, so
 * "today" is Postgres's answer in one place — not the app server's timezone here and the database's
 * there. Brief §6's aggregate over those days is read by the landlord service, which owns this schema.
 */
class DemandRepository {
  /** @param {{db: object, logger?: object}} deps */
  constructor({ db, logger }) {
    this.db = db;
    this.logger = logger ? logger.child('demand') : null;
  }

  /**
   * One view, or nothing if this seeker already viewed this unit today.
   *
   * @returns {Promise<boolean>} true when the row was new — i.e. when this view counts as a seeker
   */
  async recordView(listingId, userId) {
    const ids = DemandRepository.pair(listingId, userId);
    if (!ids) return false;
    const { rows } = await this.db.query(
      `INSERT INTO listings.listing_demand_event (listing_id, user_id, kind)
       VALUES ($1, $2, 'view')
       ON CONFLICT (listing_id, user_id, day) WHERE kind = 'view' DO NOTHING
       RETURNING id`,
      [ids.listingId, ids.userId],
    );
    return Boolean(rows && rows.length);
  }

  /**
   * One save, or nothing if this seeker already holds this unit.
   *
   * @returns {Promise<boolean>} true when the row was new
   */
  async addSave(listingId, userId) {
    const ids = DemandRepository.pair(listingId, userId);
    if (!ids) return false;
    const { rows } = await this.db.query(
      `INSERT INTO listings.listing_demand_event (listing_id, user_id, kind)
       VALUES ($1, $2, 'save')
       ON CONFLICT (listing_id, user_id) WHERE kind = 'save' DO NOTHING
       RETURNING id`,
      [ids.listingId, ids.userId],
    );
    return Boolean(rows && rows.length);
  }

  /**
   * @returns {Promise<boolean>} true when a save was actually removed — so the caller can tell
   *   "unsaved" from "there was nothing to unsave", which are different sentences on a page.
   */
  async removeSave(listingId, userId) {
    const ids = DemandRepository.pair(listingId, userId);
    if (!ids) return false;
    const { rowCount } = await this.db.query(
      `DELETE FROM listings.listing_demand_event
        WHERE listing_id = $1 AND user_id = $2 AND kind = 'save'`,
      [ids.listingId, ids.userId],
    );
    return Number(rowCount || 0) > 0;
  }

  /** @returns {Promise<boolean>} */
  async isSaved(listingId, userId) {
    const ids = DemandRepository.pair(listingId, userId);
    if (!ids) return false;
    const row = await this.db.one(
      `SELECT 1 AS held FROM listings.listing_demand_event
        WHERE listing_id = $1 AND user_id = $2 AND kind = 'save'`,
      [ids.listingId, ids.userId],
    );
    return Boolean(row);
  }

  /** The ids on this page that this seeker has saved — one query for a whole deck of cards.
   *
   * @param {number|string|Array} listingIds
   * @returns {Promise<Set<number>>}
   */
  async savesFor(listingIds, userId) {
    const ids = DemandRepository.idList(listingIds);
    const who = Number(userId);
    if (!ids.length || !Number.isInteger(who) || who <= 0) return new Set();
    const rows = await this.db.all(
      `SELECT listing_id FROM listings.listing_demand_event
        WHERE user_id = $1 AND kind = 'save' AND listing_id = ANY($2::bigint[])`,
      [who, ids],
    );
    return new Set(rows.map((row) => Number(row.listing_id)));
  }

  /**
   * This seeker's own shortlist, most recently saved first — the units §5's comparison view may read.
   *
   * `user_id` is the only scope, and `kind = 'save'` is the same clause the partial unique index
   * declares, so this reads the state the heart writes and nothing else: a view is not a save, a save
   * somebody else made on the same unit is not this page's, and a unit the seeker un-saved is gone
   * because `removeSave` deletes the row rather than marking it.
   *
   * Ordered by when it was saved rather than by anything about the unit, because the question this
   * page answers is "the places I put aside, side by side" — the ranking is what `Compare` does after
   * it has the rows, and a read that pre-ranked them would put two answers to one question in the
   * system.
   *
   * The cap is a bind and it is clamped, because the caller is a four-unit comparison and not a way to
   * dump a person's bookmarks.
   *
   * @returns {Promise<Array<{listing_id: string, saved_at: Date}>>}
   */
  async savedFor(userId, { limit = 12 } = {}) {
    const who = Number(userId);
    if (!Number.isInteger(who) || who <= 0) return [];
    return this.db.all(
      `SELECT listing_id, created_at AS saved_at FROM listings.listing_demand_event
        WHERE user_id = $1 AND kind = 'save'
        ORDER BY created_at DESC, id DESC
        LIMIT $2`,
      [who, Math.min(24, Math.max(1, Number(limit) || 12))],
    );
  }

  // ============================================================ helpers

  /** A (listing, seeker) pair, or null when either half is not a positive integer. */
  static pair(listingId, userId) {
    const a = Number(listingId);
    const b = Number(userId);
    if (!Number.isInteger(a) || a <= 0 || !Number.isInteger(b) || b <= 0) return null;
    return { listingId: a, userId: b };
  }

  /** Ids bound as `= ANY($n::bigint[])`: anything that is not a positive integer is dropped first, so
   *  a hand-edited query string cannot put a negative number or a string in front of the driver. */
  static idList(value) {
    const list = Array.isArray(value) ? value : [value];
    const out = [];
    for (const raw of list) {
      const n = Number(raw && raw.id !== undefined ? raw.id : raw);
      if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
    }
    return out;
  }
}

module.exports = DemandRepository;
