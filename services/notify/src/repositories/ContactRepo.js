'use strict';

/**
 * ContactRepo — SQL over the one table db/schema.sql forgot, `notify.recipient_contact`.
 *
 * Why it exists: the contract tells the engine to deliver email/SMS by
 * `recipient_user_id`, but the account service's `GET /api/users/:id` card carries no
 * PII (services/account Models/User::toPublicCard) and no other service may read
 * `account.*` (CONTRACTS §1, ARCHITECTURE §9.1). So the engine keeps the address it
 * was legitimately handed — either by the recipient's own cookie-authenticated visit
 * (`/api/session/validate` returns their email) or by a caller that passes `to.email`
 * / `to.phone` — and nothing else.
 *
 * `source` records which of those two paths filled the row, for audit.
 */
class ContactRepo {
  constructor(db) {
    this.db = db;
  }

  async find(recipientUserId, { target = this.db } = {}) {
    return target.one(
      `SELECT recipient_user_id, email, phone, full_name, source, updated_at
         FROM notify.recipient_contact
        WHERE recipient_user_id = $1`,
      [recipientUserId]
    );
  }

  /**
   * Insert-or-refresh an address. Never blanks a known value with an empty one, and
   * never downgrades a `session` row to `trigger` for the same field.
   */
  async remember(recipientUserId, { email = '', phone = '', name = '', source = 'session' } = {}, { target = this.db } = {}) {
    const id = Number(recipientUserId);
    if (!Number.isFinite(id) || id <= 0) return null;
    if (!email && !phone && !name) return null;
    return target.one(
      `INSERT INTO notify.recipient_contact (recipient_user_id, email, phone, full_name, source)
       VALUES ($1, NULLIF($2, ''), NULLIF($3, ''), NULLIF($4, ''), $5)
       ON CONFLICT (recipient_user_id) DO UPDATE SET
         email     = COALESCE(NULLIF(EXCLUDED.email, ''), notify.recipient_contact.email),
         phone     = COALESCE(NULLIF(EXCLUDED.phone, ''), notify.recipient_contact.phone),
         full_name = COALESCE(NULLIF(EXCLUDED.full_name, ''), notify.recipient_contact.full_name),
         source    = CASE WHEN EXCLUDED.source = 'session' THEN 'session' ELSE notify.recipient_contact.source END,
         updated_at = now()
       RETURNING recipient_user_id, email, phone, full_name, source, updated_at`,
      [id, email || '', phone || '', name || '', source]
    );
  }

  /** Cheap existence check used by the per-process "already snapshotted" cache. */
  async exists(recipientUserId, { target = this.db } = {}) {
    const row = await target.one('SELECT 1 AS ok FROM notify.recipient_contact WHERE recipient_user_id = $1', [recipientUserId]);
    return !!row;
  }
}

module.exports = { ContactRepo };
