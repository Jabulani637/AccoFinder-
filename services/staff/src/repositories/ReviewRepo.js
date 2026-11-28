'use strict';

/**
 * ReviewRepo — SQL against the ONE database this service owns: `acco_staff`,
 * schema `staff` (docs/ARCHITECTURE §3, CONTRACTS §8.3 "writes only acco_staff").
 *
 *   staff.review_log  one row per decision, with the pre-change listing snapshot
 *   staff.events      this service's outbox (§3.4) — consumers pull GET /api/events
 *
 * The listing side (status + listings.status_history) is not touched any more: it
 * belongs to portal (§8.3). Reviewer and landlord names are resolved over HTTP by
 * the service layer, so no query here joins another domain's table.
 */
class ReviewRepo {
  constructor({ db }) {
    this.db = db;
  }

  /**
   * One staff transaction: the audit row and the outbox event commit together.
   *
   * `at` comes from the decision, not from `now()`: a retried write after a lost reply carries
   * the same timestamp, `review_log_once_idx` refuses the second row, and the caller gets the
   * original back with `replay: true` — one verdict, one audit row, one event.
   * @returns {Promise<{log:object,event:object|null,replay:boolean}>}
   */
  async recordDecision({ listingId, reviewerId, decision, reason, snapshot, event, at }) {
    return this.db.withTransaction(async (tx) => {
      const params = [listingId, reviewerId, decision, reason, JSON.stringify(snapshot || {}), at];
      const log = await tx.one(
        `INSERT INTO staff.review_log (listing_id, reviewer_id, decision, reason, snapshot, at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::timestamptz)
         ON CONFLICT (listing_id, reviewer_id, decision, at) DO NOTHING
         RETURNING id, at`,
        params
      );
      if (!log) {
        const existing = await tx.one(
          `SELECT id, at FROM staff.review_log
            WHERE listing_id = $1 AND reviewer_id = $2 AND decision = $3 AND at = $4::timestamptz`,
          [listingId, reviewerId, decision, at]
        );
        return { log: existing, event: null, replay: true };
      }
      const row = await tx.one(
        `INSERT INTO staff.events (type, actor, payload, at)
         VALUES ($1, $2, $3::jsonb, now())
         RETURNING id, at`,
        [event.type, String(event.actor || ''), JSON.stringify(event.payload || {})]
      );
      return { log, event: row, replay: false };
    });
  }

  /** Pagination-friendly feed; names come from the identity client, not a join. */
  async feed({ limit = 50, offset = 0, reviewerId = null, decision = null } = {}) {
    const where = [];
    const params = [];
    if (reviewerId) {
      params.push(reviewerId);
      where.push(`reviewer_id = $${params.length}`);
    }
    if (decision) {
      params.push(decision);
      where.push(`decision = $${params.length}`);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    params.push(limit, offset);
    return this.db.all(
      `SELECT id, listing_id, reviewer_id, decision, reason, at,
              snapshot ->> 'title' AS snapshot_title,
              snapshot ->> 'status' AS snapshot_status,
              snapshot ->> 'city' AS snapshot_city,
              snapshot ->> 'rent_zar' AS snapshot_rent,
              snapshot ->> 'landlord_id' AS snapshot_landlord_id
         FROM staff.review_log
         ${clause}
        ORDER BY at DESC, id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
  }

  async feedCount({ reviewerId = null, decision = null } = {}) {
    const where = [];
    const params = [];
    if (reviewerId) { params.push(reviewerId); where.push(`reviewer_id = $${params.length}`); }
    if (decision) { params.push(decision); where.push(`decision = $${params.length}`); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const row = await this.db.one(`SELECT count(*)::int AS total FROM staff.review_log ${clause}`, params);
    return row ? Number(row.total) : 0;
  }

  /** This listing's own past decisions (the reject reasons shown on the review page). */
  async pastDecisions(listingId) {
    return this.db.all(
      `SELECT id, decision, reason, at, reviewer_id
         FROM staff.review_log
        WHERE listing_id = $1
        ORDER BY at DESC, id DESC`,
      [listingId]
    );
  }

  async lastDecisionFor(listingId) {
    return this.db.one(
      `SELECT id, decision, reason, at, reviewer_id
         FROM staff.review_log
        WHERE listing_id = $1
        ORDER BY at DESC, id DESC
        LIMIT 1`,
      [listingId]
    );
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
