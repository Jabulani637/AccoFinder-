'use strict';

/**
 * ListingQaRepository — SQL only, for `listings.listing_post`: the public questions and comments
 * under a listing.
 *
 * The table lives in the `listings` schema (the landlord service's own), like
 * `listing_demand_event` — and for the same reason: the act being stored happens on the public
 * page, so routing it through portal would put a service that is not in the request between a
 * seeker's question and the listing it belongs to. Portal reads the same rows for the landlord's
 * Questions screen; neither service owns a copy.
 *
 * Reads here never filter by author: hiding is the landlord's decision, taken in portal, and this
 * repository only ever returns `visible` rows. Ordering is by id inside one listing, because
 * `created_at` can tie within a transaction and the id is the stable thread order.
 */
class ListingQaRepository {
  /** @param {{db: object, logger?: object}} deps */
  constructor({ db, logger }) {
    this.db = db;
    this.logger = logger ? logger.child('listing-qa') : null;
  }

  /** Every visible post on one listing, oldest first; the service folds replies into their root. */
  async visibleForListing(listingId) {
    const id = Number(listingId);
    if (!Number.isFinite(id) || id <= 0) return [];
    const { rows } = await this.db.query(
      `SELECT id, listing_id, parent_id, author_id, author_name, author_role, body, created_at
         FROM listings.listing_post
        WHERE listing_id = $1 AND status = 'visible'
        ORDER BY created_at, id`,
      [Math.trunc(id)],
    );
    return rows;
  }

  /** One post on one listing, visible or not — the reply path asks before it writes. */
  async find(listingId, postId) {
    const listing = Number(listingId);
    const post = Number(postId);
    if (!Number.isFinite(listing) || !Number.isFinite(post) || listing <= 0 || post <= 0) return null;
    const { rows } = await this.db.query(
      `SELECT id, listing_id, parent_id, author_id, author_name, author_role, body, status, created_at
         FROM listings.listing_post
        WHERE id = $1 AND listing_id = $2`,
      [Math.trunc(post), Math.trunc(listing)],
    );
    return (rows && rows[0]) || null;
  }

  /**
   * @param {{listingId:number, parentId:number|null, authorId:number, authorName:string,
   *          authorRole:string, body:string}} post
   * @returns {Promise<object>} the row the page will print
   */
  async insert({ listingId, parentId = null, authorId, authorName, authorRole, body }) {
    const { rows } = await this.db.query(
      `INSERT INTO listings.listing_post
         (listing_id, parent_id, author_id, author_name, author_role, body)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, listing_id, parent_id, author_id, author_name, author_role, body, status, created_at`,
      [Math.trunc(Number(listingId)), parentId === null ? null : Math.trunc(Number(parentId)),
        authorId === null || authorId === undefined ? null : Math.trunc(Number(authorId)),
        String(authorName || ''), String(authorRole || 'seeker'), String(body)],
    );
    return rows[0];
  }
}

module.exports = ListingQaRepository;
