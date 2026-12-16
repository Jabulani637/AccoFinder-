'use strict';

/**
 * HousekeepingRepo — the daily cleaning board, the supply cupboard, the lost-property
 * shelf and the maintenance log, all per property.
 *
 * A board row is a listing (a room) left-joined to today's ops.housekeeping row: no row
 * means nobody has touched that room yet, which reads as `to_clean`. Occupancy is read
 * from the booking that is checked in on that room, never stored twice.
 */
class HousekeepingRepo {
  constructor({ db }) {
    this.db = db;
  }

  board(propertyId, onDate) {
    return this.db.all(
      `SELECT l.id AS listing_id, l.title, l.capacity,
              COALESCE(h.state, 'to_clean') AS state,
              h.notes,
              h.updated_at,
              EXISTS (SELECT 1 FROM ops.booking b
                       WHERE b.room_listing_id = l.id AND b.status = 'checked_in') AS occupied
         FROM listings.listing l
         LEFT JOIN ops.housekeeping h ON h.listing_id = l.id AND h.on_date = $2
        WHERE l.property_id = $1
        ORDER BY l.title`,
      [propertyId, onDate],
    );
  }

  roomOf(propertyId, listingId) {
    return this.db.one(
      'SELECT id, title FROM listings.listing WHERE id = $1 AND property_id = $2',
      [listingId, propertyId],
    );
  }

  setRoomState(propertyId, listingId, onDate, { state, notes }, userId) {
    return this.db.one(
      `INSERT INTO ops.housekeeping (property_id, listing_id, on_date, state, notes, updated_by)
            VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (listing_id, on_date) DO UPDATE
            SET state = EXCLUDED.state,
                notes = EXCLUDED.notes,
                updated_by = EXCLUDED.updated_by,
                updated_at = now()
        RETURNING *`,
      [propertyId, listingId, onDate, state, notes, userId],
    );
  }

  supplies(propertyId) {
    return this.db.all(
      `SELECT id, item, qty, min_qty, updated_at
         FROM ops.supply
        WHERE property_id = $1
        ORDER BY (qty <= min_qty) DESC, lower(item)`,
      [propertyId],
    );
  }

  upsertSupply(propertyId, { item, qty, minQty }, userId) {
    return this.db.one(
      `INSERT INTO ops.supply (property_id, item, qty, min_qty, updated_by)
            VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (property_id, item) DO UPDATE
            SET qty = EXCLUDED.qty,
                min_qty = EXCLUDED.min_qty,
                updated_by = EXCLUDED.updated_by,
                updated_at = now()
        RETURNING *`,
      [propertyId, item, qty, minQty, userId],
    );
  }

  updateSupply(propertyId, id, { qty, minQty }, userId) {
    return this.db.one(
      `UPDATE ops.supply
          SET qty = $1, min_qty = $2, updated_by = $3, updated_at = now()
        WHERE id = $4 AND property_id = $5
        RETURNING *`,
      [qty, minQty, userId, id, propertyId],
    );
  }

  lostItems(propertyId) {
    return this.db.all(
      `SELECT lp.id, lp.found_on, lp.description, lp.held_by, lp.status, lp.notes,
              l.title AS room_title
         FROM ops.lost_property lp
         LEFT JOIN listings.listing l ON l.id = lp.room_listing_id
        WHERE lp.property_id = $1
        ORDER BY lp.status = 'stored' DESC, lp.found_on DESC, lp.id DESC`,
      [propertyId],
    );
  }

  addLostItem(propertyId, { roomListingId, foundOn, description, heldBy, notes }, userId) {
    return this.db.one(
      `INSERT INTO ops.lost_property
              (property_id, room_listing_id, found_on, description, held_by, notes, created_by)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING *`,
      [propertyId, roomListingId, foundOn, description, heldBy, notes, userId],
    );
  }

  setLostStatus(propertyId, id, status) {
    return this.db.one(
      `UPDATE ops.lost_property SET status = $1
        WHERE id = $2 AND property_id = $3
        RETURNING *`,
      [status, id, propertyId],
    );
  }

  faults(propertyId) {
    return this.db.all(
      `SELECT f.id, f.title, f.detail, f.status, f.cost, f.opened_at, f.closed_at,
              l.title AS room_title
         FROM ops.fault f
         LEFT JOIN listings.listing l ON l.id = f.room_listing_id
        WHERE f.property_id = $1
        ORDER BY f.status = 'fixed', f.opened_at DESC`,
      [propertyId],
    );
  }

  addFault(propertyId, { roomListingId, title, detail }, userId) {
    return this.db.one(
      `INSERT INTO ops.fault (property_id, room_listing_id, title, detail, reported_by)
            VALUES ($1, $2, $3, $4, $5)
        RETURNING *`,
      [propertyId, roomListingId, title, detail, userId],
    );
  }

  setFaultStatus(propertyId, id, { status, cost }) {
    return this.db.one(
      `UPDATE ops.fault
          SET status = $1,
              cost = COALESCE($2, cost),
              closed_at = CASE WHEN $1 = 'fixed' THEN COALESCE(closed_at, now()) ELSE NULL END,
              updated_at = now()
        WHERE id = $3 AND property_id = $4
        RETURNING *`,
      [status, cost, id, propertyId],
    );
  }
}

module.exports = { HousekeepingRepo };
