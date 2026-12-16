'use strict';

/**
 * FinanceRepo — the money the desk can account for: one cash-up sheet per property per day,
 * and the monthly management numbers derived from bookings, folio lines, payments, cash-ups
 * and repair costs. Nothing here writes a total that could disagree with its source rows.
 */
class FinanceRepo {
  constructor({ db }) {
    this.db = db;
  }

  paymentsOn(propertyId, onDate) {
    return this.db.all(
      `SELECT p.id, p.kind, p.amount, p.method, p.reference, p.received_at, b.id AS booking_id, b.ref AS booking_ref
         FROM ops.payment p
         JOIN ops.booking b ON b.id = p.booking_id
        WHERE b.property_id = $1 AND p.received_at::date = $2
        ORDER BY p.received_at`,
      [propertyId, onDate],
    );
  }

  cashupOn(propertyId, onDate) {
    return this.db.one(
      `SELECT id, on_date, takings, cash_banked, expenses, notes, by_user, created_at
         FROM ops.cashup
        WHERE property_id = $1 AND on_date = $2`,
      [propertyId, onDate],
    );
  }

  saveCashup(propertyId, onDate, { takings, banked, expenses, notes }, userId) {
    return this.db.one(
      `INSERT INTO ops.cashup (property_id, on_date, takings, cash_banked, expenses, notes, by_user)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (property_id, on_date) DO UPDATE
            SET takings = EXCLUDED.takings,
                cash_banked = EXCLUDED.cash_banked,
                expenses = EXCLUDED.expenses,
                notes = EXCLUDED.notes,
                by_user = EXCLUDED.by_user
        RETURNING *`,
      [propertyId, onDate, takings, banked, expenses, notes, userId],
    );
  }

  month(propertyId, from, to) {
    return this.db.one(
      `SELECT
         (SELECT count(*) FROM listings.listing WHERE property_id = $1) AS rooms,
         (SELECT COALESCE(SUM(GREATEST(LEAST(b.check_out, $3::date + 1) - GREATEST(b.check_in, $2::date), 0)), 0)
            FROM ops.booking b
           WHERE b.property_id = $1 AND b.status IN ('confirmed','checked_in','checked_out')
             AND b.check_in <= $3 AND b.check_out > $2) AS room_nights,
         (SELECT COALESCE(SUM(b.nightly_rate
                    * GREATEST(LEAST(b.check_out, $3::date + 1) - GREATEST(b.check_in, $2::date), 0)), 0)
            FROM ops.booking b
           WHERE b.property_id = $1 AND b.status IN ('confirmed','checked_in','checked_out')
             AND b.check_in <= $3 AND b.check_out > $2) AS room_revenue,
         (SELECT count(*) FROM ops.booking b
           WHERE b.property_id = $1 AND b.status IN ('confirmed','checked_in','checked_out')
             AND b.check_in <= $3 AND b.check_out > $2) AS bookings,
         (SELECT COALESCE(SUM(fl.amount), 0)
            FROM ops.folio_line fl
            JOIN ops.booking b ON b.id = fl.booking_id
           WHERE b.property_id = $1 AND fl.created_at::date BETWEEN $2 AND $3) AS extras_revenue,
         (SELECT COALESCE(SUM(p.amount) FILTER (WHERE p.kind <> 'refund'), 0)
            FROM ops.payment p JOIN ops.booking b ON b.id = p.booking_id
           WHERE b.property_id = $1 AND p.received_at::date BETWEEN $2 AND $3) AS payments_received,
         (SELECT COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'refund'), 0)
            FROM ops.payment p JOIN ops.booking b ON b.id = p.booking_id
           WHERE b.property_id = $1 AND p.received_at::date BETWEEN $2 AND $3) AS refunds,
         (SELECT COALESCE(SUM(p.amount) FILTER (WHERE p.kind <> 'refund' AND p.method = 'cash'), 0)
            FROM ops.payment p JOIN ops.booking b ON b.id = p.booking_id
           WHERE b.property_id = $1 AND p.received_at::date BETWEEN $2 AND $3) AS cash_received,
         (SELECT COALESCE(SUM(p.amount) FILTER (WHERE p.kind <> 'refund' AND p.method = 'card'), 0)
            FROM ops.payment p JOIN ops.booking b ON b.id = p.booking_id
           WHERE b.property_id = $1 AND p.received_at::date BETWEEN $2 AND $3) AS card_received,
         (SELECT COALESCE(SUM(p.amount) FILTER (WHERE p.kind <> 'refund' AND p.method = 'eft'), 0)
            FROM ops.payment p JOIN ops.booking b ON b.id = p.booking_id
           WHERE b.property_id = $1 AND p.received_at::date BETWEEN $2 AND $3) AS eft_received,
         (SELECT COALESCE(SUM(c.expenses), 0) FROM ops.cashup c
           WHERE c.property_id = $1 AND c.on_date BETWEEN $2 AND $3) AS cashup_expenses,
         (SELECT COALESCE(SUM(c.cash_banked), 0) FROM ops.cashup c
           WHERE c.property_id = $1 AND c.on_date BETWEEN $2 AND $3) AS cash_banked,
         (SELECT COALESCE(SUM(f.cost), 0) FROM ops.fault f
           WHERE f.property_id = $1 AND f.status = 'fixed'
             AND f.closed_at::date BETWEEN $2 AND $3) AS repair_costs`,
      [propertyId, from, to],
    );
  }

  cashupsIn(propertyId, from, to) {
    return this.db.all(
      `SELECT on_date, takings, cash_banked, expenses, notes
         FROM ops.cashup
        WHERE property_id = $1 AND on_date BETWEEN $2 AND $3
        ORDER BY on_date DESC`,
      [propertyId, from, to],
    );
  }
}

module.exports = { FinanceRepo };
