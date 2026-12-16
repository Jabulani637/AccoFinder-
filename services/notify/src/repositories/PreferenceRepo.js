'use strict';
const { Preferences } = require('../models/Preferences');

/**
 * PreferenceRepo — SQL over `notify.recipient_preference`: the recipient's own
 * channel opt-out (Phase 5 brief §5). Created by
 * db/migrations/2026-12-05-notify-recipient-preference.sql and mirrored in
 * db/schema.sql; the original schema predated the recipient side.
 *
 * Reads never create rows — "no row" means "not asked yet", which resolves to
 * `Preferences.defaults()` (consented). Only the recipient's own authenticated
 * write (`PUT /api/mine/preferences`) can mute a channel for themselves, so no
 * other service can silence someone else's notifications.
 */
class PreferenceRepo {
  constructor(db) {
    this.db = db;
  }

  async find(recipientUserId, { target = this.db } = {}) {
    return target.one(
      `SELECT recipient_user_id, email_enabled, sms_enabled, muted_kinds, updated_at
         FROM notify.recipient_preference
        WHERE recipient_user_id = $1`,
      [recipientUserId]
    );
  }

  /** Same convenience the engine has for contacts: an absent row is a default. */
  async forRecipient(recipientUserId, { target = this.db } = {}) {
    return Preferences.fromRow(await this.find(recipientUserId, { target }));
  }

  async set({ recipientUserId, emailEnabled, smsEnabled, mutedKinds = [] }, { target = this.db } = {}) {
    return target.one(
      `INSERT INTO notify.recipient_preference
              (recipient_user_id, email_enabled, sms_enabled, muted_kinds, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (recipient_user_id) DO UPDATE SET
         email_enabled = EXCLUDED.email_enabled,
         sms_enabled   = EXCLUDED.sms_enabled,
         muted_kinds   = EXCLUDED.muted_kinds,
         updated_at    = now()
       RETURNING recipient_user_id, email_enabled, sms_enabled, muted_kinds, updated_at`,
      [recipientUserId, emailEnabled !== false, smsEnabled !== false, mutedKinds]
    );
  }

  async countAll({ target = this.db } = {}) {
    return target.one(
      `SELECT COUNT(*)::int AS recipients,
              COUNT(*) FILTER (WHERE NOT email_enabled)::int AS email_muted,
              COUNT(*) FILTER (WHERE NOT sms_enabled)::int AS sms_muted,
              COUNT(*) FILTER (WHERE cardinality(muted_kinds) > 0)::int AS kind_muted
         FROM notify.recipient_preference`
    );
  }
}

module.exports = { PreferenceRepo };
