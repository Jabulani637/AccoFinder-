'use strict';

/**
 * listings.property_photo SQL — the building's own gallery (yard, gate, laundry).
 *
 * The shape is PhotoRepository's, deliberately: same ownership join, same guarded INSERT…SELECT,
 * same DELETE…RETURNING, one table swapped for the other. A photo of a building is not a photo of a
 * unit and the two never substitute for each other (2-screens/02 §L2 shows them as two bands), so
 * keeping the files parallel is cheaper than merging them into one class with a switch inside.
 *
 * Every read and write is joined through listings.property by landlord_id: a guessed photo id from
 * another landlord reads as "not yours" rather than as somebody else's picture.
 */
class PropertyPhotoRepository {
  constructor(db) {
    this.db = db;
  }

  async listForProperty(landlordId, propertyId, client = null) {
    return this.db.all(`
      SELECT pp.id, pp.property_id, pp.path, pp.position, pp.created_at
      FROM listings.property_photo pp
      JOIN listings.property p ON p.id = pp.property_id
      WHERE p.landlord_id = $1 AND pp.property_id = $2
      ORDER BY pp.position, pp.id`, [landlordId, propertyId], client);
  }

  async countForProperty(landlordId, propertyId, client = null) {
    const n = await this.db.value(`
      SELECT count(*)::int FROM listings.property_photo pp
      JOIN listings.property p ON p.id = pp.property_id
      WHERE p.landlord_id = $1 AND pp.property_id = $2`, [landlordId, propertyId], client);
    return Number(n);
  }

  async nextPosition(landlordId, propertyId, client = null) {
    const n = await this.db.value(`
      SELECT COALESCE(max(position), -1) + 1 FROM listings.property_photo pp
      JOIN listings.property p ON p.id = pp.property_id
      WHERE p.landlord_id = $1 AND pp.property_id = $2`, [landlordId, propertyId], client);
    return Number(n);
  }

  /** The first image of the gallery — the picture L1 and L2 put on the building's card. */
  async coverPath(landlordId, propertyId, client = null) {
    return this.db.value(`
      SELECT pp.path FROM listings.property_photo pp
      JOIN listings.property p ON p.id = pp.property_id
      WHERE p.landlord_id = $1 AND pp.property_id = $2
      ORDER BY pp.position, pp.id LIMIT 1`, [landlordId, propertyId], client);
  }

  async insert(landlordId, propertyId, relativePath, position = null, client = null) {
    const pos = position ?? await this.nextPosition(landlordId, propertyId, client);
    return this.db.one(`
      INSERT INTO listings.property_photo (property_id, path, position)
      SELECT $1::bigint, $2, $3
      WHERE EXISTS (SELECT 1 FROM listings.property WHERE id = $1 AND landlord_id = $4)
      RETURNING id, property_id, path, position, created_at`,
    [propertyId, relativePath, pos, landlordId], client);
  }

  async findOwned(landlordId, photoId) {
    return this.db.one(`
      SELECT pp.id, pp.property_id, pp.path, pp.position
      FROM listings.property_photo pp
      JOIN listings.property p ON p.id = pp.property_id
      WHERE p.landlord_id = $1 AND pp.id = $2`, [landlordId, photoId]);
  }

  /** Returns the deleted row (so the stored bytes can be unlinked) or null. */
  async delete(landlordId, photoId) {
    const rows = await this.db.all(`
      DELETE FROM listings.property_photo pp
      WHERE pp.id = $2 AND EXISTS (SELECT 1 FROM listings.property p WHERE p.id = pp.property_id AND p.landlord_id = $1)
      RETURNING pp.id, pp.property_id, pp.path`, [landlordId, photoId]);
    return rows[0] ?? null;
  }
}

module.exports = { PropertyPhotoRepository };
