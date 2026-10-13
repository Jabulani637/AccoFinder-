'use strict';

/**
 * NearbyCache — `applications.listing_nearby_cache`, the 24 h stand-in for a vendor bill.
 *
 * Amenities are asked from a geocoder that answers about one request per second, and five
 * buckets is up to twenty queries. Without a cache, every seeker who opens a popular
 * listing pays for the same sweep again — and the platform pays the vendor. So the answer
 * is stored per listing and re-read until it is a day old, which is far longer than a
 * coffee shop moves house.
 *
 * The table's `listing_id` is a foreign key, so a fixture listing (which exists only in
 * memory) cannot be stored. `write()` therefore swallows and logs: a lost cache costs a
 * vendor call tomorrow, while a thrown error would cost the seeker the page they are on.
 */
class NearbyCache {
  constructor({ db, logger, ttlMs = 24 * 60 * 60 * 1000 }) {
    this.db = db;
    this.logger = logger ? logger.child('nearby-cache') : null;
    this.ttlMs = ttlMs;
  }

  /** @returns {Promise<{payload:object, fetchedAt:Date}|null>} nothing when absent or stale */
  async read(listingId) {
    const id = Number(listingId);
    if (!Number.isFinite(id) || id <= 0) return null;
    let row = null;
    try {
      row = await this.db.one('SELECT payload, fetched_at FROM applications.listing_nearby_cache WHERE listing_id = $1', [id]);
    } catch (err) {
      if (this.logger) this.logger.warn('nearby cache read failed', { message: err.message });
      return null;
    }
    if (!row) return null;
    const fetchedAt = row.fetched_at ? new Date(row.fetched_at) : null;
    // A row we cannot date is treated as expired rather than trusted forever.
    if (!fetchedAt || Number.isNaN(fetchedAt.getTime()) || Date.now() - fetchedAt.getTime() > this.ttlMs) return null;
    return { payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload, fetchedAt };
  }

  async write(listingId, payload) {
    const id = Number(listingId);
    if (!Number.isFinite(id) || id <= 0) return false;
    try {
      await this.db.query(
        `INSERT INTO applications.listing_nearby_cache (listing_id, payload, fetched_at)
         VALUES ($1, $2::jsonb, now())
         ON CONFLICT (listing_id) DO UPDATE SET payload = EXCLUDED.payload, fetched_at = now()`,
        [id, JSON.stringify(payload || {})],
      );
      return true;
    } catch (err) {
      if (this.logger) this.logger.warn('nearby cache write failed', { message: err.message });
      return false;
    }
  }
}

module.exports = NearbyCache;
