'use strict';

/**
 * ListingQaRepository — SQL only, for `listings.listing_post`, read here from the landlord's side.
 *
 * Web writes the rows (a seeker asks on the public page); portal owns the landlord's screen and
 * every statement below is scoped to `listings.listing.landlord_id`, so a guessed post or listing
 * id can never reach somebody else's conversation. `web` already filters to `visible` for the
 * public page; this side asks for everything, because a hidden post is a thing the landlord must
 * still see in order to reveal it.
 */
class ListingQaRepository {
  /** @param {object} db */
  constructor(db) {
    this.db = db;
  }

  /** Every post on one of this landlord's listings, oldest first; the service folds replies in. */
  async forListing(landlordId, listingId) {
    return this.db.query(
      `SELECT p.id, p.listing_id, p.parent_id, p.author_id, p.author_name, p.author_role,
              p.body, p.status, p.created_at
         FROM listings.listing_post p
         JOIN listings.listing l ON l.id = p.listing_id
        WHERE p.listing_id = $1 AND l.landlord_id = $2
        ORDER BY p.created_at, p.id`,
      [Number(listingId), Number(landlordId)],
    );
  }

  /**
   * Per-listing question counts, and how many of those threads the landlord has not answered.
   * A question is answered when a visible landlord reply exists under it — a seeker answering
   * another seeker does not take it off the landlord's list, because the landlord is the one who
   * knows the lease. One statement, because the dashboard and the listings buttons must agree.
   */
  async summary(landlordId) {
    return this.db.query(
      `SELECT l.id AS listing_id, l.title,
              count(*)::int AS questions,
              count(*) FILTER (WHERE NOT EXISTS (
                SELECT 1 FROM listings.listing_post r
                 WHERE r.parent_id = p.id AND r.status = 'visible' AND r.author_role = 'landlord'
              ))::int AS unanswered
         FROM listings.listing_post p
         JOIN listings.listing l ON l.id = p.listing_id
        WHERE p.parent_id IS NULL AND p.status = 'visible' AND l.landlord_id = $1
        GROUP BY l.id, l.title
        ORDER BY unanswered DESC, l.title`,
      [Number(landlordId)],
    );
  }

  /** One post on one of this landlord's listings, any status. */
  async find(landlordId, listingId, postId) {
    const rows = await this.db.query(
      `SELECT p.id, p.listing_id, p.parent_id, p.author_id, p.author_name, p.author_role,
              p.body, p.status, p.created_at
         FROM listings.listing_post p
         JOIN listings.listing l ON l.id = p.listing_id
        WHERE p.id = $1 AND p.listing_id = $2 AND l.landlord_id = $3`,
      [Number(postId), Number(listingId), Number(landlordId)],
    );
    return (rows && rows[0]) || null;
  }

  async insertReply({ listingId, parentId, authorId, authorName, body }) {
    const rows = await this.db.query(
      `INSERT INTO listings.listing_post
         (listing_id, parent_id, author_id, author_name, author_role, body)
       VALUES ($1, $2, $3, $4, 'landlord', $5)
       RETURNING id, listing_id, parent_id, author_name, author_role, body, status, created_at`,
      [Number(listingId), Number(parentId), Number(authorId), String(authorName || 'The landlord'), String(body)],
    );
    return rows[0];
  }

  /** Hide or reveal, scoped to the landlord's own listing; returns true when a row changed. */
  async setStatus(landlordId, listingId, postId, status) {
    const rows = await this.db.query(
      `UPDATE listings.listing_post p
          SET status = $4, updated_at = now()
         FROM listings.listing l
        WHERE p.id = $1 AND p.listing_id = $2 AND l.id = p.listing_id AND l.landlord_id = $3
        RETURNING p.id`,
      [Number(postId), Number(listingId), Number(landlordId), String(status)],
    );
    return rows.length > 0;
  }
}

module.exports = { ListingQaRepository };
