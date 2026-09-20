'use strict';

/**
 * ListingController — GET /listings : read-only oversight browse across every status
 * (?status= tabs, ?q= title/city/address search, ?page= paging). Staff never edits
 * listing content here; the only write this portal makes is the status transition on
 * /review/:id, which goes through the listing owner (CONTRACTS §8.3).
 */
class ListingController {
  constructor({ listings }) {
    this.listings = listings;
  }

  index = async (req, res) => {
    const result = await this.listings.browse(req.query);
    res.render('listings', { title: 'All listings', result, user: req.user });
  };

  /** GET /api/listings — the same browse as JSON. */
  api = async (req, res) => {
    const result = await this.listings.browse(req.query);
    res.json({
      ok: true,
      count: result.rows.length,
      total: result.total,
      page: result.page,
      pages: result.pages,
      status: result.status,
      q: result.q,
      source: result.source,
      counts: result.counts,
      listings: result.rows.map((row) => ({
        id: row.id,
        title: row.title,
        status: row.status,
        city: row.city,
        rent_zar: row.rent_zar,
        landlord_id: row.landlord_id,
        landlord_name: row.landlord_name,
        photos: row.photo_count,
        submitted_at: row.submitted_at,
        updated_at: row.updated_at,
        reject_reason: row.reject_reason,
      })),
    });
  };
}

module.exports = { ListingController };
