'use strict';

/**
 * LegacyMarketSource — TRANSITIONAL read-through of the listing rows.
 *
 * Why this file exists (README §Transitional sources):
 *   CONTRACTS §8.1 says staff reads the review queue and §8.3 says it moves listing
 *   status through portal's internal API (GET /internal/listings,
 *   POST /internal/listings/:id/transition). services/portal has not shipped those
 *   endpoints yet (task #13, v2 split), and listings still live in the shared
 *   `accofinder` database, so a strict API-only staff portal can show an empty
 *   queue and cannot moderate at all.
 *
 * What this file is NOT:
 *   it holds no identity. account.* is never read or written here — that grant is
 *   being revoked (task #8) and IdentityClient already serves every name. Landlord
 *   and reviewer names on staff pages come from the account service's §4 directory.
 *
 * Delete this class (and set CF_MARKET_SOURCE=api) the moment portal answers
 * GET /internal/listings; MarketGateway already prefers the HTTP path.
 *
 * READS ONLY, and only the columns the oversight screens need. It used to carry a guarded
 * `transition()` — the same `UPDATE … AND status='submitted'` the moderation desk ran — and
 * that went with the moderation routes (roles brief §8). Nothing called it: `MarketGateway.transition()`
 * has no fallback, because a second implementation of the lifecycle is how two consoles come to move
 * the same row. Deciding a listing is Operations' work now.
 */
class LegacyMarketSource {
  constructor({ db, logger }) {
    this.db = db;
    this.logger = logger;
    this.columns = `l.id, l.landlord_id, l.type_id, l.title, l.description, l.address, l.city,
       l.lat, l.lng, l.capacity, l.rooms, l.bathrooms, l.area_sqm, l.rent_zar, l.deposit_zar,
       l.period, l.min_lease_months, l.available_from, l.available_to, l.status, l.reject_reason,
       l.created_at, l.updated_at`;
    this.from = `FROM listings.listing l
            LEFT JOIN listings.taxonomy_type     t ON t.id = l.type_id
            LEFT JOIN listings.taxonomy_category c ON c.id = t.category_id`;
  }

  async available() {
    try {
      await this.db.one('SELECT 1 FROM listings.listing LIMIT 0');
      return true;
    } catch (err) {
      this.logger.warn(`legacy market source unusable: ${err.message}`);
      return false;
    }
  }

  /** Submitted queue, oldest change first (FIFO moderation). */
  async queue({ status = 'submitted', limit = 200, offset = 0 } = {}) {
    const rows = await this.db.all(
      `SELECT ${this.columns},
              l.updated_at AS submitted_at,
              c.name AS category_name, c.slug AS category_slug,
              t.name AS type_name, t.slug AS type_slug,
              (SELECT count(*) FROM listings.listing_photo p WHERE p.listing_id = l.id)::int AS photo_count,
              (SELECT p.path FROM listings.listing_photo p
                WHERE p.listing_id = l.id ORDER BY p.position ASC, p.id ASC LIMIT 1) AS cover_path
         ${this.from}
        WHERE l.status = $1
        ORDER BY l.updated_at ASC, l.id ASC
        LIMIT $2 OFFSET $3`,
      [status, limit, offset]
    );
    return rows.map((row) => this.normalise(row));
  }

  async search({ status = 'all', q = '', limit = 25, offset = 0, order = 'recent' } = {}) {
    const where = [];
    const params = [];
    if (status && status !== 'all') {
      params.push(status);
      where.push(`l.status = $${params.length}`);
    }
    if (q) {
      params.push(`%${q}%`);
      const i = params.length;
      where.push(`(l.title ILIKE $${i} OR l.city ILIKE $${i} OR l.address ILIKE $${i}
                   OR l.description ILIKE $${i})`);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    // 'fifo' reviews the longest-waiting listing first; anything else browses newest-first.
    const sort = order === 'fifo' ? 'l.updated_at ASC, l.id ASC' : 'l.updated_at DESC, l.id DESC';
    params.push(limit, offset);
    const rows = await this.db.all(
      `SELECT ${this.columns},
              c.name AS category_name, c.slug AS category_slug,
              t.name AS type_name, t.slug AS type_slug,
              (SELECT count(*) FROM listings.listing_photo p WHERE p.listing_id = l.id)::int AS photo_count,
              (SELECT p.path FROM listings.listing_photo p
                WHERE p.listing_id = l.id ORDER BY p.position ASC, p.id ASC LIMIT 1) AS cover_path
         ${this.from}
         ${clause}
        ORDER BY ${sort}
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    const countParams = where.length ? params.slice(0, params.length - 2) : [];
    const total = await this.db.value(`SELECT count(*)::int ${this.from} ${clause}`, countParams);
    return { listings: rows.map((row) => this.normalise(row)), total: Number(total) || 0 };
  }

  /** Full moderation snapshot: listing + photos + amenities + lifecycle history. */
  async detail(id) {
    const row = await this.db.one(
      `SELECT ${this.columns},
              c.id AS category_id, c.name AS category_name, c.slug AS category_slug,
              t.id AS taxonomy_type_id, t.name AS type_name, t.slug AS type_slug, t.description AS type_description
         ${this.from}
        WHERE l.id = $1`,
      [id]
    );
    if (!row) return null;
    const [photos, amenities, history] = await Promise.all([
      this.db.all(
        `SELECT id, path, position, created_at
           FROM listings.listing_photo WHERE listing_id = $1
          ORDER BY position ASC, id ASC`,
        [id]
      ),
      this.db.all(
        `SELECT a.id, a.slug, a.name
           FROM listings.listing_amenity la
           JOIN listings.amenity a ON a.id = la.amenity_id
          WHERE la.listing_id = $1
          ORDER BY a.name ASC`,
        [id]
      ),
      this.db.all(
        `SELECT id, from_status, to_status, reason, by_user_id, at
           FROM listings.status_history
          WHERE listing_id = $1
          ORDER BY at DESC, id DESC`,
        [id]
      ),
    ]);
    return { ...this.normalise(row), photos, amenities, history };
  }

  async statusCounts() {
    const rows = await this.db.all('SELECT status, count(*)::int AS total FROM listings.listing GROUP BY status');
    const out = { draft: 0, submitted: 0, live: 0, rejected: 0, deactivated: 0, all: 0 };
    for (const row of rows) {
      out[row.status] = Number(row.total);
      out.all += Number(row.total);
    }
    return out;
  }

  async oldestSubmittedAt() {
    return this.db.value(`SELECT min(updated_at) FROM listings.listing WHERE status = 'submitted'`);
  }

  /** Same field names MarketGateway returns from portal's HTTP payload. */
  normalise(row) {
    return {
      id: String(row.id),
      title: String(row.title || ''),
      description: String(row.description || ''),
      address: String(row.address || ''),
      city: String(row.city || ''),
      lat: row.lat === null || row.lat === undefined ? null : Number(row.lat),
      lng: row.lng === null || row.lng === undefined ? null : Number(row.lng),
      capacity: Number(row.capacity) || 0,
      rooms: Number(row.rooms) || 0,
      bathrooms: Number(row.bathrooms) || 0,
      area_sqm: row.area_sqm === null || row.area_sqm === undefined ? null : Number(row.area_sqm),
      rent_zar: Number(row.rent_zar) || 0,
      deposit_zar: Number(row.deposit_zar) || 0,
      period: String(row.period || 'month'),
      min_lease_months: Number(row.min_lease_months) || 0,
      available_from: row.available_from || null,
      available_to: row.available_to || null,
      status: String(row.status || ''),
      reject_reason: row.reject_reason ? String(row.reject_reason) : '',
      created_at: row.created_at || null,
      updated_at: row.updated_at || null,
      submitted_at: row.submitted_at || row.updated_at || null,
      type_name: row.type_name || '',
      type_slug: row.type_slug || '',
      type_description: row.type_description || '',
      category_name: row.category_name || '',
      category_slug: row.category_slug || '',
      landlord_id: row.landlord_id === null || row.landlord_id === undefined ? null : String(row.landlord_id),
      photo_count: Number(row.photo_count || 0),
      cover_path: row.cover_path || '',
      source: 'legacy-db',
    };
  }
}

module.exports = { LegacyMarketSource };
