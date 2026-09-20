'use strict';

/**
 * Quota — the monthly allowance in front of a paid channel (Phase 5 brief §5:
 * "every premium send is metered", docs/CONTRACTS.md §8.5).
 *
 * Metering alone is not a quota: without this, an entitled owner with a wedged
 * integration could bill thousands of sends. So the engine counts the owner's
 * usage_log rows for the current period BEFORE dispatching and, at or over the
 * allowance, skips the paid channel with reason `quota_exceeded` — it never
 * silently bills past the plan, and it never hides why (docs/CONTRACTS.md §4).
 *
 * Allowance resolution, highest priority first (0/empty = "no cap here"):
 *   1. CF_EMAIL_MONTHLY_ALLOWANCE / CF_SMS_MONTHLY_ALLOWANCE  — ops/dev override
 *   2. the owner's plan tier (`notify.entitlement.plan_code`, set from services/payments)
 *   3. unlimited — the dev default, so the loop stays testable before plans exist
 *
 * The counter is `notify.usage_log`, which only holds ACCEPTED premium sends, so
 * the number a landlord sees on /usage is exactly the number that was metered.
 */
class Quota {
  /** ZAR-cents-free, sends-per-calendar-month tiers (Phase 7 will move these to payments). */
  static PLANS = {
    landlord_basic: { email: 50, sms: 0 },
    landlord_pro: { email: 250, sms: 50 },
    landlord_agency: { email: 1000, sms: 200 },
  };

  constructor({ email = null, sms = null, period = 'month' } = {}) {
    this.email = Quota.normalise(email);
    this.sms = Quota.normalise(sms);
    this.period = period;
  }

  /** 0 / null / '' all mean "no cap" — an allowance of literally zero would be a bug. */
  static normalise(value) {
    const n = Number.parseInt(String(value === undefined || value === null ? '' : value), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  static positive(value) {
    const n = Number.parseInt(String(value === undefined || value === null ? '' : value), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /**
   * @param {object} config this service's Config (holds the env overrides + period)
   * @param {string} planCode the owner's confirmed tier from notify.entitlement.plan_code
   */
  static forOwner(config, planCode = '') {
    return new Quota({
      email: Quota.resolve(config.quota.email, Quota.PLANS, planCode, 'email'),
      sms: Quota.resolve(config.quota.sms, Quota.PLANS, planCode, 'sms'),
      period: config.quota.period,
    });
  }

  /** env override → plan tier → unlimited */
  static resolve(envValue, plans, planCode, channel) {
    const fromEnv = Quota.positive(envValue);
    if (fromEnv) return fromEnv;
    const tier = plans[String(planCode || '').trim()];
    return tier ? Quota.positive(tier[channel]) : null;
  }

  /**
   * The calendar-month window the counter runs in. Server-side `date_trunc` keeps
   * this identical to the `created_at` values being counted (no timezone drift
   * between a Node process and Postgres).
   */
  static periodStart(period = 'month', now = new Date()) {
    const d = new Date(now.getTime());
    if (period === 'day') d.setUTCHours(0, 0, 0, 0);
    else if (period === 'year') { d.setUTCMonth(0, 1); d.setUTCHours(0, 0, 0, 0); }
    else { d.setUTCDate(1); d.setUTCHours(0, 0, 0, 0); }
    return d;
  }

  static periodEnd(start, period = 'month') {
    const end = new Date(start.getTime());
    if (period === 'day') end.setUTCDate(end.getUTCDate() + 1);
    else if (period === 'year') end.setUTCFullYear(end.getFullYear() + 1);
    else end.setUTCMonth(end.getUTCMonth() + 1);
    return end;
  }

  allows(channel) {
    return this.limitFor(channel) === null;
  }

  limitFor(channel) {
    return channel === 'email' ? this.email : (channel === 'sms' ? this.sms : null);
  }

  /**
   * @param {string} channel 'email' | 'sms'
   * @param {number} used sends already metered for this owner in the period
   * @returns {null|{reason:string,channel:string,used:number,allowance:number,period_start:string,period_end:string}}
 *          null when the send may go ahead.
   */
  check(channel, used = 0) {
    if (channel === 'inapp') return null;
    const allowance = this.limitFor(channel);
    if (allowance === null) return null;
    const usedCount = Math.max(0, Number(used) || 0);
    if (usedCount < allowance) return null;
    const start = Quota.periodStart(this.period);
    return {
      reason: 'quota_exceeded',
      channel,
      used: usedCount,
      allowance,
      period: this.period,
      period_start: start.toISOString(),
      period_end: Quota.periodEnd(start, this.period).toISOString(),
    };
  }

  describe(used = {}) {
    return {
      period: this.period,
      email: this.email,
      sms: this.sms,
      used: { email: Number(used.email || 0), sms: Number(used.sms || 0) },
      unlimited: this.email === null && this.sms === null,
    };
  }
}

module.exports = { Quota };
