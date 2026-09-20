'use strict';

const Taxonomy = require('../models/Taxonomy');

/**
 * TaxonomyRepository — reads `listings.taxonomy_category` / `taxonomy_type`
 * (seeded by db/seeds/taxonomy.sql, owned by services/portal). Read-only here.
 */
class TaxonomyRepository {
  constructor({ db }) {
    this.db = db;
  }

  /** Full tree, one round trip, two queries. @returns {Promise<Taxonomy>} */
  async loadTree() {
    const [categories, types] = await Promise.all([
      this.db.all('SELECT id, slug, name FROM listings.taxonomy_category ORDER BY id'),
      this.db.all('SELECT id, category_id, slug, name, description FROM listings.taxonomy_type ORDER BY category_id, name'),
    ]);

    const byCategory = new Map();
    const categoryIds = new Map(categories.map((c) => [String(c.id), String(c.slug)]));
    for (const row of types) {
      const slug = categoryIds.get(String(row.category_id));
      if (!slug) continue;
      if (!byCategory.has(slug)) byCategory.set(slug, []);
      byCategory.get(slug).push({
        id: row.id, slug: row.slug, name: row.name, description: row.description,
      });
    }

    return new Taxonomy(categories, byCategory);
  }

  /** Flat type list — the /search "property type" dropdown for a category. */
  async typesForCategory(categorySlug) {
    if (!categorySlug) return [];
    return this.db.all(
      `SELECT t.id, t.slug, t.name FROM listings.taxonomy_type t
       JOIN listings.taxonomy_category c ON c.id = t.category_id
       WHERE c.slug = $1 ORDER BY t.name`,
      [String(categorySlug)],
    );
  }
}

module.exports = TaxonomyRepository;
