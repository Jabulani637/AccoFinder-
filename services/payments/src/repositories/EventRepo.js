'use strict';

/**
 * EventRepo — the platform outbox (docs/CONTRACTS.md §3.4) read side for this database:
 * `payments.events`, written by LedgerRepo inside the same transaction as the money
 * change that caused it.
 *
 * Consumers (portal, provider, web, staff) pull it over HTTP:
 *   GET /api/events?after_id=N&type=charge.paid   (X-Internal-Token, §8)
 * Each keeps its own `after_id` checkpoint, so a consumer that is down for hours loses
 * nothing and a producer never blocks on one (ARCHITECTURE §9.4).
 */
const EVENT_COLUMNS = 'id, type, actor, payload, at';

/** Event types this service publishes — the feed's `?type=` filter whitelist (§5). */
const PUBLISHED_TYPES = [
  'charge.created', 'charge.authorized', 'charge.paid', 'charge.failed', 'charge.refunded',
  'charge.refund_requested',
  'payout.created', 'payout.initiated', 'payout.completed', 'payout.reversed',
  'subscription.created', 'subscription.renewed', 'subscription.past_due', 'subscription.canceled',
];

class EventRepo {
  constructor(db) {
    this.db = db;
  }

  static get TYPES() { return PUBLISHED_TYPES; }

  /**
   * Tail the feed ascending from the consumer's checkpoint.
   * @param {number} afterId exclusive lower bound
   * @param {string[]} types optional filter (repeatable `?type=a&type=b`)
   */
  async tail({ afterId = 0, types = [], limit = 50 }) {
    const params = [afterId];
    let sql = `SELECT ${EVENT_COLUMNS} FROM payments.events WHERE id > $1`;
    if (types.length) {
      params.push(types);
      sql += ` AND type = ANY($${params.length}::text[])`;
    }
    params.push(Math.min(Number(limit) || 50, 200));
    sql += ` ORDER BY id ASC LIMIT $${params.length}`;
    return this.db.all(sql, params);
  }

  /** Newest id — lets a consumer start "from the end" instead of replaying history. */
  async latestId() {
    const row = await this.db.one('SELECT COALESCE(MAX(id), 0)::bigint AS id FROM payments.events');
    return row ? String(row.id) : '0';
  }

  async count() {
    const row = await this.db.one(
      `SELECT COUNT(*)::bigint AS total,
              COALESCE(MAX(id), 0)::bigint AS latest,
              COUNT(*) FILTER (WHERE at > now() - interval '24 hours')::bigint AS last_day
         FROM payments.events`
    );
    return {
      total: Number(row && row.total) || 0,
      latest: row ? String(row.latest) : '0',
      last_day: Number(row && row.last_day) || 0,
    };
  }
}

module.exports = { EventRepo };
