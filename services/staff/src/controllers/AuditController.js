'use strict';
const crypto = require('crypto');
const { HttpError } = require('../core/HttpError');

/**
 * AuditController — GET /audit : everything this portal's staff did, in one place.
 *
 *   staff.review_log        listing decisions (+ the pre-change snapshot)
 *   staff.user_admin_log    suspensions, reinstatements, role/verification changes
 *                           and provider approvals, including the ones that failed
 *
 * It also serves the §3.4 outbox (GET /api/events) so a consumer (notify, an
 * exporter) can tail staff's decisions without reading this database.
 */
class AuditController {
  constructor({ review, userAdmin, reviews, config }) {
    this.review = review;
    this.userAdmin = userAdmin;
    this.reviews = reviews;
    this.config = config;
  }

  index = async (req, res) => {
    const page = req.query.page;
    const [decisions, actions] = await Promise.all([
      this.review.auditFeed({ page, limit: 25 }),
      this.userAdmin.adminFeed({ page, limit: 25 }),
    ]);
    res.render('audit', {
      title: 'Audit log',
      feed: decisions,
      actions,
      user: req.user,
    });
  };

  /** GET /api/audit — both feeds as JSON. */
  api = async (req, res) => {
    const [decisions, actions] = await Promise.all([
      this.review.auditFeed({ page: req.query.page, limit: req.query.limit }),
      this.userAdmin.adminFeed({ page: req.query.page, limit: req.query.limit }),
    ]);
    res.json({ ok: true, decisions, actions });
  };

  /**
   * GET /api/events?after_id=&type=&limit= — the staff outbox (CONTRACTS §3.4).
   * Machine endpoint: X-Internal-Token only, no session, and it never mutates state.
   */
  events = async (req, res) => {
    const presented = String(req.get('x-internal-token') || '');
    const expected = this.config.internalSecret;
    // Two empty buffers compare equal, so without this an unset secret would
    // answer a caller that sent no token at all.
    if (!expected) throw HttpError.unavailable('This service has no CF_INTERNAL_SECRET configured');
    const same = presented.length === expected.length
      && crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(expected));
    if (!same) throw HttpError.forbidden('Internal token required');

    const afterId = Math.max(0, parseInt(req.query.after_id, 10) || 0);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
    const type = String(req.query.type || '').trim().slice(0, 80);
    const rows = await this.reviews.eventFeed({ afterId, type: type || null, limit });
    res.json({
      service: this.config.serviceName,
      events: rows.map((row) => ({ ...row, payload: row.payload || {} })),
      last_id: rows.length ? rows[rows.length - 1].id : afterId,
      latest_id: await this.reviews.lastEventId(),
    });
  };
}

module.exports = { AuditController };
