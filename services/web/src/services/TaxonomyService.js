'use strict';

const Taxonomy = require('../models/Taxonomy');

/**
 * TaxonomyService — caches the category→type tree that db/seeds/taxonomy.sql
 * loaded. That seed holds ~230 types read on nearly every page, so it is kept in
 * process (5 min by default) instead of queried per request; the portal/staff
 * teams own any future invalidation.
 */
class TaxonomyService {
  /** @param {{taxonomyRepo, ttlMs?: number, logger?: object}} deps */
  constructor({ taxonomyRepo, ttlMs = 300000, logger }) {
    this.taxonomyRepo = taxonomyRepo;
    this.ttlMs = ttlMs;
    this.logger = logger ? logger.child('taxonomy') : null;
    /** @type {Taxonomy|null} */
    this.current = null;
    this.fetchedAt = 0;
  }

  /** @returns {Promise<Taxonomy>} never rejects: falls back to stale/empty tree */
  async load({ refresh = false } = {}) {
    if (!refresh && this.current && Date.now() - this.fetchedAt < this.ttlMs) return this.current;
    try {
      this.current = await this.taxonomyRepo.loadTree();
      this.fetchedAt = Date.now();
    } catch (err) {
      if (this.logger) this.logger.warn('taxonomy load failed, serving what we have', { message: err.message });
      if (!this.current) this.current = Taxonomy.empty();
      this.fetchedAt = Date.now();
    }
    return this.current;
  }

  async nameOfCategory(slug) { return (await this.load()).nameOfCategory(slug); }
  async nameOfType(slug) { return (await this.load()).nameOfType(slug); }

  /** Adds human labels to a SearchQuery's slugs (used in search headings). */
  async decorate(query) {
    const tree = await this.load();
    query.categoryName = tree.nameOfCategory(query.cat);
    query.typeName = tree.nameOfType(query.type);
    query.categories = tree.categories;
    return query;
  }

  invalidate() { this.current = null; this.fetchedAt = 0; }
}

module.exports = TaxonomyService;
