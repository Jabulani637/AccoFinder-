'use strict';

/**
 * NotificationRepo — SQL over `notify.notification` + `notify.delivery`: one row per
 * notification, one row per channel attempt (docs/CONTRACTS.md §8.5), which is
 * exactly the shape the Phase 5 brief §5 asks for (per-channel status, read state on
 * in-app only).
 *
 * Delivery semantics encoded here:
 *   inapp  stored → 'delivered' (available as soon as it is in the table), 'read' after the user marks it
 *   email  'queued' → 'sent' once the transport accepted it → 'delivered' if the provider reports it
 *   sms    'queued' → 'sent' → 'delivered' on the gateway receipt; NO read state exists (§5)
 *   anything the entitlement refused → 'skipped' + skip_reason
 *
 * Everything is recipient-scoped in the WHERE clause, so one user can never read or
 * mark another user's bell.
 */
const INBOX_COLUMNS = `
  n.id, n.recipient_id, n.kind, n.title, n.body, n.link, n.owner_user_id AS owner_id, n.created_at,
  d.status AS inapp_status, (d.status <> 'read') AS unread,
  (SELECT jsonb_agg(jsonb_build_object('channel', dd.channel, 'status', dd.status, 'skip_reason', dd.skip_reason)
                    ORDER BY dd.channel)
     FROM notify.delivery dd WHERE dd.notification_id = n.id) AS deliveries`;

// An in-app delivery row is what puts a notification in the bell: a caller that asked
// for channels:["email"] only is billed and sent, but never listed here.
const INBOX_FROM = `
  FROM notify.notification n
  JOIN notify.delivery d ON d.notification_id = n.id AND d.channel = 'inapp'`;

class NotificationRepo {
  constructor(db) {
    this.db = db;
  }

  // ----------------------------------------------------------------- writes

  /** INSERT … RETURNING the notification row (§8.5 "one row per notification"). */
  async insert({ recipientUserId, kind, title, body, link, ownerUserId }, { target = this.db } = {}) {
    return target.one(
      `INSERT INTO notify.notification (recipient_id, kind, title, body, link, owner_user_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, recipient_id, kind, title, body, link, created_at`,
      [recipientUserId, kind, title, body || '', link || '', ownerUserId || null]
    );
  }

  /** One row per attempted channel; UNIQUE(notification_id, channel) keeps it honest. */
  async insertDelivery({ notificationId, channel, status, skipReason = null, providerRef = null }, { target = this.db } = {}) {
    return target.one(
      `INSERT INTO notify.delivery (notification_id, channel, status, skip_reason, provider_ref, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (notification_id, channel) DO UPDATE SET
         status       = EXCLUDED.status,
         skip_reason  = COALESCE(EXCLUDED.skip_reason, notify.delivery.skip_reason),
         provider_ref = COALESCE(EXCLUDED.provider_ref, notify.delivery.provider_ref),
         updated_at   = now()
       RETURNING id, notification_id, channel, status, skip_reason, provider_ref, updated_at`,
      [notificationId, channel, status, skipReason, providerRef]
    );
  }

  /** Post-dispatch status flip for one channel (sent / delivered / failed). */
  async markDelivery({ notificationId, channel, status, providerRef = null, skipReason = null }, { target = this.db } = {}) {
    return target.one(
      `UPDATE notify.delivery
          SET status = $3,
              provider_ref = COALESCE($4, provider_ref),
              skip_reason  = COALESCE($5, skip_reason),
              updated_at = now()
        WHERE notification_id = $1 AND channel = $2
        RETURNING id, notification_id, channel, status, skip_reason, provider_ref, updated_at`,
      [notificationId, channel, status, providerRef, skipReason]
    );
  }

  // ------------------------------------------------------------------ reads

  /**
   * The bell feed: newest first, optionally tailing with `after_id`
   * (CONTRACTS §4 `GET /api/mine/inbox?after_id=`).
   */
  async inbox({ recipientUserId, afterId = 0, limit = 25, unreadOnly = false }, { target = this.db } = {}) {
    const size = Math.min(Math.max(Number(limit) || 25, 1), 100);
    return target.all(
      `SELECT ${INBOX_COLUMNS}
       ${INBOX_FROM}
        WHERE n.recipient_id = $1
          AND ($2::bigint = 0 OR n.id > $2::bigint)
          AND (NOT $3::boolean OR d.status <> 'read')
        ORDER BY n.id DESC
        LIMIT $4`,
      [recipientUserId, afterId || 0, unreadOnly, size]
    );
  }

  async findOwned({ recipientUserId, notificationId }, { target = this.db } = {}) {
    return target.one(
      `SELECT ${INBOX_COLUMNS}
       ${INBOX_FROM}
        WHERE n.recipient_id = $1 AND n.id = $2`,
      [recipientUserId, notificationId]
    );
  }

  async unreadCount(recipientUserId, { target = this.db } = {}) {
    return target.value(
      `SELECT COUNT(*)::int
         FROM notify.notification n
         JOIN notify.delivery d ON d.notification_id = n.id AND d.channel = 'inapp'
        WHERE n.recipient_id = $1 AND d.status <> 'read'`,
      [recipientUserId]
    );
  }

  /**
   * Mark in-app rows read — the ONLY channel with a read state (Phase 5 §5).
   * The recipient check is inside the UPDATE, so a foreign id simply changes 0 rows.
   */
  async markRead({ recipientUserId, ids }, { target = this.db } = {}) {
    const list = (Array.isArray(ids) ? ids : [ids])
      .map((v) => Number.parseInt(String(v), 10))
      .filter((n) => Number.isFinite(n) && n > 0);
    if (!list.length) return { updated: 0, ids: [] };
    const updated = await target.exec(
      `UPDATE notify.delivery d
          SET status = 'read', updated_at = now()
         FROM notify.notification n
        WHERE d.notification_id = n.id
          AND d.channel = 'inapp'
          AND n.recipient_id = $1
          AND d.notification_id = ANY($2::bigint[])
          AND d.status <> 'read'`,
      [recipientUserId, list]
    );
    return { updated, ids: list };
  }

  /** Newest id for the "no rows yet / cursor" answer the bell needs. */
  async latestId(recipientUserId, { target = this.db } = {}) {
    return target.value(
      `SELECT COALESCE(MAX(id), 0)::bigint FROM notify.notification WHERE recipient_id = $1`,
      [recipientUserId]
    );
  }

  /** Per-kind counts — the inbox page's "what is this" chips and the README stats. */
  async totals(recipientUserId, { target = this.db } = {}) {
    return target.one(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE d.status <> 'read')::int AS unread
         FROM notify.notification n
         JOIN notify.delivery d ON d.notification_id = n.id AND d.channel = 'inapp'
        WHERE n.recipient_id = $1`,
      [recipientUserId]
    );
  }
}

module.exports = { NotificationRepo };
