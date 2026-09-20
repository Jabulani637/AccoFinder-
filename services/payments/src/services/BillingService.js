'use strict';
const { Charge } = require('../models/Charge');
const { Payout } = require('../models/Payout');
const { ChargeService } = require('./ChargeService');
const { Money } = require('../core/Money');
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');

/**
 * BillingService — reads, for the pages and JSON APIs a browser is allowed to see:
 * `GET /api/mine/billing`, the `/` billing page, and `GET /api/mine/invoices/:id`.
 *
 * Two rules shape everything here:
 *   1. Every query is filtered by the caller's own user id (CONTRACTS §4 "each role sees
 *      only its own money"); there is no "show me everyone" path outside the staff-only
 *      ones, and staff get the same ledger rather than a back door.
 *   2. The page is the SAME design for every role but a DIFFERENT product: a seeker sees
 *      deposits and application fees, a landlord sees plans and job invoices, a provider
 *      sees earnings and payouts. `roleLens()` is that framing, nothing more.
 *
 * It never mutates money state — the reads come from repositories, the writes live in
 * ChargeService / PayoutService / SubscriptionService / WebhookService.
 */
class BillingService {
  constructor({ db, config, logger, identity, charges, payouts, subscriptions, payers, plans, ledger, chargeSvc, subscriptionSvc, gateway }) {
    this.db = db;
    this.config = config;
    this.logger = logger.child ? logger.child('billing') : logger;
    this.identity = identity;
    this.charges = charges;
    this.payouts = payouts;
    this.subscriptions = subscriptions;
    this.payers = payers;
    this.plans = plans;
    this.ledger = ledger;
    this.chargeSvc = chargeSvc;
    this.subscriptionSvc = subscriptionSvc;
    this.gateway = gateway;
  }

  static toId(user) {
    const id = Validators.positiveId(user && user.id);
    if (!id) throw HttpError.unauthenticated('Sign in again to continue');
    return id;
  }

  /** Role framing for the billing page: same components, different product per role. */
  static roleLens(user) {
    const role = String((user && user.role) || '').toLowerCase();
    const lenses = {
      seeker: {
        app: 'payments',
        title: 'Payments & deposits',
        blurb: 'Application fees and the deposits you hold for a landlord. Every payment below is one the platform raised for you — you never type an amount.',
        show_plans: false,
        show_payouts: false,
        primary_kinds: ['application_fee', 'deposit'],
      },
      landlord: {
        app: 'payments',
        title: 'Plans & billing',
        blurb: 'Your landlord plan, the provider job invoices you pay through AccoFinder, and your premium email/SMS usage.',
        show_plans: true,
        show_payouts: false,
        primary_kinds: ['plan', 'invoice', 'usage'],
      },
      provider: {
        app: 'payments',
        title: 'Earnings & payouts',
        blurb: 'What AccoFinder paid into your bank account, with the platform commission shown on every line.',
        show_plans: false,
        show_payouts: true,
        primary_kinds: [],
      },
      staff: {
        app: 'payments',
        title: 'Billing ledger',
        blurb: 'Your own account money plus the staff controls: refunds and plan configuration read the same ledger the portals see.',
        show_plans: true,
        show_payouts: true,
        primary_kinds: [],
      },
      admin: {
        app: 'payments',
        title: 'Billing ledger',
        blurb: 'Your own account money plus the staff controls: refunds and plan configuration read the same ledger the portals see.',
        show_plans: true,
        show_payouts: true,
        primary_kinds: [],
      },
    };
    return lenses[role] || {
      app: 'payments',
      title: 'Your payments',
      blurb: 'Charges raised for your account and anything paid out to it.',
      show_plans: false,
      show_payouts: false,
      primary_kinds: [],
    };
  }

  /** Gateway status for the page's pill — synchronously, no network call in a read. */
  gatewayState() {
    const stub = this.gateway.name === 'stub';
    return {
      name: this.gateway.name,
      live: !!this.gateway.isLive,
      stub,
      currency: this.config.currency,
      detail: stub
        ? 'StubGateway — simulated checkout feeding the real webhook path (dev only)'
        : 'PaystackAdapter — live ZAR charges, transfers and refunds',
      breaker: this.gateway.breaker ? this.gateway.breaker.stateJson() : null,
    };
  }

  /** GET /api/mine/billing — everything the billing page renders, in one round trip. */
  async overview(user) {
    const userId = BillingService.toId(user);
    const [chargeRows, payoutRows, subscription, plans, chargeSummary, payoutSummary, payer, cardRow, entitlement] = await Promise.all([
      this.charges.listForUser({ userId, limit: 25 }),
      this.payouts.listForUser({ userId, limit: 15 }),
      this.subscriptionSvc.current(userId),
      this.plans.all(),
      this.charges.summary(userId),
      this.payouts.summary(userId),
      this.payers.find(userId),
      this.charges.lastCard({ userId }),
      this.subscriptionSvc.entitlement(userId).catch(() => null),
    ]);

    const onFile = !!(payer && payer.default_auth_id);
    const lens = BillingService.roleLens(user);
    return {
      lens,
      account: {
        id: userId,
        name: this.identity.displayName(user, userId),
        role: String(user.role || ''),
        email: this.identity.emailFor(user, userId),
      },
      totals: {
        paid_cents: chargeSummary.paid_cents,
        open_cents: chargeSummary.open_cents,
        refunded_cents: chargeSummary.refunded_cents,
        paid_count: chargeSummary.paid_count,
        open_count: chargeSummary.open_count,
        failed_count: chargeSummary.failed_count,
        commission_paid_cents: chargeSummary.commission_cents,
        payout_cents: payoutSummary.paid_cents,
        payout_open_cents: payoutSummary.open_cents,
        payout_count: payoutSummary.paid_count,
        payout_reversed_count: payoutSummary.reversed_count,
        net_position_cents: payoutSummary.paid_cents - chargeSummary.paid_cents,
      },
      subscription,
      entitlement,
      plans: lens.show_plans ? plans : [],
      charges: chargeRows.map((r) => this.chargeSvc.shape(r)),
      payouts: payoutRows.map((r) => BillingService.shapePayout(r)),
      card: onFile
        ? { set: true, last4: cardRow && cardRow.last4 ? cardRow.last4 : null, brand: cardRow && cardRow.brand ? cardRow.brand : null, auth_code_tail: String(payer.default_auth_id).slice(-4) }
        : { set: false },
      gateway: this.gatewayState(),
      peers: {
        identity: this.identity.state(),
        charge_summary: chargeSummary,
      },
      platform_fee_pct: this.config.platformFeePct,
    };
  }

  static shapePayout(row) {
    return Payout.fromRow(row);
  }

  /**
   * GET /api/mine/invoices/:id + the `/invoices/:id` receipt page.
   * Owner-scoped by construction; the audit trail comes from money_history, so the
   * receipt can show WHEN a payment moved, not just that it did.
   */
  async receipt(user, rawChargeId) {
    const userId = BillingService.toId(user);
    const chargeId = Validators.positiveId(rawChargeId);
    if (!chargeId) throw HttpError.notFound('No such receipt');
    const row = await this.charges.findOwned({ userId, chargeId });
    if (!row) throw HttpError.notFound('That receipt is not on your account');
    const history = await this.ledger.historyFor({ table: 'charge', rowIds: [chargeId], limit: 20 });
    const payer = await this.payers.find(userId);
    const receipt = Charge.receiptOfJson(row);
    return {
      charge: this.chargeSvc.shape(row),
      payer_name: this.identity.displayName(await this.identity.user(userId), userId),
      payer_email: this.identity.emailFor(user, userId),
      customer_ref: payer ? payer.customer_ref : null,
      gateway: this.gatewayState(),
      line: {
        kind_label: Charge.kindLabel(row.kind),
        gross_zar: Money.sql(Money.centsOf(row.amount_zar)),
        fee: receipt.fee || Charge.feeOf(row.kind, Money.centsOf(row.amount_zar), this.config.platformFeePct),
      },
      meta: Charge.metaOfJson(row),
      trail: history.map((h) => ({
        from: h.from_state, to: h.to_state, by: h.by_actor, at: h.at,
      })),
      card: receipt.gateway && receipt.gateway.authorization
        ? { last4: receipt.gateway.authorization.last4, brand: receipt.gateway.authorization.brand }
        : null,
      refund: receipt.refund || null,
      gateway_error: Charge.gatewayErrorOfJson(row),
    };
  }

  /**
   * The dev checkout page (`/pay/checkout/:id`). Only ever reachable for the owner (or
   * staff) and only while the stub adapter is active — with a real gateway the payer is
   * on Paystack's hosted page instead.
   */
  async checkoutView(user, rawChargeId) {
    const userId = BillingService.toId(user);
    const chargeId = Validators.positiveId(rawChargeId);
    if (!chargeId) throw HttpError.notFound('No such checkout');
    let row = await this.charges.findOwned({ userId, chargeId });
    if (!row && this.config.isStaffRole(user)) row = await this.charges.find({ chargeId });
    if (!row) throw HttpError.notFound('That checkout is not on your account');
    const receipt = Charge.receiptOfJson(row);
    return {
      row,
      charge: this.chargeSvc.shape(row),
      merchant: {
        name: 'AccoFinder',
        subdomain: this.config.publicUrl,
        gateway: this.gateway.name,
        live: !!this.gateway.isLive,
      },
      payer_name: this.identity.displayName(await this.identity.user(row.user_id), row.user_id),
      fee: receipt.fee || null,
      meta: Charge.metaOfJson(row),
      reference: (receipt.initiation && receipt.initiation.reference) || row.gateway_ref
        || ChargeService.referenceFor(row.kind, row.id),
      row_history: await this.ledger.historyFor({ table: 'charge', rowIds: [chargeId], limit: 10 }),
    };
  }

  /** Payers for a user id list — used by staff-facing reads; kept HTTP-only (§1). */
  async nameFor(userId) {
    return this.identity.displayName(await this.identity.user(userId), userId);
  }
}

module.exports = { BillingService };
