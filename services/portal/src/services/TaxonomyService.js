'use strict';

/** listings.taxonomy_* + listings.amenity, shaped for the two-step category -> type picker. */
class TaxonomyService {
  constructor({ taxonomy }) {
    this.taxonomy = taxonomy;
    this.cache = null;
    this.cachedAt = 0;
  }

  /** @returns {Promise<{categories: Array, amenities: Array}>} */
  async tree({ live = false } = {}) {
    if (!live && this.cache && Date.now() - this.cachedAt < 60_000) {
      return this.cache;
    }
    const [rows, amenities] = await Promise.all([this.taxonomy.categoryTypeRows(), this.taxonomy.amenities()]);
    const byId = new Map();
    for (const row of rows) {
      const key = String(row.category_id);
      if (!byId.has(key)) {
        byId.set(key, { id: row.category_id, slug: row.category_slug, name: row.category_name, types: [] });
      }
      byId.get(key).types.push({
        id: row.type_id, slug: row.type_slug, name: row.type_name, description: row.type_description,
      });
    }
    const tree = { categories: [...byId.values()], amenities: amenities.map((a) => ({ id: a.id, slug: a.slug, name: a.name })) };
    this.cache = tree;
    this.cachedAt = Date.now();
    return tree;
  }

  async categories() { return (await this.tree()).categories; }

  async amenities() { return (await this.tree()).amenities; }

  /** Selected amenity slugs for a listing (edit form checkboxes). */
  async slugsForListing(listingId) {
    const rows = await this.taxonomy.amenitySlugsForListing(listingId);
    return rows.map((r) => r.slug);
  }

  /** Throws a field error shape when the type is not in listings.taxonomy_type. */
  async assertType(typeId, errors) {
    if (!typeId) return;
    if (!(await this.taxonomy.typeExists(typeId))) errors.type_id = 'That property type does not exist';
  }

  /** Maps slugs -> amenity ids, reporting unknown slugs. */
  async resolveAmenities(slugs) {
    if (!slugs || !slugs.length) return { ids: [], unknown: [] };
    const rows = await this.taxonomy.amenityIdsBySlugs(slugs);
    const known = new Set(rows.map((r) => r.slug));
    return { ids: rows.map((r) => r.id), unknown: slugs.filter((s) => !known.has(s)) };
  }
}

module.exports = { TaxonomyService };
