'use strict';
const { HttpError } = require('../core/HttpError');
const { ListingReviewService } = require('../services/ListingReviewService');

/**
 * ReviewController — the listing moderation surface, on the admin console (§8).
 *
 * HTML:  GET  /admin/review             the queue (oldest change first, ?status=&q=&page=&limit=)
 *        GET  /admin/review/:id         full listing snapshot + the decisions legal where it stands
 *        POST /admin/review/:id         a decision from a form (formCsrf + adminPage)
 * JSON:  GET  /api/review-queue         the same queue as JSON (CONTRACTS §4)
 *        GET  /api/review/:id           one snapshot as JSON
 *        POST /api/review/:listing_id   {decision, reason} — the tier is admin, not board (xhrOnly + adminApi)
 *
 * The tiering is the reason this file exists separately from staff's: reading somebody's listing queue is a
 * back-office job, deciding one changes what another member may do, and those are two doors on this host now
 * (core/SessionAuth.js). The service re-checks both, so a route registered with the wrong guard still cannot
 * decide anything.
 *
 * A decision posted from the page redirects with the sentence that names what actually happened, the way
 * /admin/applications/:id/decide does: a refresh of a posted decision must not post it twice, and a reviewer who
 * was refused for want of a reason must not lose the paragraph they typed.
 *
 * The JSON decision reply is deliberately chatty, because it is the proof of the two-phase write: the new status,
 * portal's status_history id, portal's outbox event id, this console's review_log + staff.events ids, and which
 * source moved the row.
 */
class ReviewController {
  constructor({ review }) {
    this.review = review;
  }

  #denied(err) {
    return err instanceof HttpError && err.status === 403;
  }

  #forbidden(res, user) {
    return res.status(403).render('forbidden', { title: 'Listing moderation', reason: 'admin', user });
  }

  /** Words for the redirect, keyed by decision — the same four outcomes the form can post. */
  static NOTICE = {
    approve: 'Approved — the listing is on the marketplace and the provider has been told.',
    reject: 'Rejected, with the reason sent to the provider.',
    takedown: 'Taken down at once, with the reason sent to the provider.',
    restore: 'Put back on the marketplace, and the take-down cleared.',
  };

  // ------------------------------------------------------------------ HTML reads

  board = async (req, res, { status = 200, error = null } = {}) => {
    try {
      const result = await this.review.queue(req.user, req.query || {});
      return res.status(status).render('review_queue', {
        title: 'Review queue',
        user: req.user,
        result,
        rows: result.rows,
        // The raw query next to the applied filters: every chip, row link and page link is built from the URL
        // that is actually open, so a filtered queue survives being clicked into, reloaded and shared.
        query: req.query || {},
        active: 'review',
        error: error || (typeof req.query.error === 'string' ? req.query.error : null),
        notice: typeof req.query.notice === 'string' ? req.query.notice : null,
      });
    } catch (err) {
      if (this.#denied(err)) return this.#forbidden(res, req.user);
      throw err;
    }
  };

  detail = async (req, res, { status = 200, error = null } = {}) => {
    try {
      const snapshot = await this.review.detail(req.user, req.params.id);
      return res.status(status).render('review_detail', {
        title: `Review · ${snapshot.listing.title}`,
        user: req.user,
        snapshot,
        listingId: req.params.id,
        active: 'review',
        // The board tier may read; only the administrator tier is offered the buttons. A request that came
        // through no guard at all (a unit harness) is treated as able, so the page still renders.
        canDecide: req.isAdmin !== false,
        error,
        notice: typeof req.query.notice === 'string' ? req.query.notice : null,
      });
    } catch (err) {
      if (this.#denied(err)) return this.#forbidden(res, req.user);
      if (err instanceof HttpError && err.status === 404) {
        return this.board(req, res, { status: 404, error: 'That listing does not exist' });
      }
      throw err;
    }
  };

  // ------------------------------------------------------------------ JSON reads

  apiQueue = async (req, res) => {
    // staff's JSON twin defaulted to 50 rows and clamped 1..500; the page defaults to 200. Kept as it was.
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), ListingReviewService.MAX_PER_PAGE);
    const result = await this.review.queue(req.user, { ...req.query, limit });
    res.json({
      count: result.rows.length,
      total: result.total,
      page: result.page,
      pages: result.pages,
      status: result.status,
      q: result.q,
      source: result.source,
      queue: this.review.queueJson(result),
    });
  };

  apiDetail = async (req, res) => {
    const snapshot = await this.review.detail(req.user, req.params.id);
    res.json({ source: snapshot.source, ...snapshot });
  };

  // --------------------------------------------------------------------- writes

  /** POST /admin/review/:id — the form on the review page. `decision` names which of the four. */
  decide = async (req, res) => {
    const id = req.params.id;
    try {
      const result = await this.review.decide(req.user, id, req.body || {});
      const notice = `${ReviewController.NOTICE[result.decision] || 'Decision recorded.'} Listing #${result.listing_id} is now ${result.status}.`;
      return res.redirect(303, `/admin/review/${id}?${new URLSearchParams({ notice })}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.detail(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  /** POST /api/review/:listing_id — the same decide() for a script; the reply is the proof of the write. */
  apiDecide = async (req, res) => {
    const result = await this.review.decide(req.user, req.params.listing_id, req.body || {});
    res.json({ ok: true, ...result });
  };
}

module.exports = { ReviewController };
