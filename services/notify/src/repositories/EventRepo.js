'use strict';

/**
 * EventRepo — the `notify.events` outbox (docs/CONTRACTS.md §3.4): this service
 * announces what it did, consumers PULL it over HTTP at their own pace, and a
 * consumer being down for hours costs nothing (ARCHITECTURE §9.1.4).
 *
 * Event types emitted here:
 *   notification.raised     a notification + its per-channel decisions exist
 *   notification.delivered  one premium channel finished attempting (sent|delivered|failed)
 *   notification.read       the recipient marked in-app notifications read
 *   entitlement.updated     a landlord switched their email/SMS channels on or off
 *   billing.marked_billed   services/payments confirmed usage rows went on an invoice
 */
class EventRepo {
  constructor(db) {
    this.db = db;
  }

  /** INSERT INTO events (type, actor, payload) — inside the caller's transaction. */
  async insert(type, { actor = '', payload = {} }, { target = this.db } = {}) {
    return target.one(
      `INSERT INTO notify.events (type, actor, payload)
       VALUES ($1, $2, $3::jsonb)
       RETURNING id, type, actor, payload, at`,
      [String(type), String(actor || ''), JSON.stringify(payload || {})]
    );
  }

  /** The pull feed behind GET /api/events?after_id=&type= (§3.4). */
  async after({ afterId = 0, type = null, limit = 50 } = {}, { target = this.db } = {}) {
    const size = Math.min(Math.max(Number(limit) || 50, 1), 200);
    return target.all(
      `SELECT id, type, actor, payload, at
         FROM notify.events
        WHERE id > $1::bigint
          AND ($2::text IS NULL OR type = $2::text)
        ORDER BY id ASC
        LIMIT $3`,
      [Number(afterId) || 0, type, size]
    );
  }

  async head({ target = this.db } = {}) {
    return target.one('SELECT COALESCE(MAX(id), 0)::bigint AS latest, COUNT(*)::int AS total FROM notify.events');
  }
}

module.exports = { EventRepo };
