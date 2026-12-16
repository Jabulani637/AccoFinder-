'use strict';

/**
 * BookingRepo — the reservation, its guest, its folio lines and its payments.
 *
 * Room money is never stored: nights come from check_out - check_in and the room
 * charge is nights x nightly_rate, so a re-rate or a corrected date can never leave
 * an invoice that disagrees with its own booking. Only extras/damages/discounts and
 * payments are rows.
 */
class BookingRepo {
  constructor({ db }) {
    this.db = db;
  }

  static SELECT = `
    SELECT b.id, b.ref, b.room_listing_id, b.check_in, b.check_out, b.guests,
           b.nightly_rate, b.status, b.source, b.notes, b.created_at,
           b.confirmed_at, b.checked_in_at, b.checked_out_at, b.cancelled_at, b.cancel_reason,
           (b.check_out - b.check_in) AS nights,
           g.id AS guest_id, g.full_name AS guest_name, g.email AS guest_email,
           g.phone AS guest_phone, g.id_type AS guest_id_type, g.id_number AS guest_id_number,
           g.vehicle_reg AS guest_vehicle_reg,
           l.title AS room_title
      FROM ops.booking b
      JOIN ops.guest g ON g.id = b.guest_id
      LEFT JOIN listings.listing l ON l.id = b.room_listing_id`;

  /**
   * @param {number} propertyId
   * @param {'all'|'arriving'|'in_house'|'departing'|'past'|'cancelled'|'upcoming'} tab
   * @param {string} q guest name / ref / room
   */
  list(propertyId, tab = 'all', q = '') {
    const where = ['b.property_id = $1'];
    const params = [propertyId];
    if (tab === 'arriving') {
      where.push("b.status = 'confirmed' AND b.check_in = CURRENT_DATE");
    } else if (tab === 'in_house') {
      where.push("b.status = 'checked_in'");
    } else if (tab === 'departing') {
      where.push("b.status = 'checked_in' AND b.check_out = CURRENT_DATE");
    } else if (tab === 'upcoming') {
      where.push("b.status IN ('enquiry','confirmed') AND b.check_in > CURRENT_DATE");
    } else if (tab === 'past') {
      where.push("b.status IN ('checked_out','no_show')");
    } else if (tab === 'cancelled') {
      where.push("b.status = 'cancelled'");
    }
    const term = String(q || '').trim();
    if (term) {
      params.push(`%${term.toLowerCase()}%`);
      where.push(`(lower(g.full_name) LIKE $${params.length} OR lower(b.ref) LIKE $${params.length} OR lower(l.title) LIKE $${params.length})`);
    }
    return this.db.all(
      `${BookingRepo.SELECT}
        WHERE ${where.join(' AND ')}
        ORDER BY (b.status = 'checked_in') DESC, b.check_in DESC, b.id DESC
        LIMIT 200`,
      params,
    );
  }

  rooms(propertyId) {
    return this.db.all(
      'SELECT id, title, capacity, rent_zar FROM listings.listing WHERE property_id = $1 ORDER BY title',
      [propertyId],
    );
  }

  find(id, propertyId) {
    return this.db.one(`${BookingRepo.SELECT} WHERE b.id = $1 AND b.property_id = $2`, [id, propertyId]);
  }

  linesOf(bookingId) {
    return this.db.all(
      'SELECT id, kind, description, amount, created_at FROM ops.folio_line WHERE booking_id = $1 ORDER BY id',
      [bookingId],
    );
  }

  paymentsOf(bookingId) {
    return this.db.all(
      `SELECT id, kind, amount, method, reference, received_at, notes
         FROM ops.payment WHERE booking_id = $1 ORDER BY received_at, id`,
      [bookingId],
    );
  }

  guestsOf(propertyId, q = '') {
    const term = String(q || '').trim();
    const params = [propertyId];
    let where = 'g.property_id = $1';
    if (term) {
      params.push(`%${term.toLowerCase()}%`);
      where += ` AND (lower(g.full_name) LIKE $2 OR lower(g.email) LIKE $2 OR g.id_number LIKE $2 OR lower(g.vehicle_reg) LIKE $2)`;
    }
    return this.db.all(
      `SELECT g.id, g.full_name, g.id_type, g.id_number, g.phone, g.email, g.vehicle_reg, g.notes,
              count(b.id) AS stays, max(b.check_in) AS last_stay
         FROM ops.guest g
         LEFT JOIN ops.booking b ON b.guest_id = g.id
        WHERE ${where}
        GROUP BY g.id
        ORDER BY g.full_name
        LIMIT 300`,
      params,
    );
  }

  findGuestByEmail(propertyId, email) {
    if (!email) return Promise.resolve(null);
    return this.db.one(
      'SELECT id, full_name FROM ops.guest WHERE property_id = $1 AND lower(email) = lower($2) LIMIT 1',
      [propertyId, email],
    );
  }

  insertGuest(target, { landlordId, propertyId, fullName, idType, idNumber, phone, email, vehicleReg, notes }) {
    return target.one(
      `INSERT INTO ops.guest (landlord_id, property_id, full_name, id_type, id_number, phone, email, vehicle_reg, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING id, full_name`,
      [landlordId, propertyId, fullName, idType, idNumber, phone, email, vehicleReg, notes],
    );
  }

  updateGuest(target, guestId, { fullName, idType, idNumber, phone, email, vehicleReg, notes }) {
    return target.one(
      `UPDATE ops.guest
          SET full_name = $2, id_type = $3, id_number = $4, phone = $5, email = $6,
              vehicle_reg = $7, notes = $8
        WHERE id = $1
        RETURNING id, full_name`,
      [guestId, fullName, idType, idNumber, phone, email, vehicleReg, notes],
    );
  }

  insertBooking(target, { landlordId, propertyId, roomListingId, guestId, checkIn, checkOut, guests, nightlyRate, status, source, notes, createdBy }) {
    return target.one(
      `INSERT INTO ops.booking
         (landlord_id, property_id, room_listing_id, guest_id, check_in, check_out, guests,
          nightly_rate, status, source, notes, created_by, confirmed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,
               CASE WHEN $9 IN ('confirmed','checked_in') THEN now() ELSE NULL END)
       RETURNING id, ref`,
      [landlordId, propertyId, roomListingId || null, guestId, checkIn, checkOut, guests,
        nightlyRate, status, source, notes, createdBy],
    );
  }

  setStatus(target, id, propertyId, status, reason = null) {
    return target.one(
      `UPDATE ops.booking
          SET status = $3,
              confirmed_at = CASE WHEN $3 = 'confirmed' AND confirmed_at IS NULL THEN now() ELSE confirmed_at END,
              checked_in_at = CASE WHEN $3 = 'checked_in' THEN now() ELSE checked_in_at END,
              checked_out_at = CASE WHEN $3 = 'checked_out' THEN now() ELSE checked_out_at END,
              cancelled_at = CASE WHEN $3 = 'cancelled' THEN now() ELSE cancelled_at END,
              cancel_reason = CASE WHEN $3 = 'cancelled' THEN $4 ELSE cancel_reason END
        WHERE id = $1 AND property_id = $2
        RETURNING id, ref, status`,
      [id, propertyId, status, reason],
    );
  }

  addLine(bookingId, { kind, description, amount, addedBy }) {
    return this.db.one(
      `INSERT INTO ops.folio_line (booking_id, kind, description, amount, added_by)
       VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [bookingId, kind, description, amount, addedBy],
    );
  }

  removeLine(bookingId, lineId) {
    return this.db.exec('DELETE FROM ops.folio_line WHERE id = $1 AND booking_id = $2', [lineId, bookingId]);
  }

  addPayment(bookingId, { kind, amount, method, reference, receivedBy, notes }) {
    return this.db.one(
      `INSERT INTO ops.payment (booking_id, kind, amount, method, reference, received_by, notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [bookingId, kind, amount, method, reference, receivedBy, notes],
    );
  }

  /** The receipt number stays the booking ref plus a payment counter, computed on read. */
  receiptFor(bookingId, propertyId) {
    return this.db.one(`${BookingRepo.SELECT} WHERE b.id = $1 AND b.property_id = $2`, [bookingId, propertyId]);
  }
}

module.exports = { BookingRepo };
