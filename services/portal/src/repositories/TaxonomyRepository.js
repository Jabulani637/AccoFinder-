'use strict';

/** listings.taxonomy_category / taxonomy_type / amenity / listing_amenity lookups. */
class TaxonomyRepository {
  constructor(db) {
    this.db = db;
  }

  /** Flat join; the service groups it into the category -> type tree. */
  async categoryTypeRows() {
    return this.db.all(`
      SELECT c.id AS category_id, c.slug AS category_slug, c.name AS category_name,
             t.id AS type_id, t.slug AS type_slug, t.name AS type_name, t.description AS type_description
      FROM listings.taxonomy_category c
      JOIN listings.taxonomy_type t ON t.category_id = c.id
      ORDER BY c.name, t.name`);
  }

  async amenities() {
    return this.db.all('SELECT id, slug, name FROM listings.amenity ORDER BY name');
  }

  async typeExists(typeId) {
    return this.db.exists('SELECT 1 FROM listings.taxonomy_type WHERE id = $1', [typeId]);
  }

  /** Keeps only slugs that exist, returning [{id, slug}]. */
  async amenityIdsBySlugs(slugs) {
    if (!slugs || !slugs.length) return [];
    return this.db.all('SELECT id, slug FROM listings.amenity WHERE slug = ANY($1::text[])', [slugs]);
  }

  async amenitySlugsForListing(listingId) {
    return this.db.all(`
      SELECT a.slug, a.name FROM listings.listing_amenity la
      JOIN listings.amenity a ON a.id = la.amenity_id
      WHERE la.listing_id = $1 ORDER BY a.name`, [listingId]);
  }
}

module.exports = { TaxonomyRepository };
