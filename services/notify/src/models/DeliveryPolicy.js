'use strict';
const { Templates } = require('./Templates');

/**
 * DeliveryPolicy — the ONE place that answers "may this channel be used for this
 * notification, and if not why?". NotifyService asks it per channel inside
 * transaction 1, so the answer is written into `notify.delivery.skip_reason` before
 * anything touches the network (docs/CONTRACTS.md §4: "otherwise
 * `{skipped:"no_entitlement"}`").
 *
 * The chain, in the order the Phase 5 brief states it:
 *
 *   1. kind policy      Templates' per-kind premium set — "sms where the kind allows"
 *   2. owner entitlement  notify.entitlement / payments subscription  → no_entitlement | channel_disabled
 *   3. recipient consent  notify.recipient_preference                 → recipient_optout | kind_muted
 *   4. monthly quota    notify.usage_log count for the period         → quota_exceeded
 *   5. a resolvable address for that channel                          → no_channel_target
 *
 * Order is a product decision, not an accident: the cheapest and most
 * explanatory refusal wins, so a landlord whose plan has run out sees
 * `quota_exceeded` rather than a generic "not allowed", and an unentitled owner
 * never appears to have been blocked by their tenant's preferences.
 *
 * One kind escapes two of those steps: `Templates.transactional(kind)` — a receipt, a bill,
 * a reversed payout, a failed debit — skips 2 and 4, because nobody should have to subscribe
 * to be told about their own money. 1, 3 and 5 still decide it (§52).
 */
class DeliveryPolicy {
  static PREMIUM = ['email', 'sms'];

  constructor({ kind, entitlement, preferences, quota, usage = {}, targets = {} }) {
    this.kind = kind;
    this.entitlement = entitlement;
    this.preferences = preferences;
    this.quota = quota;
    this.usage = usage;
    this.targets = targets;
  }

  static isPremium(channel) { return DeliveryPolicy.PREMIUM.includes(channel); }

  /** §52: this notice is a record of the recipient's own money, not a plan perk. */
  get isTransactional() { return Templates.transactional(this.kind); }

  /**
   * @param {string} channel 'inapp' | 'email' | 'sms'
   * @returns {{status:string, reason:string|null, skipped:string|null, quota:object|null, target:string}}
   */
  decide(channel) {
    // In-app is delivered by existing in the table: always on, always free (Phase 5 §4/§5).
    if (channel === 'inapp') {
      return { status: 'delivered', reason: null, skipped: null, quota: null, target: 'inbox' };
    }

    const used = Number(this.usage[channel] || 0);
    const quotaNow = this.quota ? this.quota.check(channel, used) : null;
    const transactional = Templates.transactional(this.kind);

    if (!Templates.kindAllows(this.kind, channel)) {
      return this.#refused('kind_policy', quotaNow, channel);
    }
    // Two of the five gates ask "did somebody pay for this traffic?": the owner's entitlement and
    // their monthly allowance. A transactional kind answers that question for itself — the recipient
    // is the one whose money moved — so both are skipped, and NotifyService meters nobody for the
    // send. The gate that is NOT skipped is consent: a person who muted `payment.received` gets no
    // email, however transactional the kind is, because that refusal is theirs and not ours.
    if (!transactional && this.entitlement && !this.entitlement.allows(channel)) {
      return this.#refused(this.entitlement.skipReason(channel), quotaNow, channel);
    }
    if (this.preferences && !this.preferences.allows(channel, this.kind)) {
      return this.#refused(this.preferences.skipReason(channel, this.kind), quotaNow, channel);
    }
    if (!transactional && quotaNow) {
      return {
        status: 'skipped', reason: quotaNow.reason, skipped: quotaNow.reason, quota: quotaNow,
        target: this.targets[channel] || '',
      };
    }
    if (!this.targets[channel]) {
      return this.#refused('no_channel_target', quotaNow, channel);
    }
    return { status: 'queued', reason: null, skipped: null, quota: transactional ? null : quotaProgress(quotaNow, this.quota, channel, used), target: this.targets[channel] };
  }

  /** Everything for the channels a trigger asked about, keyed by channel. */
  decideAll(channels) {
    return channels.reduce((acc, channel) => { acc[channel] = this.decide(channel); return acc; }, {});
  }

  #refused(reason, quotaNow, channel) {
    return {
      status: 'skipped',
      reason,
      skipped: reason,
      // Reporting where the meter stands is free and stops "why was this skipped?"
      // from becoming a support ticket: the allowance is visible either way.
      quota: quotaProgress(quotaNow, this.quota, channel, Number(this.usage[channel] || 0)),
      target: this.targets[channel] || '',
    };
  }
}

/** {used, allowance} for a channel that was NOT blocked, or the full quota block when it was. */
function quotaProgress(quotaNow, quota, channel, used) {
  if (quotaNow) return quotaNow;
  if (!quota) return null;
  const allowance = quota.limitFor(channel);
  if (allowance === null) return null;
  return { channel, used, allowance, period: quota.period, exhausted: false };
}

module.exports = { DeliveryPolicy };
