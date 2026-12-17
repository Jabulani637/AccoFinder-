'use strict';

/**
 * ReviewRepo — SQL against the ONE database this service owns: `acco_staff`,
 * schema `staff` (docs/ARCHITECTURE §3, CONTRACTS §8.3 "writes only acco_staff").
 *
 *   staff.review_log  one row per decision, with the pre-change listing snapshot
 *   staff.events      the moderation outbox (§3.4) — consumers pull GET /api/events
 *
 * READS ONLY, and fewer than it used to hold. The decision INSERT and the audit feed left with the routes: since
 * roles brief §8 the process that writes and pages through these two tables is Operations
 * (`services/ops/src/repositories/ReviewRepo.js`), and a second uncalled writer here is how two consoles would come
 * to disagree about the shape of a row. The tables stay in `acco_staff` because this is still the service that owns
 * the schema — and `/api/events` is still the outbox's only door.
 *
 * The listing side (status + listings.status_history) is not touched any more: it belongs to portal (§8.3).
 * Reviewer and landlord names are resolved over HTTP by the service layer, so no query here joins another
 * domain's table.
 */
class ReviewRepo {
  constructor({ db }) {
    this.db = db;
  }

  /** Decisions since local midnight — the dashboard's "staff activity today" card. */
  async todaySplit() {
    const row = await this.db.one(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE decision = 'approve')::int AS approved,
              count(*) FILTER (WHERE decision = 'reject')::int AS rejected
         FROM staff.review_log
        WHERE at >= date_trunc('day', now())`
    );
    return row || { total: 0, approved: 0, rejected: 0 };
  }

  async totalDecisions() {
    return Number(await this.db.value('SELECT count(*)::int FROM staff.review_log')) || 0;
  }

  /** §3.4 outbox pull (served by GET /api/events behind X-Internal-Token). */
  async eventFeed({ afterId = 0, type = null, limit = 100 } = {}) {
    const where = ['id > $1'];
    const params = [afterId];
    if (type) {
      params.push(type);
      where.push(`type = $${params.length}`);
    }
    params.push(limit);
    const rows = await this.db.all(
      `SELECT id, type, actor, payload, at
         FROM staff.events
        WHERE ${where.join(' AND ')}
        ORDER BY id ASC
        LIMIT $${params.length}`,
      params
    );
    return rows.map((row) => ({ ...row, payload: row.payload || {} }));
  }

  async lastEventId() {
    return Number(await this.db.value('SELECT coalesce(max(id),0) FROM staff.events')) || 0;
  }
}

module.exports = { ReviewRepo };
