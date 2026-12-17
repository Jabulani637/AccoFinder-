'use strict';

/**
 * ReviewRepo — the audit side of listing moderation, ported from
 * `services/staff/src/repositories/ReviewRepo.js` onto ops' own pool.
 *
 * The tables are still staff's, and that is not an oversight to fix here:
 *
 *   staff.review_log  one row per decision, with the pre-change listing snapshot
 *   staff.events      the moderation outbox (§3.4) — consumers already tail it from staff's desk
 *
 * ops connects as the same `acco_service` role (`core/Config.js` db block, `CF_DB_USER` default
 * `acco_service`) that `services/staff/scripts/db-init.mjs:101-104` granted
 * SELECT/INSERT/UPDATE/DELETE on every table in schema `staff`, so these writes are inside the role's
 * existing privileges. `core/Db.js`'s third constructor argument is a log label only — it sets no
 * search_path and constrains no schema — which is why every statement below is schema-qualified: this pool
 * also serves the `ops` schema, and an unqualified name would resolve against whoever's migration last
 * touched `search_path`.
 *
 * The listing side (listings.listing.status + listings.status_history + the market outbox) is not touched
 * here at all: portal owns it (docs/CONTRACTS.md §8.3) and this console reaches it over HTTP through
 * core/PortalClient.js. Reviewer and landlord names are resolved by the identity client, so no query here
 * joins another domain's table.
 */
class ReviewRepo {
  constructor({ db }) {
    this.db = db;
  }

  /**
   * One transaction: the audit row and the outbox event commit together.
   *
   * `at` comes from the decision, not from `now()`: a retried write after a lost reply carries the same
   * timestamp, `review_log_once_idx` (db/schema.sql:1603) refuses the second row, and the caller gets the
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

  /** This listing's own past decisions — the reasons a reviewer is shown before they decide again. */
  async pastDecisions(listingId) {
    return this.db.all(
      `SELECT id, decision, reason, at, reviewer_id
         FROM staff.review_log
        WHERE listing_id = $1
        ORDER BY at DESC, id DESC`,
      [listingId]
    );
  }

  /** The newest row for one listing: what a queue line means when it says "decided 4 min ago". */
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
}

module.exports = { ReviewRepo };
