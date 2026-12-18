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
    'created_at', 'decided_at',
    // The member's own "I accept" (§ the acceptance handshake). Nullable on purpose: an accepted row whose
    // member has not answered yet is a real state the pages have to be able to show, and a `false` column
    // would make every older row look like somebody had refused.
    'confirmed_at',
    // §6's frozen price, read with the row every time: an application that quotes the listing's *current*
    // rent is the dispute the brief was written to prevent.
    'quoted_rent_zar', 'agreed_rent_zar', 'price_source', 'price_locked_at'];

  /** For INSERT ... RETURNING, where this table is the only one in the statement. */
  static COLUMNS = ApplicationRepository.FIELDS.join(', ');

  /** `applications.application_price_source_check`. An unknown word is not worth a CHECK violation. */
  static PRICE_SOURCES = new Set(['listed', 'offer', 'promotion']);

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
   *
   * The price columns are written here and not filled in later, because §6's promise — the seeker is
   * quoted the number they were shown — only holds if the figure is taken at the instant the application
   * exists. A later job, or the landlord's decision, would read whatever the listing had become by then.
   * `price_locked_at` follows `quoted_rent_zar` rather than the clock: a listing with no rent recorded
   * (a POA unit) has no price to freeze, and a stamp saying it was frozen would be a lie with a date on it.
   */
  async insertIfAbsent({ listingId, applicantId, message, moveInDate, occupants, monthlyIncome, employment, disclosureToken = '', quotedRentZar = null, priceSource = 'listed' }) {
    const source = ApplicationRepository.PRICE_SOURCES.has(priceSource) ? priceSource : 'listed';
    try {
      return await this.db.one(
        `INSERT INTO applications.application
           (listing_id, applicant_id, message, move_in_date, occupants, monthly_income, employment,
            disclosure_token, quoted_rent_zar, price_source, price_locked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
                 CASE WHEN $9::numeric IS NULL THEN NULL ELSE now() END)
         RETURNING ${ApplicationRepository.COLUMNS}`,
        [listingId, applicantId, message, moveInDate, occupants, monthlyIncome, employment,
          disclosureToken, quotedRentZar, source],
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

  /**
   * The member says "yes, I am moving in" to an acceptance. `status` is not touched: the landlord's
   * decision is their record, and this is the member's answer beside it — which is why the guard is
   * `status = 'accepted'` rather than a fifth value in the enum, and why a second press writes nothing.
   *
   * @returns {Promise<object|null>} the row, or null when it was not this member's accepted application
   *   (or had already been confirmed) — the caller turns that into the page's "nothing changed" answer.
   */
  async confirm(id, applicantId) {
    return this.db.one(
      `UPDATE applications.application SET confirmed_at = now()
       WHERE id = $1 AND applicant_id = $2 AND status = 'accepted' AND confirmed_at IS NULL
       RETURNING ${ApplicationRepository.COLUMNS}`,
      [id, applicantId],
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
