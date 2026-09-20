'use strict';

/** listings.listing_photo SQL. Every read/write is joined through the owning listing. */
class PhotoRepository {
  constructor(db) {
    this.db = db;
  }

  async listForListing(landlordId, listingId, client = null) {
    return this.db.all(`
      SELECT p.id, p.listing_id, p.path, p.position, p.created_at
      FROM listings.listing_photo p
      JOIN listings.listing l ON l.id = p.listing_id
      WHERE l.landlord_id = $1 AND p.listing_id = $2
      ORDER BY p.position, p.id`, [landlordId, listingId], client);
  }

  async countForListing(landlordId, listingId, client = null) {
    const n = await this.db.value(`
      SELECT count(*)::int FROM listings.listing_photo p
      JOIN listings.listing l ON l.id = p.listing_id
      WHERE l.landlord_id = $1 AND p.listing_id = $2`, [landlordId, listingId], client);
    return Number(n);
  }

  async nextPosition(landlordId, listingId, client = null) {
    const n = await this.db.value(`
      SELECT COALESCE(max(position), -1) + 1 FROM listings.listing_photo p
      JOIN listings.listing l ON l.id = p.listing_id
      WHERE l.landlord_id = $1 AND p.listing_id = $2`, [landlordId, listingId], client);
    return Number(n);
  }

  async insert(landlordId, listingId, relativePath, position = null, client = null) {
    const pos = position ?? await this.nextPosition(landlordId, listingId, client);
    return this.db.one(`
      INSERT INTO listings.listing_photo (listing_id, path, position)
      SELECT $1::bigint, $2, $3
      WHERE EXISTS (SELECT 1 FROM listings.listing WHERE id = $1 AND landlord_id = $4)
      RETURNING id, listing_id, path, position, created_at`,
    [listingId, relativePath, pos, landlordId], client);
  }

  async findOwned(landlordId, photoId) {
    return this.db.one(`
      SELECT p.id, p.listing_id, p.path, p.position
      FROM listings.listing_photo p
      JOIN listings.listing l ON l.id = p.listing_id
      WHERE l.landlord_id = $1 AND p.id = $2`, [landlordId, photoId]);
  }

  /** Returns the deleted row (so the file can be unlinked) or null. */
  async delete(landlordId, photoId) {
    const rows = await this.db.all(`
      DELETE FROM listings.listing_photo p
      WHERE p.id = $2 AND EXISTS (SELECT 1 FROM listings.listing l WHERE l.id = p.listing_id AND l.landlord_id = $1)
      RETURNING p.id, p.listing_id, p.path`, [landlordId, photoId]);
    return rows[0] ?? null;
  }
}

module.exports = { PhotoRepository };
