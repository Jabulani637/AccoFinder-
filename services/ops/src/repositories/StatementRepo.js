'use strict';

/**
 * StatementRepo — the desk-side numbers a commission statement is built from, plus the
 * frozen statement rows themselves.
 *
 * Revenue is read from the money rows the desk already wrote (ops.payment, through its
 * booking): nothing here re-keys an amount. A statement row is inserted once, when the
 * landlord raises the invoice, so a later correction to a booking cannot rewrite a month
 * that was already billed.
 */
class StatementRepo {
  constructor({ db }) {
    this.db = db;
  }

  /** The operator currently mandated on a property, with the agency facts the split needs. */
  activeMandate(propertyId) {
    return this.db.one(
      `SELECT m.*, p.name AS property_name, p.landlord_id,
              a.name AS agency_name, a.is_platform, a.owner_user_id
         FROM ops.mandate m
         JOIN listings.property p ON p.id = m.property_id
         JOIN ops.agency a ON a.id = m.agency_id
        WHERE m.property_id = $1 AND m.status = 'active'`,
      [propertyId],
    );
  }

  /** Every rand the desk received for this property inside the period, refunds separate. */
  revenue(propertyId, from, to) {
    return this.db.one(
      `SELECT
         COALESCE(SUM(p.amount) FILTER (WHERE p.kind <> 'refund'), 0) AS receipts_zar,
         COALESCE(SUM(p.amount) FILTER (WHERE p.kind = 'refund'), 0)      AS refunds_zar,
         COUNT(DISTINCT p.booking_id)::int                               AS bookings
         FROM ops.payment p
         JOIN ops.booking b ON b.id = p.booking_id
        WHERE b.property_id = $1 AND p.received_at::date BETWEEN $2 AND $3`,
      [propertyId, from, to],
    );
  }

  /** The property's room listing ids (current rooms plus any room an old booking named). */
  async listingIds(propertyId) {
    const rows = await this.db.all(
      `SELECT id FROM listings.listing WHERE property_id = $1
       UNION
       SELECT room_listing_id FROM ops.booking
        WHERE property_id = $1 AND room_listing_id IS NOT NULL`,
      [propertyId],
    );
    return rows.map((r) => Number(r.id));
  }

  statementForPeriod(mandateId, periodStart) {
    return this.db.one(
      'SELECT * FROM ops.commission_statement WHERE mandate_id = $1 AND period_start = $2',
      [mandateId, periodStart],
    );
  }

  insertStatement(row) {
    return this.db.one(
      `INSERT INTO ops.commission_statement
         (mandate_id, property_id, agency_id, period_start, period_end,
          receipts_zar, refunds_zar, gross_zar, fee_pct, commission_zar,
          platform_pct, platform_cut_zar, agency_net_zar, landlord_net_zar,
          online_zar, charge_id, charge_kind, raised_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)
       RETURNING *`,
      [
        row.mandateId, row.propertyId, row.agencyId, row.periodStart, row.periodEnd,
        row.receipts, row.refunds, row.gross, row.feePct, row.commission,
        row.platformPct, row.platformCut, row.agencyNet, row.landlordNet,
        row.online, row.chargeId, row.chargeKind, row.raisedBy,
      ],
    );
  }

  statementsForProperty(propertyId, limit = 36) {
    return this.db.all(
      `SELECT s.*, a.name AS agency_name, a.is_platform
         FROM ops.commission_statement s
         JOIN ops.agency a ON a.id = s.agency_id
        WHERE s.property_id = $1
        ORDER BY s.period_start DESC
        LIMIT $2`,
      [propertyId, Math.min(Number(limit) || 36, 60)],
    );
  }
}

module.exports = { StatementRepo };
