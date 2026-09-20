'use strict';

/**
 * UsageRepo — SQL over `notify.usage_log`: the billable trail Phase 5 §5 exists to
 * produce. One row per premium send, `billed = false`, priced with the transport's
 * cost snapshot at send time (CF_EMAIL_COST_MINOR / CF_SMS_COST_MINOR), attributed to
 * the OWNER (the landlord who enabled the channel), which is often not the recipient.
 *
 * services/payments pulls the unbilled rows over `GET /internal/usage` and pushes the
 * invoice result back through `POST /internal/billing/mark-billed` — the two
 * money-adjacent services never share tables (docs/CONTRACTS.md §8.5).
 */
class UsageRepo {
  constructor(db) {
    this.db = db;
  }

  async insert({ ownerUserId, channel, notificationId, costMinor }, { target = this.db } = {}) {
    return target.one(
      `INSERT INTO notify.usage_log (owner_user_id, channel, notification_id, cost_minor, billed)
       VALUES ($1, $2, $3, $4, false)
       RETURNING id, owner_user_id, channel, notification_id, cost_minor, billed, created_at`,
      [ownerUserId, channel, notificationId, Math.max(0, Number(costMinor) || 0)]
    );
  }

  /** Unbilled (default) rows for one owner inside a period — the payments pull. */
  async list({ ownerUserId = null, from = null, to = null, billed = 'unbilled', limit = 500 } = {}, { target = this.db } = {}) {
    const size = Math.min(Math.max(Number(limit) || 500, 1), 2000);
    return target.all(
      `SELECT id, owner_user_id, channel, notification_id, cost_minor, billed, created_at
         FROM notify.usage_log
        WHERE ($1::bigint IS NULL OR owner_user_id = $1::bigint)
          AND ($2::timestamptz IS NULL OR created_at >= $2::timestamptz)
          AND ($3::timestamptz IS NULL OR created_at <  $4::timestamptz)
          AND ($5::text = 'all'
               OR ($5::text = 'unbilled' AND NOT billed)
               OR ($5::text = 'billed' AND billed))
        ORDER BY id ASC
        LIMIT $6`,
      [ownerUserId, from, from, to, billed, size]
    );
  }

  /**
   * Per-channel sends this owner has already been metered for inside a window — the
   * number the quota gate compares against the plan allowance (Phase 5 §5: the engine
   * meters, so the meter is also the only honest source for "have we hit the cap").
   * @returns {Promise<{email:number, sms:number}>}
   */
  async monthTotals({ ownerUserId, from, to = null, channel = null }, { target = this.db } = {}) {
    const rows = await target.all(
      `SELECT channel, COUNT(*)::int AS sends
         FROM notify.usage_log
        WHERE owner_user_id = $1::bigint
          AND created_at >= $2::timestamptz
          AND ($3::timestamptz IS NULL OR created_at < $3::timestamptz)
          AND ($4::text IS NULL OR channel = $4::text)
        GROUP BY channel`,
      [ownerUserId, from, to, channel]
    );
    const out = { email: 0, sms: 0 };
    for (const row of rows) out[row.channel] = Number(row.sends || 0);
    return out;
  }

  /** Totals the notify panel + payments invoice header show. */
  async summary({ ownerUserId = null, billed = 'all' } = {}, { target = this.db } = {}) {
    return target.one(
      `SELECT COUNT(*)::int AS sends,
              COALESCE(SUM(cost_minor), 0)::int AS cost_minor,
              COUNT(*) FILTER (WHERE channel = 'email')::int AS emails,
              COUNT(*) FILTER (WHERE channel = 'sms')::int AS sms,
              COUNT(*) FILTER (WHERE NOT billed)::int AS unbilled_sends,
              COALESCE(SUM(cost_minor) FILTER (WHERE NOT billed), 0)::int AS unbilled_cost_minor
         FROM notify.usage_log
        WHERE ($1::bigint IS NULL OR owner_user_id = $1::bigint)
          AND ($2::text = 'all'
               OR ($2::text = 'unbilled' AND NOT billed)
               OR ($2::text = 'billed' AND billed))`,
      [ownerUserId, billed]
    );
  }

  /**
   * Mark rows billed after payments adds them to an invoice. Idempotent (rows already
   * billed are simply not matched), and owner-scoped when the caller gives one so a
   * bad id list can never bill someone else's usage.
   */
  async markBilled(ids, { ownerUserId = null, target = this.db } = {}) {
    const list = (Array.isArray(ids) ? ids : [ids])
      .map((v) => Number.parseInt(String(v), 10))
      .filter((n) => Number.isFinite(n) && n > 0)
      .slice(0, 2000);
    if (!list.length) return { updated: 0, ids: [] };
    const updated = await target.exec(
      `UPDATE notify.usage_log SET billed = true WHERE id = ANY($1::bigint[]) AND ($2::bigint IS NULL OR owner_user_id = $2::bigint)`,
      [list, ownerUserId]
    );
    return { updated, ids: list };
  }
}

module.exports = { UsageRepo };
