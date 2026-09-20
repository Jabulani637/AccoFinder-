'use strict';

/**
 * ListingService — read-only oversight browse (GET /listings), every status, over
 * the listing owner's API (§8.1) with the same transitional fallback as the queue.
 *
 * Staff never creates, edits or deletes listing content: the only write this portal
 * makes is the status transition, and that goes through ReviewService → MarketGateway.
 */
class ListingService {
  constructor({ market, media, identity }) {
    this.market = market;
    this.media = media;
    this.identity = identity;
  }

  static STATUSES = ['all', 'draft', 'submitted', 'live', 'rejected', 'deactivated'];
  static PER_PAGE = 25;

  static clampInt(value, fallback, max) {
    const n = parseInt(value, 10);
    if (!Number.isFinite(n) || n < 1) return fallback;
    return Math.min(n, max);
  }

  normalise({ status, q, page, limit } = {}) {
    const clean = String(status || '').toLowerCase();
    const perPage = Math.min(Math.max(parseInt(limit, 10) || ListingService.PER_PAGE, 1), 100);
    return {
      status: ListingService.STATUSES.includes(clean) ? clean : 'all',
      q: String(q || '').trim().slice(0, 120),
      page: ListingService.clampInt(page, 1, 10000),
      perPage,
    };
  }

  async browse(params = {}) {
    const opts = this.normalise(params);
    const [result, counts] = await Promise.all([
      this.market.list({
        status: opts.status,
        q: opts.q,
        page: opts.page,
        limit: opts.perPage,
      }),
      this.market.statusCounts(),
    ]);

    const rows = result.listings;
    const total = Number(result.total || rows.length) || rows.length;
    const pages = Math.max(1, Math.ceil(total / opts.perPage));
    const current = Math.min(opts.page, pages);
    const cards = await this.identity.users(rows.map((row) => row.landlord_id));

    return {
      ...opts,
      page: current,
      rows: rows.map((row) => ({
        ...row,
        cover_url: row.cover_path ? this.media.photo(row.cover_path) : '',
        landlord_name: cards.get(String(row.landlord_id || '')) ? cards.get(String(row.landlord_id)).full_name : (row.landlord_id ? `User #${row.landlord_id}` : '—'),
      })),
      total,
      pages,
      counts,
      source: result.source,
    };
  }
}

module.exports = { ListingService };
