'use strict';
const { Subscription } = require('../models/Subscription');
const { Charge } = require('../models/Charge');
const { Money } = require('../core/Money');
const { HttpError } = require('../core/HttpError');
const { IdentityClient } = require('../core/IdentityClient');
const { Validators } = require('../core/Validators');

/**
 * SubscriptionService — a landlord's plan relationship (§5: active → past_due → canceled,
 * renews via webhook) and the entitlement answer notify asks for (§8.6).
 *
 * The rule that makes this service trustworthy: **a paid plan is what creates a
 * subscription.** `POST /api/mine/subscription {plan_code}` therefore raises a `plan`
 * charge priced from `payments.plan` and hands it to the gateway — the subscription row
 * appears only when WebhookService processes the matching `charge.success`. A user can
 * never be "on Pro" because a request said so, and a failed payment cannot leave a live
 * plan behind.
 *
 * The user's own way out (`cancel`) is immediate, because nothing about cancelling moves
 * money: it stops the next billing date. It still writes money_history + an outbox event.
 */
class SubscriptionService {
  constructor({ db, config, logger, subscriptions, plans, ledger, charges }) {
    this.db = db;
    this.config = config;
    this.logger = logger.child ? logger.child('subscription') : logger;
    this.subscriptions = subscriptions;
    this.plans = plans;
    this.ledger = ledger;
    this.charges = charges;
  }

  /** Who moved this plan relationship: the `staff` grant decides the prefix, not the role mirror (#59) — the same
   *  rule and the same reason as `ChargeService.actorOf`, so one audit row cannot read two ways on two tables. */
  static actorOf(actor) {
    if (!actor) return 'system';
    if (typeof actor === 'string') return actor.slice(0, 60);
    const id = Number(actor.id || actor.user_id);
    if (!Number.isFinite(id)) return 'system';
    return (IdentityClient.holds(actor, 'staff', 'admin') ? 'staff:' : 'user:') + id;
  }

  shape(row) {
    return Subscription.fromRow(row);
  }

  // ------------------------------------------------------------------- reads

  async plansList() {
    return this.plans.all();
  }

  async planByCode(code) {
    if (!code) return null;
    return this.plans.byCode(code);
  }

  async list({ userId = null, status = null, limit = 50 } = {}) {
    const rows = await this.subscriptions.search({ userId, status, limit });
    return rows.map((r) => Subscription.fromRow(r));
  }

  /**
   * Staff plan configuration (Phase 7.1). Prices live in `payments.plan` and only THIS
   * service writes them — a portal or a browser can never set what a plan costs, which
   * is what makes a plan charge's amount trustworthy downstream.
   */
  async configurePlan(code, values = {}, { actor = 'staff' } = {}) {
    const plan = await this.plans.update(this.db, {
      code,
      amountCents: values.amount_cents,
      period: values.period,
      name: values.name,
      perks: values.perks,
    });
    if (plan) this.logger.info(`plan ${code} configured by=${actor} amount=${Money.sql(plan.amount_cents)} period=${plan.period}`);
    return plan;
  }

  async current(userId, { target = this.db } = {}) {
    const row = await this.subscriptions.currentForUser(userId, { target });
    return row ? Subscription.fromRow(row) : null;
  }

  /** GET /internal/subscription/:user_id — the entitlement answer (§8.6 notify row). */
  async entitlement(userId) {
    const id = Validators.positiveId(userId);
    if (!id) throw HttpError.notFound('user_id must be a positive integer');
    const row = await this.subscriptions.liveForUser(id);
    const shape = row ? Subscription.fromRow(row) : null;
    return {
      user_id: id,
      subscribed: !!(shape && shape.live),
      status: shape ? shape.status : 'none',
      plan_code: shape ? shape.plan_code : null,
      plan_name: shape ? shape.plan_name : null,
      amount_zar: shape ? shape.amount_zar : null,
      period: shape ? shape.period : null,
      max_listings: shape ? shape.max_listings : 0,
      email_sms: shape ? shape.email_sms_entitled : false,
      renews_at: shape ? shape.renews_at : null,
      fee_pct: this.config.platformFeePct,
    };
  }

  async history(userId) {
    return this.subscriptions.history({ userId });
  }

  // -------------------------------------------------- notify's premium gate (§8.6)

  /** `?plans=landlord_pro,landlord_agency` (also accepts a repeated `plan=`) → tokens. */
  static planTokens(value) {
    const list = Array.isArray(value) ? value : String(value === null || value === undefined ? '' : value).split(/[,\s]+/);
    return list.map((t) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 20);
  }

  /**
   * Consumers speak their own plan vocabulary (`landlord_pro` in services/notify), while
   * `payments.plan` stores the bare tier or the prefixed code. Both name the same plan, so
   * the alias is resolved HERE rather than by making every caller re-spell our price list.
   */
  static matchesPlan(token, code) {
    const bare = (value) => String(value || '').trim().toLowerCase().replace(/^landlord_/, '');
    const c = bare(code);
    const t = bare(token);
    return !!c && !!t && (t === c || t === `${c}_plan`);
  }

  /**
   * GET /internal/subscriptions/active?owner_user_id=&plans= — "may this owner use a
   * premium channel right now?". Live means an `active` subscription whose billing date has
   * not passed (Subscription.isLive), which only a paid `plan` charge could have created.
   */
  async activeFor(userId, { plans } = {}) {
    const id = Validators.positiveId(userId);
    if (!id) throw HttpError.notFound('owner_user_id must be a positive integer');
    const tokens = SubscriptionService.planTokens(plans);
    const row = await this.subscriptions.liveForUser(id);
    const shape = row ? Subscription.fromRow(row) : null;
    const live = !!(shape && shape.live);
    const matched = live ? (tokens.find((t) => SubscriptionService.matchesPlan(t, shape.plan_code)) || null) : null;
    return {
      user_id: id,
      owner_user_id: id,
      active: live && (!tokens.length || !!matched),
      // The caller's own token, so `plans.includes(plan_code)` holds on their side; our
      // canonical code is kept alongside for anything that reads this response directly.
      plan_code: matched || (live ? shape.plan_code : null),
      canonical_plan_code: live ? shape.plan_code : null,
      matched_request: matched,
      plan_name: live ? shape.plan_name : null,
      status: shape ? shape.status : 'none',
      subscription_id: shape ? shape.id : null,
      period: shape ? shape.period : null,
      amount_zar: shape ? shape.amount_zar : null,
      period_end: shape ? shape.renews_at : null,
      renews_at: shape ? shape.renews_at : null,
      max_listings: live && shape ? shape.max_listings : 0,
      email_sms: !!(live && shape && shape.email_sms_entitled),
      fee_pct: this.config.platformFeePct,
    };
  }

  // ------------------------------------------------------------------ writes

  /**
   * POST /api/mine/subscription {plan_code | cancel:true} — landlord/staff only, since
   * the plans in `payments.plan` are landlord tiers. Returns either a cancel result or
   * the `plan` charge the landlord now has to pay.
   */
  async change(user, input = {}) {
    const { values, errors } = Validators.subscription(input || {});
    if (Object.keys(errors).length) throw HttpError.validation('Check the highlighted fields', errors);
    const userId = Validators.positiveId(user.id);
    if (!userId) throw HttpError.unauthenticated('Sign in again to continue');

    /* #59: the landlord tiers are for the accounts that hold the host desk, plus platform staff acting for them.
       The grant is the question because the mirror is not: a building manager approved to host manages their own
       plan (§3 grants stack without relabelling anybody), and a member whose host desk was withdrawn no longer buys
       a landlord plan because a stale word still sits on their row (§11.4). `capabilities()` carries the old
       `role === 'landlord'` answer for a payload that states no grants, so nothing deployed before §3 is locked out. */
    if (!IdentityClient.holds(user, 'host', 'staff', 'admin')) {
      throw HttpError.forbidden('Landlord plans are managed by landlord accounts (staff may do it on their behalf)');
    }

    if (values.cancel) return this.cancel(user, userId);

    const plan = await this.plans.byCode(values.plan_code);
    if (!plan) throw HttpError.notFound(`Unknown plan "${values.plan_code}"`);
    const current = await this.current(userId);

    // Downgrade to the free tier is a cancellation, not a R0.00 charge.
    if (!plan.amount_cents) {
      if (!current || !Subscription.isLive(current)) {
        return { ok: true, plan, free: true, subscription: current, message: 'You are already on the free plan.' };
      }
      const canceled = await this.cancel(user, userId);
      return { ...canceled, plan, free: true, message: `${plan.name} is free — your paid plan was canceled from the next billing date.` };
    }

    // Raise the money; WebhookService turns it into a subscription when it lands.
    const checkout = await this.charges.checkoutForUser(user, { kind: 'plan', plan_code: plan.code });
    return {
      ok: true,
      plan,
      charge: checkout.charge,
      checkout_url: checkout.checkout_url,
      reference: checkout.reference,
      gateway: checkout.gateway,
      current,
      activates_on: 'charge.paid',
      message: `We will switch you to ${plan.name} as soon as the ${Money.format(plan.amount_cents)} charge is confirmed by the gateway.`,
    };
  }

  /** active → canceled (§5). Money already paid keeps its service until the term ends. */
  async cancel(user, userId = null) {
    const id = userId || Validators.positiveId(user.id);
    const row = await this.subscriptions.liveForUser(id);
    if (!row) throw HttpError.conflict('no_subscription', 'You are not on a plan right now');
    const from = String(row.status);
    if (!Subscription.machine.allows(from, 'canceled')) {
      throw HttpError.invalidTransition(from, 'canceled', 'Subscription');
    }
    const actor = SubscriptionService.actorOf(user);
    const result = await this.db.withTransaction(async (tx) => {
      const moved = await this.subscriptions.transition(tx, { subscriptionId: row.id, from, to: 'canceled', renewsAt: row.renews_at || null });
      if (!moved) throw HttpError.conflict('stale_state', 'Your plan changed while we were cancelling it — nothing was written');
      await this.ledger.insertHistory(tx, { table: 'subscription', rowId: Number(row.id), fromState: from, toState: 'canceled', actor });
      await this.ledger.insertEvent(tx, {
        type: 'subscription.canceled',
        actor,
        payload: SubscriptionService.eventPayload({ ...row, status: 'canceled' }, { actor, from }),
      });
      return moved;
    });
    this.logger.info(`subscription #${row.id} ${from}→canceled user=${id} by=${actor}`);
    const fresh = await this.subscriptions.byId(result.id);
    return {
      ok: true,
      canceled: true,
      subscription: fresh ? Subscription.fromRow(fresh) : null,
      message: 'Plan canceled. Your listings limit drops to the free tier at the next renewal.',
    };
  }

  // --------------------------------------------- webhook-driven state (internal)

  /**
   * A `plan` charge just reached `paid` → create or move the subscription. Called ONLY
   * from WebhookService, inside the verified-event transaction.
   * @returns {Promise<{created:boolean, from:string|null, to:string, row:object}>}
   */
  async applyPaidPlanCharge(target, { chargeRow, actor = 'webhook' }) {
    const meta = Charge.metaOfJson(chargeRow);
    const planCode = meta.plan_code ? String(meta.plan_code) : null;
    if (!planCode) return { created: false, from: null, to: null, row: null, skipped: 'plan charge without plan_code in its receipt meta' };
    const plan = await this.plans.byCode(planCode);
    if (!plan) return { created: false, from: null, to: null, row: null, skipped: `unknown plan ${planCode}` };

    const userId = Number(chargeRow.user_id);
    const existing = await this.subscriptions.currentForUser(userId, { target });
    const months = plan.period === 'year' ? 12 : 1;
    const renewsAt = Subscription.nextRenewal(new Date(), months);
    const gatewaySub = `SUB_${plan.code}_${userId}`;

    if (existing && existing.status !== 'canceled') {
      const from = String(existing.status);
      const moved = from === 'active'
        ? await this.subscriptions.replan(target, { subscriptionId: existing.id, planId: plan.id, renewsAt, gatewaySub, expectStatus: 'active' })
        : await this.subscriptions.transition(target, { subscriptionId: existing.id, from, to: 'active', renewsAt, gatewaySub });
      if (!moved) return { created: false, from, to: null, row: existing, skipped: `subscription #${existing.id} moved under us (${from})` };
      await this.ledger.insertHistory(target, { table: 'subscription', rowId: Number(existing.id), fromState: from, toState: 'active', actor });
      const row = await this.subscriptions.byId(existing.id, { target });
      return { created: false, from, to: 'active', row };
    }

    const inserted = await this.subscriptions.insert(target, { userId, planId: plan.id, gatewaySub, renewsAt, status: 'active' });
    await this.ledger.insertHistory(target, { table: 'subscription', rowId: Number(inserted.id), fromState: null, toState: 'active', actor });
    const row = await this.subscriptions.byId(inserted.id, { target });
    return { created: true, from: null, to: 'active', row };
  }

  /** `subscription.renew` → past_due → active, with the next billing date (§5). */
  async applyRenewal(target, { subscriptionRow, nextBillDate = null, actor = 'webhook' }) {
    const from = String(subscriptionRow.status);
    const months = subscriptionRow.period === 'year' ? 12 : 1;
    const renewsAt = nextBillDate || Subscription.nextRenewal(new Date(), months);
    if (from === 'active' && !nextBillDate) {
      // Renewal of an already-live plan with no date from the gateway: roll it forward.
      const moved = await this.subscriptions.transition(target, { subscriptionId: subscriptionRow.id, from: 'active', to: 'active', renewsAt });
      if (!moved) return { changed: false, from, to: 'active', row: subscriptionRow };
      await this.ledger.insertHistory(target, { table: 'subscription', rowId: Number(subscriptionRow.id), fromState: 'active', toState: 'active', actor });
      return { changed: true, from: 'active', to: 'active', row: await this.subscriptions.byId(subscriptionRow.id, { target }), rolled: true };
    }
    if (!Subscription.machine.allows(from, 'active')) {
      return { changed: false, from, to: 'active', row: subscriptionRow, skipped: `${from} cannot renew (CONTRACTS §5)` };
    }
    const moved = await this.subscriptions.transition(target, { subscriptionId: subscriptionRow.id, from, to: 'active', renewsAt });
    if (!moved) return { changed: false, from, to: 'active', row: subscriptionRow, skipped: 'state changed under us' };
    await this.ledger.insertHistory(target, { table: 'subscription', rowId: Number(subscriptionRow.id), fromState: from, toState: 'active', actor });
    return { changed: true, from, to: 'active', row: await this.subscriptions.byId(subscriptionRow.id, { target }) };
  }

  /** `invoice.payment_failed` → active → past_due (§5). */
  async applyInvoiceFailed(target, { subscriptionRow, actor = 'webhook' }) {
    const from = String(subscriptionRow.status);
    if (!Subscription.machine.allows(from, 'past_due')) {
      return { changed: false, from, to: 'past_due', row: subscriptionRow, skipped: `${from} cannot go past_due (CONTRACTS §5)` };
    }
    const moved = await this.subscriptions.transition(target, { subscriptionId: subscriptionRow.id, from, to: 'past_due', renewsAt: subscriptionRow.renews_at || null });
    if (!moved) return { changed: false, from, to: 'past_due', row: subscriptionRow, skipped: 'state changed under us' };
    await this.ledger.insertHistory(target, { table: 'subscription', rowId: Number(subscriptionRow.id), fromState: from, toState: 'past_due', actor });
    return { changed: true, from, to: 'past_due', row: await this.subscriptions.byId(subscriptionRow.id, { target }) };
  }

  /** The gateway ended the plan (subscription.cancel): active|past_due → canceled (§5). */
  async applyCanceled(target, { subscriptionRow, actor = 'webhook', reason = null }) {
    const from = String(subscriptionRow.status);
    if (from === 'canceled') return { changed: false, from, to: 'canceled', row: subscriptionRow, skipped: 'already canceled' };
    if (!Subscription.machine.allows(from, 'canceled')) {
      return { changed: false, from, to: 'canceled', row: subscriptionRow, skipped: `${from} cannot be canceled (CONTRACTS §5)` };
    }
    const moved = await this.subscriptions.transition(target, { subscriptionId: subscriptionRow.id, from, to: 'canceled', renewsAt: subscriptionRow.renews_at || null });
    if (!moved) return { changed: false, from, to: 'canceled', row: subscriptionRow, skipped: 'state changed under us' };
    await this.ledger.insertHistory(target, { table: 'subscription', rowId: Number(subscriptionRow.id), fromState: from, toState: 'canceled', actor });
    const row = await this.subscriptions.byId(subscriptionRow.id, { target });
    return { changed: true, from, to: 'canceled', row, reason };
  }

  static eventPayload(row, { actor = null, from = null, reason = null } = {}) {
    const json = Subscription.fromRow(row) || {};
    return {
      subscription_id: json.id,
      user_id: json.user_id,
      plan_code: json.plan_code,
      plan_id: json.plan_id,
      status: json.status,
      from,
      amount_zar: json.amount_zar,
      period: json.period,
      renews_at: json.renews_at,
      email_sms: json.email_sms_entitled,
      max_listings: json.max_listings,
      gateway_sub: json.gateway_sub,
      actor,
      reason,
      money_state: `subscription.${json.status}`,
    };
  }
}

module.exports = { SubscriptionService };
