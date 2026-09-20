'use strict';

/**
 * EntitlementRepo — SQL over `notify.entitlement`, the per-owner premium-channel
 * flags (Phase 5 brief §4). One row per owner; reads never create rows (a missing
 * row means "both channels off", which is the safe default for a paid feature).
 */
class EntitlementRepo {
  constructor(db) {
    this.db = db;
  }

  async find(ownerUserId, { target = this.db } = {}) {
    return target.one(
      `SELECT owner_user_id, email_enabled, sms_enabled, plan_code, updated_at
         FROM notify.entitlement
        WHERE owner_user_id = $1`,
      [ownerUserId]
    );
  }

  /**
   * The owner-facing toggle write (PUT /api/mine/entitlements). `planCode` records
   * which paid tier justified the switch when services/payments confirmed it, so the
   * panel can tell the landlord what they are paying for.
   */
  async set({ ownerUserId, emailEnabled, smsEnabled, planCode = '' }, { target = this.db } = {}) {
    return target.one(
      `INSERT INTO notify.entitlement (owner_user_id, email_enabled, sms_enabled, plan_code, updated_at)
       VALUES ($1, $2, $3, NULLIF($4, ''), now())
       ON CONFLICT (owner_user_id) DO UPDATE SET
         email_enabled = EXCLUDED.email_enabled,
         sms_enabled   = EXCLUDED.sms_enabled,
         plan_code     = COALESCE(EXCLUDED.plan_code, notify.entitlement.plan_code),
         updated_at    = now()
       RETURNING owner_user_id, email_enabled, sms_enabled, plan_code, updated_at`,
      [ownerUserId, emailEnabled === true, smsEnabled === true, planCode]
    );
  }

  /** Turn everything off for one owner — used when a subscription lapses (payments webhook). */
  async disableAll(ownerUserId, { target = this.db } = {}) {
    return target.exec(
      `UPDATE notify.entitlement SET email_enabled = false, sms_enabled = false, updated_at = now()
        WHERE owner_user_id = $1`,
      [ownerUserId]
    );
  }

  async countAll({ target = this.db } = {}) {
    return target.one(
      `SELECT COUNT(*)::int AS owners,
              COUNT(*) FILTER (WHERE email_enabled)::int AS with_email,
              COUNT(*) FILTER (WHERE sms_enabled)::int AS with_sms
         FROM notify.entitlement`
    );
  }
}

module.exports = { EntitlementRepo };
