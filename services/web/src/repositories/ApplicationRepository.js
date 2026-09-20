'use strict';

/**
 * ApplicationRepository — SQL only, for `applications.application`, the one table
 * services/web writes on behalf of seekers.
 *
 * `UNIQUE (listing_id, applicant_id)` is the real double-apply guard: we insert
 * and translate a 23505 violation into "already applied" instead of trying to
 * check-then-insert (which races two tabs).
 */
class ApplicationRepository {
  static FIELDS = ['id', 'listing_id', 'applicant_id', 'status', 'message', 'move_in_date', 'occupants',
    'monthly_income', 'employment', 'decision_note', 'decision_letter', 'disclosure_token',
    'created_at', 'decided_at'];

  /** For INSERT ... RETURNING, where this table is the only one in the statement. */
  static COLUMNS = ApplicationRepository.FIELDS.join(', ');

  /** For the reads that join a listing, where a bare `created_at` would be ambiguous. */
  static OWNED = ApplicationRepository.FIELDS.map((f) => `a.${f}`).join(', ');

  static LISTING_JOIN = `
    l.title AS listing_title, l.city AS listing_city, l.rent_zar AS listing_rent,
    l.period AS listing_period, l.status AS listing_status, l.capacity AS listing_capacity,
    l.rooms AS listing_rooms, l.bathrooms AS listing_bathrooms, l.landlord_id AS listing_landlord_id,
    (SELECT p.path FROM listings.listing_photo p WHERE p.listing_id = l.id ORDER BY p.position, p.id LIMIT 1) AS listing_photo`;

  constructor({ db }) {
    this.db = db;
  }

  /**
   * @returns {Promise<object|null>} the new row, or null when the seeker already
   *   had an application for that listing (unique violation).
   */
  async insertIfAbsent({ listingId, applicantId, message, moveInDate, occupants, monthlyIncome, employment, disclosureToken = '' }) {
    try {
      return await this.db.one(
        `INSERT INTO applications.application
           (listing_id, applicant_id, message, move_in_date, occupants, monthly_income, employment, disclosure_token)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING ${ApplicationRepository.COLUMNS}`,
        [listingId, applicantId, message, moveInDate, occupants, monthlyIncome, employment, disclosureToken],
      );
    } catch (err) {
      if (err && err.code === '23505') return null;
      throw err;
    }
  }

  /** My applications, newest first, with enough listing context to be useful. */
  async listForUser(applicantId) {
    return this.db.all(
      `SELECT ${ApplicationRepository.OWNED},
              ${ApplicationRepository.LISTING_JOIN}
       FROM applications.application a
       JOIN listings.listing l ON l.id = a.listing_id
       WHERE a.applicant_id = $1
       ORDER BY a.created_at DESC, a.id DESC`,
      [applicantId],
    );
  }

  async findById(id) {
    const num = Number(id);
    if (!Number.isFinite(num) || num <= 0) return null;
    return this.db.one(
      `SELECT ${ApplicationRepository.OWNED}, ${ApplicationRepository.LISTING_JOIN}
       FROM applications.application a
       JOIN listings.listing l ON l.id = a.listing_id
       WHERE a.id = $1`,
      [Math.trunc(num)],
    );
  }

  async findForListingAndApplicant(listingId, applicantId) {
    return this.db.one(
      `SELECT ${ApplicationRepository.COLUMNS}
       FROM applications.application WHERE listing_id = $1 AND applicant_id = $2`,
      [listingId, applicantId],
    );
  }

  /** Existing statuses for a set of listings — used to badge the feed. */
  async statusByApplicant(listingIds, applicantId) {
    const clean = [...new Set((listingIds || []).map(Number).filter((n) => Number.isFinite(n) && n > 0))].slice(0, 100);
    if (!clean.length || !applicantId) return [];
    return this.db.all(
      'SELECT listing_id, status FROM applications.application WHERE applicant_id = $1 AND listing_id = ANY($2::bigint[])',
      [applicantId, clean],
    );
  }

  /** pending → withdrawn for the owner only; returns the row or null. */
  async withdraw(id, applicantId) {
    return this.db.one(
      `UPDATE applications.application SET status = 'withdrawn'
       WHERE id = $1 AND applicant_id = $2 AND status = 'pending'
       RETURNING ${ApplicationRepository.COLUMNS}`,
      [id, applicantId],
    );
  }
}

module.exports = ApplicationRepository;
