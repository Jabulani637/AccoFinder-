'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * applications.application SQL, always joined through listings.listing so a landlord can only
 * ever see (and decide) applications for their own listings. Applicant identity is NOT read
 * here (CONTRACTS §1): ApplicationService hydrates the display fields over HTTP.
 * `disclosure_token` is read because it is the grant handle — it holds no personal data itself,
 * and the details behind it come from the identity service's shared-profile API.
 */
class ApplicationRepository {
  static BASE_SQL = `
    SELECT a.id, a.listing_id, a.applicant_id, a.status, a.message, a.move_in_date, a.occupants,
           a.monthly_income, a.employment, a.decision_note, a.decision_letter, a.disclosure_token,
           a.created_at, a.decided_at,
           l.title AS listing_title, l.city AS listing_city, l.status AS listing_status,
           l.rent_zar AS listing_rent, l.period AS listing_period,
           l.approval_letter, l.approval_channels,
           l.property_id,
           (SELECT p.name FROM listings.property p WHERE p.id = l.property_id) AS property_name
    FROM applications.application a
    JOIN listings.listing l ON l.id = a.listing_id
    WHERE l.landlord_id = $1`;

  constructor(db) {
    this.db = db;
  }

  async forLandlord(landlordId, { status = null, listingId = null, limit = 200 } = {}) {
    const params = [landlordId];
    let sql = ApplicationRepository.BASE_SQL;
    if (status) { params.push(status); sql += ` AND a.status = $${params.length}`; }
    if (listingId) { params.push(listingId); sql += ` AND a.listing_id = $${params.length}`; }
    params.push(limit);
    sql += ` ORDER BY a.created_at DESC LIMIT $${params.length}`;
    return this.db.all(sql, params);
  }

  async forListing(landlordId, listingId) {
    return this.db.all(`${ApplicationRepository.BASE_SQL} AND a.listing_id = $2 ORDER BY a.created_at DESC`,
      [landlordId, listingId]);
  }

  async findOwned(landlordId, applicationId) {
    return this.db.one(`${ApplicationRepository.BASE_SQL} AND a.id = $2`, [landlordId, applicationId]);
  }

  /** Pending count per own listing, feeding the dashboard + listings table badges. */
  async pendingSummary(landlordId) {
    const rows = await this.db.all(`
      SELECT a.status, count(*)::int AS n
      FROM applications.application a
      JOIN listings.listing l ON l.id = a.listing_id
      WHERE l.landlord_id = $1 GROUP BY a.status`, [landlordId]);
    const out = { pending: 0, accepted: 0, declined: 0, withdrawn: 0, total: 0 };
    for (const row of rows) { out[row.status] = row.n; out.total += row.n; }
    return out;
  }

  /**
   * Pending applications nobody has touched for `days` or more — L1's attention band. A separate
   * count rather than a filter on `forLandlord`, because the band has to be a true number and the
   * list it points at is capped.
   */
  async stalePending(landlordId, days = 3) {
    const row = await this.db.one(`
      SELECT count(*)::int AS n
        FROM applications.application a
        JOIN listings.listing l ON l.id = a.listing_id
       WHERE l.landlord_id = $1 AND a.status = 'pending'
         AND a.created_at < now() - make_interval(days => $2::int)`, [landlordId, days]);
    return row ? Number(row.n) : 0;
  }

  /**
   * Landlord decision (CONTRACTS §5): pending -> accepted|declined, with decided_at + note.
   * Ownership and the pending guard are in the same statement.
   *
   * `letter` is the §10 acceptance letter as it was composed for this applicant, so the
   * copy an applicant reads back is the copy that was sent, not the listing's current
   * template. It is empty for a decline.
   */
  async decide(landlordId, applicationId, status, note, letter = '') {
    const rows = await this.db.all(`
      UPDATE applications.application a
         SET status = $3, decision_note = $4, decision_letter = $5, decided_at = now()
        FROM listings.listing l
       WHERE a.id = $2 AND l.id = a.listing_id AND l.landlord_id = $1 AND a.status = 'pending'
       RETURNING a.id`, [landlordId, applicationId, status, note, letter]);
    if (!rows.length) {
      const existing = await this.findOwned(landlordId, applicationId);
      if (!existing) throw HttpError.notFound('That application is not yours');
      throw HttpError.conflict(`An application that is ${existing.status} can no longer be decided`);
    }
    return this.findOwned(landlordId, applicationId);
  }
}

module.exports = { ApplicationRepository };
