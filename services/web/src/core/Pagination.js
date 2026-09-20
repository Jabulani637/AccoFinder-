'use strict';

/**
 * Pagination — the maths behind the 24-per-page search/feed.
 *
 * Pure value object: it never touches the DB, it only turns (total, page,
 * perPage) into the LIMIT/OFFSET the repository needs plus the window of page
 * links a view can render.
 */
class Pagination {
  static DEFAULT_PER_PAGE = 24;
  static MAX_PER_PAGE = 60;

  constructor({ total = 0, page = 1, perPage = Pagination.DEFAULT_PER_PAGE } = {}) {
    this.perPage = Math.min(Pagination.MAX_PER_PAGE, Math.max(1, Number(perPage) || Pagination.DEFAULT_PER_PAGE));
    this.total = Math.max(0, Number(total) || 0);
    this.pageCount = Math.max(1, Math.ceil(this.total / this.perPage));
    this.page = Math.min(this.pageCount, Math.max(1, Number(page) || 1));
  }

  get offset() { return (this.page - 1) * this.perPage; }
  get limit() { return this.perPage; }
  get hasNext() { return this.page < this.pageCount; }
  get hasPrev() { return this.page > 1; }
  get nextPage() { return this.page + 1; }
  get prevPage() { return this.page - 1; }
  get from() { return this.total === 0 ? 0 : this.offset + 1; }
  get to() { return Math.min(this.total, this.offset + this.perPage); }
  get isEmpty() { return this.total === 0; }

  /** Page numbers to show, windowed around the current page (never more than 7). */
  get window() {
    const radius = 3;
    let start = Math.max(1, this.page - radius);
    const end = Math.min(this.pageCount, start + radius * 2);
    start = Math.max(1, end - radius * 2);
    const out = [];
    for (let p = start; p <= end; p += 1) out.push(p);
    return out;
  }

  /** Extra query params to keep on every pagination link. */
  links(baseQuery = {}) {
    return this.window.map((p) => ({ page: p, query: { ...baseQuery, page: p > 1 ? p : undefined } }));
  }

  toJSON() {
    return {
      page: this.page, per_page: this.perPage, total: this.total,
      page_count: this.pageCount, has_next: this.hasNext, has_prev: this.hasPrev,
    };
  }
}

module.exports = Pagination;
