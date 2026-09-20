'use strict';
const { StateMachine } = require('./StateMachine');
const { Money } = require('../core/Money');

/**
 * Subscription — what a landlord is on (CONTRACTS §5):
 *
 *   active → past_due (invoice failed) → canceled;  renews via webhook
 *
 * i.e. `active → past_due → canceled` is the failure ladder, `past_due → active` is a
 * successful renewal, and anything a user does themselves (switch plan, cancel) is a
 * plain active ⇄ canceled write with a money_history row — never a silent edit.
 *
 * Entitlements are DERIVED here and nowhere else: services/notify asks
 * `GET /internal/entitlement/:user_id` and gets `email_sms` from the plan's own perks,
 * so a canceled subscription stops premium sends on the next check without notify
 * having to know what a plan is.
 */
class Subscription {
  /** @returns {StateMachine} */
  static get machine() {
    if (!Subscription._machine) {
      Subscription._machine = new StateMachine({
        name: 'subscription',
        label: 'Subscription',
        states: ['active', 'past_due', 'canceled'],
        edges: {
          active: ['past_due', 'canceled'],
          past_due: ['active', 'canceled'],
          canceled: [],
        },
      });
    }
    return Subscription._machine;
  }

  static get STATUSES() {
    return Subscription.machine.states;
  }

  /** A subscription only entitles its owner while it is live and not expired. */
  static isLive(row) {
    if (!row || row.status !== 'active') return false;
    if (!row.renews_at) return true;
    const renews = row.renews_at instanceof Date ? row.renews_at : new Date(row.renews_at);
    return Number.isNaN(renews.getTime()) || renews.getTime() > Date.now();
  }

  /**
   * @param {number} months 1 for 'month', 12 for 'year' (plan.period)
   * @returns {Date}
   */
  static nextRenewal(from = new Date(), months = 1) {
    const d = new Date(from.getTime());
    d.setMonth(d.getMonth() + Math.max(1, Number(months) || 1));
    return d;
  }

  /** pg row (joined with plan) → API shape. */
  static fromRow(row) {
    if (!row) return null;
    const perks = row.perks && typeof row.perks === 'object' ? row.perks : {};
    const live = Subscription.isLive(row);
    return {
      id: Number(row.id),
      user_id: Number(row.user_id),
      plan_id: Number(row.plan_id),
      plan_code: row.plan_code || null,
      plan_name: row.plan_name || row.plan_code || null,
      amount_zar: row.amount_zar === undefined || row.amount_zar === null
        ? null
        : Money.decimal(Money.centsOf(row.amount_zar)),
      period: row.period || 'month',
      perks,
      status: row.status,
      live,
      /** what the notify engine reads (CONTRACTS §8.5 premium channels) */
      email_sms_entitled: !!(live && perks.email_sms === true),
      max_listings: Number.isFinite(Number(perks.max_listings)) ? Number(perks.max_listings) : null,
      gateway_sub: row.gateway_sub || null,
      renews_at: Subscription.iso(row.renews_at),
      created_at: Subscription.iso(row.created_at),
      can_move_to: Subscription.machine.nextStates(row.status),
    };
  }

  static iso(value) {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
  }
}

module.exports = { Subscription };
