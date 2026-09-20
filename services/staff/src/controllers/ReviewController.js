'use strict';

/**
 * ReviewController — the staff moderation surface.
 *
 * HTML:  GET  /review                     submitted queue (oldest change first)
 *        GET  /review/:id                 full listing snapshot + approve/reject forms
 * JSON:  GET  /api/review-queue           queue as JSON (docs/CONTRACTS.md §4)
 *        GET  /api/review/:id             one snapshot as JSON
 *        POST /api/review/:listing_id     {decision:'approve'|'reject', reason}
 *
 * Role gating happens in Router (staff/admin only) and the CSRF header rule in
 * App.xhrOnly(); the 400/404/409 business errors come from ReviewService and are
 * rendered by the App error middleware as {"error":{code,message}}.
 *
 * The decision response is deliberately chatty, because it is the proof of the
 * two-phase write: the new status, the market-side status_history id, the market
 * outbox event id, staff's own review_log + staff.events ids, and which source
 * (portal API or transitional read-through) actually moved the row.
 */
class ReviewController {
  constructor({ review }) {
    this.review = review;
  }

  queue = async (req, res) => {
    const result = await this.review.queue({ limit: 200 });
    res.render('review_queue', { title: 'Review queue', result, rows: result.rows, user: req.user });
  };

  detail = async (req, res) => {
    const snapshot = await this.review.detail(req.params.id);
    res.render('review_detail', { title: `Review · ${snapshot.listing.title}`, snapshot, user: req.user });
  };

  apiQueue = async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 500);
    const result = await this.review.queue({ limit });
    res.json({
      count: result.rows.length,
      total: result.total,
      source: result.source,
      queue: this.review.queueJson(result),
    });
  };

  apiDetail = async (req, res) => {
    const snapshot = await this.review.detail(req.params.id);
    res.json({ source: snapshot.source, ...snapshot });
  };

  decide = async (req, res) => {
    const result = await this.review.decide({
      listingId: req.params.listing_id,
      body: req.body || {},
      reviewer: req.user,
    });
    res.json({ ok: true, ...result });
  };
}

module.exports = { ReviewController };
