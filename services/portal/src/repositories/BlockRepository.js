'use strict';

/**
 * listings.listing_block SQL. Every read and write goes through the owning listing's
 * landlord_id, so a guessed block id belongs to nobody but you.
 */
class BlockRepository {
  static SELECT = `
    SELECT b.id, b.listing_id, b.starts_on, b.ends_on, b.reason, b.note, b.created_by, b.created_at
      FROM listings.listing_block b
      JOIN listings.listing l ON l.id = b.listing_id`;

  constructor(db) {
    this.db = db;
  }

  /** One unit's blocks, oldest first — the array the calendar paints and nextFreeDate chains over. */
  async forListing(landlordId, listingId, client = null) {
    return this.db.all(`${BlockRepository.SELECT}
      WHERE l.landlord_id = $1 AND b.listing_id = $2
      ORDER BY b.starts_on, b.id`, [landlordId, listingId], client);
  }

  /**
   * Blocks for many units in one round trip. L5 draws a lane per unit and L1/L2 show a next-free
   * date per unit, so a per-listing query here would be N+1 on the portal's busiest screen.
   */
  async forLandlord(landlordId, { propertyId = null, listingIds = null } = {}) {
    const params = [landlordId];
    let sql = `${BlockRepository.SELECT} WHERE l.landlord_id = $1`;
    if (propertyId !== null) {
      params.push(propertyId);
      sql += ` AND l.property_id = $${params.length}`;
    }
    if (Array.isArray(listingIds)) {
      if (!listingIds.length) return [];
      params.push(listingIds.map((v) => Number(v)));
      sql += ` AND b.listing_id = ANY($${params.length}::bigint[])`;
    }
    sql += ' ORDER BY b.listing_id, b.starts_on, b.id';
    return this.db.all(sql, params);
  }

  async findOwned(landlordId, blockId) {
    return this.db.one(`${BlockRepository.SELECT} WHERE l.landlord_id = $1 AND b.id = $2`,
      [landlordId, blockId]);
  }

  /**
   * The range that already covers part of this one, if any. The calendar refuses an overlap rather
   * than storing it (02-calendar-lanes.md §4), so the answer has to name the existing block and
   * let the landlord shorten one of the two.
   */
  async overlapping(listingId, startsOn, endsOn, exceptId = null) {
    return this.db.one(`
      SELECT b.id, b.starts_on, b.ends_on, b.reason, b.note
        FROM listings.listing_block b
       WHERE b.listing_id = $1 AND b.starts_on <= $3 AND b.ends_on >= $2
         AND ($4::bigint IS NULL OR b.id <> $4)
       ORDER BY b.starts_on, b.id LIMIT 1`,
    [listingId, startsOn, endsOn, exceptId]);
  }

  async insert(landlordId, { listingId, startsOn, endsOn, reason, note }, client = null) {
    return this.db.one(`
      INSERT INTO listings.listing_block (listing_id, starts_on, ends_on, reason, note, created_by)
      VALUES ($1, $2::date, $3::date, $4, $5, $6) RETURNING *`,
    [listingId, startsOn, endsOn, reason, note, landlordId], client);
  }

  /** Deletion is scoped by id AND landlord, through the listing it hangs off. */
  async remove(landlordId, blockId, client = null) {
    return this.db.one(`
      DELETE FROM listings.listing_block b
        USING listings.listing l
       WHERE b.id = $1 AND l.id = b.listing_id AND l.landlord_id = $2
       RETURNING b.*`, [blockId, landlordId], client);
  }

  /**
   * A landlord's pending applications with a stated move-in day — the date a block cannot cross.
   * `applicant_id` is returned instead of a name: portal holds no SQL grant on the account schema
   * (CONTRACTS §1), and AvailabilityService asks the identity API for the display name.
   */
  async pendingMoveIns(landlordId, listingId) {
    return this.db.all(`
      SELECT a.id, a.move_in_date, a.applicant_id
        FROM applications.application a
        JOIN listings.listing l ON l.id = a.listing_id
       WHERE l.landlord_id = $1 AND a.listing_id = $2 AND a.status = 'pending'
         AND a.move_in_date IS NOT NULL
       ORDER BY a.move_in_date, a.id`, [landlordId, listingId]);
  }

  /**
   * The same dates for many units at once — L5 paints a lane per unit, so the single-listing read
   * above would be one query per row on the calendar. Both the dates a landlord must not block over
   * (`pending`) and the ones a decision already committed (`accepted`) come back, because the
   * calendar shows both and only the second group is decided here rather than dragged.
   */
  async moveInsFor(landlordId, listingIds) {
    if (!listingIds.length) return [];
    return this.db.all(`
      SELECT a.id, a.listing_id, a.move_in_date, a.applicant_id, a.status
        FROM applications.application a
        JOIN listings.listing l ON l.id = a.listing_id
       WHERE l.landlord_id = $1
         AND a.listing_id = ANY($2::bigint[])
         AND a.status IN ('pending', 'accepted')
         AND a.move_in_date IS NOT NULL
       ORDER BY a.listing_id, a.move_in_date, a.id`,
    [landlordId, listingIds.map((v) => Number(v))]);
  }
}

module.exports = { BlockRepository };
