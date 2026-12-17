'use strict';
const crypto = require('crypto');
const { HttpError } = require('../core/HttpError');

/**
 * EventsController — GET /api/events, the §3.4 outbox tail.
 *
 * This is the only part of the old AuditController that stayed on the staff desk. The audit *feed* — the page and
 * the JSON a reviewer reads — moved to Operations with the actions that write it (roles brief §8), because a log
 * of moderation belongs next to the console that moderates.
 *
 * The outbox did not move because its callers did not ask for it to: notify and any exporter poll this URL with
 * `X-Internal-Token`, and a machine client's base URL is not something a refactor may change on its behalf. The
 * rows themselves are written by Operations since §8 — every decision that lands in `staff.events` now comes from
 * that desk — which is why the read stayed where the schema lives rather than following the audit page.
 *
 * Read-only, no session, no state change: the token is the whole gate, and it is compared in constant time.
 */
class EventsController {
  constructor({ reviews, config }) {
    this.reviews = reviews;
    this.config = config;
  }

  /**
   * GET /api/events?after_id=&type=&limit= — the staff outbox (CONTRACTS §3.4).
   * Machine endpoint: X-Internal-Token only, no session, and it never mutates state.
   */
  outbox = async (req, res) => {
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

module.exports = { EventsController };
