'use strict';

/**
 * Entitlement — the per-owner premium-channel state (Phase 5 brief §4):
 * `notify.entitlement` rows are the on/off flags, and this class adds the two
 * things the engine actually decides with: whether a channel is *effective*
 * (flag AND premium available) and *why not*.
 *
 * `premium_reason` is one of:
 *   table        — the entitlement row itself says yes (landlord flipped the toggle)
 *   subscription — services/payments confirmed an active landlord_pro/agency plan
 *   auto_grant   — CF_AUTO_GRANT_PREMIUM=1 (dev only; the flag exists so the loop
 *                  stays testable before payments is built)
 *   none         — no premium: email/SMS are skipped with `no_entitlement`
 */
class Entitlement {
  constructor({
    ownerUserId = null,
    emailEnabled = false,
    smsEnabled = false,
    updatedAt = null,
    premiumAvailable = false,
    premiumReason = 'none',
    planCode = '',
    autoGranted = false,
    subscriptionChecked = false,
  } = {}) {
    this.ownerUserId = ownerUserId;
    this.emailEnabled = emailEnabled === true;
    this.smsEnabled = smsEnabled === true;
    this.updatedAt = updatedAt;
    this.premiumAvailable = premiumAvailable === true;
    this.premiumReason = premiumReason;
    this.planCode = planCode;
    this.autoGranted = autoGranted === true;
    this.subscriptionChecked = subscriptionChecked === true;
  }

  static fromRow(row, config) {
    return new Entitlement({
      ownerUserId: row ? Number(row.owner_user_id) : null,
      emailEnabled: row ? row.email_enabled === true : false,
      smsEnabled: row ? row.sms_enabled === true : false,
      updatedAt: row ? row.updated_at : null,
      premiumAvailable: config.autoGrantPremium || (row ? row.email_enabled === true || row.sms_enabled === true : false),
      premiumReason: config.autoGrantPremium ? 'auto_grant' : (row && (row.email_enabled || row.sms_enabled) ? 'table' : 'none'),
      autoGranted: config.autoGrantPremium,
    });
  }

  /** Effective gate for one premium channel (Phase 5 §4 "checked before dispatch"). */
  allows(channel) {
    if (channel === 'inapp') return true; // in-app is always on and free
    if (!this.premiumAvailable) return false;
    return channel === 'email' ? this.emailEnabled : this.smsEnabled;
  }

  skipReason(channel) {
    if (this.allows(channel)) return null;
    return this.premiumAvailable ? 'channel_disabled' : 'no_entitlement';
  }

  toJSON() {
    return {
      owner_user_id: this.ownerUserId,
      email_enabled: this.emailEnabled,
      sms_enabled: this.smsEnabled,
      premium_available: this.premiumAvailable,
      premium_reason: this.premiumReason,
      plan_code: this.planCode || null,
      auto_granted: this.autoGranted,
      subscription_checked: this.subscriptionChecked,
      updated_at: this.updatedAt,
    };
  }
}

module.exports = { Entitlement };
