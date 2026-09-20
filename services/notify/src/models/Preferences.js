'use strict';

/**
 * Preferences — the RECIPIENT's own consent (Phase 5 brief §5: the engine
 * "resolves the recipient's preferences and the sender's entitlements").
 *
 * The two gates are deliberately different things and live in different tables:
 *
 *   notify.entitlement          owner/sender side — may this landlord spend money?
 *   notify.recipient_preference recipient side   — does this human want the noise?
 *
 * A premium channel is used only when BOTH say yes, and which one refused is
 * reported honestly in `delivery[].skipped` (`no_entitlement` vs
 * `recipient_optout` vs `kind_muted`).
 *
 * Defaults matter for contract stability: with NO row at all the recipient is
 * considered consented (`email_enabled`/`sms_enabled` true, nothing muted), so a
 * trigger that omits `channels` behaves exactly as it did before this class
 * existed. Opt-out is always an explicit write by that user, never an inference.
 *
 * In-app is NOT gated here: Phase 5 §4 says in-app is always delivered and free —
 * muting it would mean a user silently losing the record of their own application
 * decisions. `muted_kinds` therefore only silences premium channels; the bell keeps
 * every row. (Documented in README.md "Channel + entitlement rules".)
 */
class Preferences {
  static CHANNELS = ['email', 'sms'];

  constructor({
    recipientUserId = null,
    emailEnabled = true,
    smsEnabled = true,
    mutedKinds = [],
    updatedAt = null,
  } = {}) {
    this.recipientUserId = recipientUserId;
    this.emailEnabled = emailEnabled !== false;
    this.smsEnabled = smsEnabled !== false;
    this.mutedKinds = Array.isArray(mutedKinds)
      ? mutedKinds.map((k) => String(k).trim().toLowerCase()).filter(Boolean).slice(0, 40)
      : [];
    this.updatedAt = updatedAt;
    this.explicit = false; // true once a row exists (i.e. the user actually chose)
  }

  /** A missing row is consent, not suppression. */
  static defaults(recipientUserId) {
    return new Preferences({ recipientUserId, emailEnabled: true, smsEnabled: true });
  }

  static fromRow(row) {
    if (!row) return Preferences.defaults(null);
    const p = new Preferences({
      recipientUserId: Number(row.recipient_user_id),
      emailEnabled: row.email_enabled,
      smsEnabled: row.sms_enabled,
      mutedKinds: row.muted_kinds || [],
      updatedAt: row.updated_at,
    });
    p.explicit = true;
    return p;
  }

  get emailMuted() { return this.emailEnabled === false; }

  get smsMuted() { return this.smsEnabled === false; }

  /** '*' in the list means "every kind", and must be honoured by allows() too. */
  get mutesAll() { return this.mutedKinds.includes('*'); }

  mutes(kind) {
    if (this.mutesAll) return true;
    return this.mutedKinds.includes(String(kind || '').toLowerCase());
  }

  /**
   * @param {string} channel 'email' | 'sms' ('inapp' always true)
   * @param {string} kind the notification kind, for the per-kind mute
   * @returns {boolean}
   */
  allows(channel, kind) {
    if (channel === 'inapp') return true;
    if (channel === 'email' && this.emailMuted) return false;
    if (channel === 'sms' && this.smsMuted) return false;
    if (this.mutes(kind)) return false;
    return true;
  }

  /** Which refusal to report: channel mute outranks a kind mute. */
  skipReason(channel, kind) {
    if (this.allows(channel, kind)) return null;
    const channelMuted = (channel === 'email' && this.emailMuted) || (channel === 'sms' && this.smsMuted);
    return channelMuted ? 'recipient_optout' : 'kind_muted';
  }

  toJSON() {
    return {
      recipient_user_id: this.recipientUserId,
      email_enabled: this.emailEnabled,
      sms_enabled: this.smsEnabled,
      muted_kinds: this.mutedKinds,
      /** Premium channels that will actually be used for THIS recipient, owner willing. */
      effective: {
        email: this.emailEnabled && !this.mutesAll,
        sms: this.smsEnabled && !this.mutesAll,
        inapp: true,
      },
      explicit: this.explicit,
      updated_at: this.updatedAt,
    };
  }
}

module.exports = { Preferences };
