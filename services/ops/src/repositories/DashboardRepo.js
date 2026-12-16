'use strict';

/**
 * DashboardRepo — the day's numbers for one property, each as its own small query so a
 * view can render without waiting on an aggregate nobody needs. Room inventory comes
 * from listings.listing; everything else from the ops schema.
 */
class DashboardRepo {
  constructor({ db }) {
    this.db = db;
  }

  frontDesk(propertyId) {
    return this.db.one(
      `SELECT
         (SELECT count(*) FROM ops.booking
           WHERE property_id = $1 AND status = 'confirmed' AND check_in = CURRENT_DATE) AS arrivals_today,
         (SELECT count(*) FROM ops.booking
           WHERE property_id = $1 AND status = 'checked_in') AS in_house,
         (SELECT count(*) FROM ops.booking
           WHERE property_id = $1 AND status = 'checked_in' AND check_out = CURRENT_DATE) AS departures_today,
         (SELECT count(*) FROM ops.booking
           WHERE property_id = $1 AND status IN ('enquiry','confirmed')
             AND check_in > CURRENT_DATE) AS upcoming`,
      [propertyId],
    );
  }

  housekeeping(propertyId) {
    return this.db.one(
      `SELECT
         (SELECT count(*) FROM listings.listing WHERE property_id = $1) AS rooms,
         (SELECT count(*) FROM ops.housekeeping
           WHERE property_id = $1 AND on_date = CURRENT_DATE AND state = 'ready') AS ready,
         (SELECT count(*) FROM ops.housekeeping
           WHERE property_id = $1 AND on_date = CURRENT_DATE AND state IN ('cleaning','inspected')) AS in_progress,
         (SELECT count(*) FROM ops.supply
           WHERE property_id = $1 AND qty <= min_qty) AS supplies_low,
         (SELECT count(*) FROM ops.fault
           WHERE property_id = $1 AND status <> 'fixed') AS faults_open
        `,
      [propertyId],
    );
  }

  cashToday(propertyId) {
    return this.db.one(
      `SELECT takings, cash_banked, expenses
         FROM ops.cashup
        WHERE property_id = $1 AND on_date = CURRENT_DATE`,
      [propertyId],
    );
  }

  /** Documents for this property plus the owner-wide ones (property_id IS NULL). */
  documents(landlordId, propertyId, includeOwnerWide = true) {
    const scope = includeOwnerWide ? '(property_id = $2 OR property_id IS NULL)' : 'property_id = $2';
    return this.db.one(
      `SELECT count(*) AS total,
              count(*) FILTER (WHERE expires_on IS NOT NULL AND expires_on < CURRENT_DATE) AS expired,
              count(*) FILTER (WHERE expires_on IS NOT NULL
                                 AND expires_on >= CURRENT_DATE
                                 AND expires_on <= CURRENT_DATE + 30) AS expiring
         FROM ops.document
        WHERE landlord_id = $1
          AND ${scope}`,
      [landlordId, propertyId],
    );
  }
}

module.exports = { DashboardRepo };
