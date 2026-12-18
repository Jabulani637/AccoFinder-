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
           a.quoted_rent_zar, a.agreed_rent_zar, a.price_source, a.price_locked_at,
           a.created_at, a.decided_at, a.confirmed_at,
           l.title AS listing_title, l.city AS listing_city, l.status AS listing_status,
           l.rent_zar AS listing_rent, l.period AS listing_period,
           l.approval_letter, l.approval_channels,
           l.property_id,
           (SELECT p.name FROM listings.property p WHERE p.id = l.property_id) AS property_name
    FROM applications.application a
    JOIN listings.listing l ON l.id = a.listing_id
    WHERE l.landlord_id = $1`;

  /**
   * The same row read from the seeker's side (hybrid pricing §4): an offer web raised for a listing
   * has to be attached to the application the landlord decides, and the only honest scope for that
   * read is `applicant_id`. `landlord_id` comes back on it because the negotiation row needs the
   * owner's id and this is the one query that can hand both halves over.
   */
  static APPLICANT_SQL = `
    SELECT a.id, a.listing_id, a.applicant_id, a.status, a.message, a.move_in_date, a.occupants,
           a.monthly_income, a.employment, a.decision_note, a.decision_letter, a.disclosure_token,
           a.quoted_rent_zar, a.agreed_rent_zar, a.price_source, a.price_locked_at,
           a.created_at, a.decided_at, a.confirmed_at,
           l.title AS listing_title, l.city AS listing_city, l.status AS listing_status,
           l.rent_zar AS listing_rent, l.period AS listing_period, l.landlord_id,
           l.pricing_mode, l.min_lease_months, l.available_from
    FROM applications.application a
    JOIN listings.listing l ON l.id = a.listing_id`;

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

  async findOwned(landlordId, applicationId, client = null) {
    return this.db.one(`${ApplicationRepository.BASE_SQL} AND a.id = $2`, [landlordId, applicationId], client);
  }

  /** One of this seeker's own applications — the scope the negotiation service reads by. */
  async findForApplicant(applicantId, applicationId) {
    return this.db.one(
      `${ApplicationRepository.APPLICANT_SQL} WHERE a.applicant_id = $1 AND a.id = $2`,
      [applicantId, applicationId],
    );
  }

  /**
   * The application this seeker already has on this listing, if any. `UNIQUE (listing_id,
   * applicant_id)` means there is at most one, so the negotiation can attach to it instead of
   * raising a second row the landlord would have to reconcile.
   */
  async findForPair(applicantId, listingId) {
    return this.db.one(
      `${ApplicationRepository.APPLICANT_SQL} WHERE a.applicant_id = $1 AND a.listing_id = $2`,
      [applicantId, listingId],
    );
  }

  /**
   * The offer-only case (hybrid pricing §4): a seeker can open a negotiation without ever having
   * used the apply form, and a thread must still hang off a real application.
   *
   * Only what an offer actually says is filled in — the rent travels on the offer row, the move-in
   * date and the note are the seeker's own words. Income, occupants and employment are not invented
   * here; the landlord reads the same application page they always read, and the applicant's profile
   * behind the disclosure token is still the source for the rest.
   *
   * `DO NOTHING` rather than an upsert: a concurrent second press must not resurrect or rewrite an
   * application that exists, and the caller re-reads the row it lost the race for.
   */
  async createFromOffer(applicantId, listingId, { message = '', moveInDate = null } = {}) {
    return this.db.one(`
      INSERT INTO applications.application (listing_id, applicant_id, status, message, move_in_date)
      VALUES ($1, $2, 'pending', $3, $4)
      ON CONFLICT (listing_id, applicant_id) DO NOTHING
      RETURNING id, listing_id, applicant_id, status, message, move_in_date, occupants,
                quoted_rent_zar, agreed_rent_zar, price_source, disclosure_token`,
    [listingId, applicantId, message, moveInDate]);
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
   * The same four counts for *one* unit — §9's measure about a landlord's applications, when the
   * question being asked is about a specific place rather than the whole account.
   *
   * A grouped read rather than `forListing()` counted in JS: the pricing screen does not need the
   * messages, the disclosure tokens or the applicants, and a page that fetched a seeker's whole
   * application to add up its status is a page that reads personal data it will not use.
   *
   * `withdrawn` stays in `total`, because the measure is whether a filed application got an answer:
   * a seeker who applied and then withdrew did complete the form.
   *
   * @returns {Promise<{pending: number, accepted: number, declined: number, withdrawn: number,
   *   total: number}>} fixed keys, so a unit with no applications is four zeros and not `undefined`
   */
  async summaryForListing(landlordId, listingId) {
    const rows = await this.db.all(`
      SELECT a.status, count(*)::int AS n
      FROM applications.application a
      JOIN listings.listing l ON l.id = a.listing_id
      WHERE l.landlord_id = $1 AND a.listing_id = $2 GROUP BY a.status`,
    [landlordId, listingId]);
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
  async decide(landlordId, applicationId, status, note, letter = '', client = null) {
    const rows = await this.db.all(`
      UPDATE applications.application a
         SET status = $3, decision_note = $4, decision_letter = $5, decided_at = now()
        FROM listings.listing l
       WHERE a.id = $2 AND l.id = a.listing_id AND l.landlord_id = $1 AND a.status = 'pending'
       RETURNING a.id`, [landlordId, applicationId, status, note, letter], client);
    if (!rows.length) {
      const existing = await this.findOwned(landlordId, applicationId, client);
      if (!existing) throw HttpError.notFound('That application is not yours');
      throw HttpError.conflict(`An application that is ${existing.status} can no longer be decided`);
    }
    return this.findOwned(landlordId, applicationId, client);
  }
}

module.exports = { ApplicationRepository };
