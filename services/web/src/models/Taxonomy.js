'use strict';

/**
 * Taxonomy — the category→type tree read from `listings.taxonomy_category` and
 * `listings.taxonomy_type` (seeded once by db/seeds/taxonomy.sql).
 *
 * Built once per process (Repository + service cache); used for the home
 * category quick-links, the /search filter sidebar and GET /api/taxonomy.
 */
class Taxonomy {
  /** @param {{id,slug,name}[]} categories @param {Map<string, {id,slug,name,description}[]>} typesByCategory */
  constructor(categories = [], typesByCategory = new Map()) {
    this.categories = categories.map((c) => ({
      id: Number(c.id),
      slug: String(c.slug),
      name: String(c.name),
      types: (typesByCategory.get(String(c.slug)) || []).map((t) => ({
        id: Number(t.id),
        slug: String(t.slug),
        name: String(t.name),
        description: String(t.description || ''),
      })),
    }));
  }

  static empty() { return new Taxonomy([], new Map()); }

  get isEmpty() { return this.categories.length === 0; }
  get count() { return this.categories.length; }

  findCategory(slug) {
    const s = String(slug || '').toLowerCase();
    return this.categories.find((c) => c.slug === s) || null;
  }

  findType(slug) {
    const s = String(slug || '').toLowerCase();
    for (const category of this.categories) {
      const found = category.types.find((t) => t.slug === s);
      if (found) return { ...found, category };
    }
    return null;
  }

  nameOfCategory(slug) {
    const c = this.findCategory(slug);
    return c ? c.name : '';
  }

  nameOfType(slug) {
    const t = this.findType(slug);
    return t ? t.name : '';
  }

  /** The handful of categories a seeker actually clicks on the home sidebar. */
  featured(limit = 6) {
    return this.categories.slice(0, limit);
  }

  /** Tree in the GET /api/taxonomy shape. */
  toJSON() {
    return {
      categories: this.categories.map((c) => ({
        slug: c.slug,
        name: c.name,
        types: c.types.map((t) => ({ slug: t.slug, name: t.name, description: t.description })),
      })),
    };
  }
}

module.exports = Taxonomy;
