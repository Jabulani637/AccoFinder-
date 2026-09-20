'use strict';
const { Charge } = require('../models/Charge');
const { Payout } = require('../models/Payout');
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');

/**
 * BillingController — the browser surface of pay.accofinder.localhost (CONTRACTS §4
 * "Browser (by cookie, each role sees only its own money)"):
 *
 *   GET  /                        the Facebook-style billing page (same look, per-role product)
 *   GET  /invoices/:id            a printable receipt
 *   GET  /api/mine/billing        everything the page renders, as JSON
 *   GET  /api/mine/charges        ·  GET /api/mine/payouts
 *   POST /api/mine/checkout       {kind, listing_id?|request_id?|plan_code?|charge_id?}
 *   PUT  /api/mine/default-card   {charge_id} | {clear:true}
 *   POST /api/mine/subscription   {plan_code} | {cancel:true}
 *   GET  /api/plans               the price list, read from `payments.plan`
 *
 * Staff/admin only (Phase 7.1): POST /api/charges/:id/refund, POST /api/plans/:code.
 *
 * Every `/api/mine/*` handler reads `req.userId`, set by the cookie guard, and passes it
 * down: there is no route here that can show someone else's money, and no write that
 * takes an amount from a browser.
 */
class BillingController {
  constructor({ config, logger, billing, charges, payouts, subscriptions }) {
    this.config = config;
    this.logger = logger;
    this.billing = billing;
    this.charges = charges;
    this.payouts = payouts;
    this.subscriptions = subscriptions;
    this.index = this.index.bind(this);
    this.apiBilling = this.apiBilling.bind(this);
    this.apiCharges = this.apiCharges.bind(this);
    this.apiPayouts = this.apiPayouts.bind(this);
    this.checkout = this.checkout.bind(this);
    this.receiptPage = this.receiptPage.bind(this);
    this.apiReceipt = this.apiReceipt.bind(this);
    this.defaultCard = this.defaultCard.bind(this);
    this.subscription = this.subscription.bind(this);
    this.apiPlans = this.apiPlans.bind(this);
    this.refund = this.refund.bind(this);
    this.configurePlan = this.configurePlan.bind(this);
  }

  static chargeStatuses(value) {
    return BillingController.pick(value, Charge.STATUSES);
  }

  static pick(value, allowed) {
    const items = Array.isArray(value) ? value : String(value === undefined || value === null ? '' : value).split(',');
    return items.map((s) => String(s).trim().toLowerCase()).filter((s) => allowed.includes(s));
  }

  /** GET / — the billing page. */
  async index(req, res, next) {
    try {
      const overview = await this.billing.overview(req.user);
      res.render('billing', {
        title: overview.lens.title,
        filter: String(req.query.status || ''),
        kind_filter: String(req.query.kind || ''),
        ...overview,
      });
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/mine/billing (§4). */
  async apiBilling(req, res, next) {
    try {
      res.json(await this.billing.overview(req.user));
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/mine/charges?status=&kind= */
  async apiCharges(req, res, next) {
    try {
      const statuses = BillingController.chargeStatuses(req.query.status);
      const kind = Validators.kind(req.query.kind, { required: false }).value || null;
      const list = await this.charges.listForUser(req.userId, { statuses, kind, limit: req.query.limit });
      res.json({ charges: list, count: list.length });
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/mine/payouts?status= */
  async apiPayouts(req, res, next) {
    try {
      const statuses = BillingController.pick(req.query.status, Payout.STATUSES);
      const list = await this.payouts.listForUser(req.userId, { statuses, limit: req.query.limit });
      res.json({ payouts: list, count: list.length });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/mine/checkout → `{checkout_url, reference}` (§4). The browser names a kind
   * and plain ids; the amount comes from the ledger row or the `plan` table.
   */
  async checkout(req, res, next) {
    try {
      const out = await this.charges.checkoutForUser(req.user, req.body || {});
      const charge = out.charge || {};
      res.status(201).json({
        checkout_url: out.checkout_url,
        reference: out.reference,
        charge,
        plan: out.plan || null,
        reused: !!out.reused,
        gateway: out.gateway || { ok: true },
        redirect: out.checkout_url || `/invoices/${charge.id}`,
        message: !out.checkout_url
          ? 'Nothing to pay for that yet.'
          : (out.gateway && out.gateway.ok === false
            ? 'We saved the charge, but the gateway is not answering — try paying again in a moment.'
            : 'Opening the payment page…'),
      });
    } catch (err) {
      next(err);
    }
  }

  /** GET /invoices/:id — the receipt view (§4's invoices endpoint, HTML form). */
  async receiptPage(req, res, next) {
    try {
      const data = await this.billing.receipt(req.user, req.params.id);
      res.render('receipt', { title: `Receipt #${data.charge.id}`, ...data });
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/mine/invoices/:id — the same receipt as JSON. */
  async apiReceipt(req, res, next) {
    try {
      res.json(await this.billing.receipt(req.user, req.params.id));
    } catch (err) {
      next(err);
    }
  }

  /** PUT /api/mine/default-card {charge_id} | {clear:true} */
  async defaultCard(req, res, next) {
    try {
      const out = await this.charges.setDefaultCard(req.user, req.body || {});
      res.json({ ...out, message: out.cleared ? 'Removed the card on file.' : 'Saved — future charges can use it.' });
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/mine/subscription {plan_code} → plan charge; {cancel:true} → canceled. */
  async subscription(req, res, next) {
    try {
      const out = await this.subscriptions.change(req.user, req.body || {});
      res.json({ ...out, redirect: out.checkout_url || '/' });
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/plans — the price list, any signed-in role. */
  async apiPlans(req, res, next) {
    try {
      res.json({
        plans: await this.subscriptions.plansList(),
        currency: this.config.currency,
        fee_pct: this.config.platformFeePct,
      });
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/charges/:id/refund — staff/admin (Phase 7.1). The state moves on the webhook. */
  async refund(req, res, next) {
    try {
      res.json(await this.charges.refund(req.user, req.params.id, req.body || {}));
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/plans/:code — staff plan configuration (Phase 7.1). */
  async configurePlan(req, res, next) {
    try {
      const code = String(req.params.code || '');
      if (!/^[a-z][a-z0-9_]{1,39}$/.test(code)) throw HttpError.notFound('Unknown plan code');
      const { values, errors } = Validators.planConfig(req.body || {});
      if (Object.keys(errors).length) throw HttpError.validation('Check the highlighted fields', errors);
      const updated = await this.subscriptions.configurePlan(code, values);
      if (!updated) throw HttpError.notFound(`No plan "${code}"`);
      res.json({
        ok: true,
        plan: updated,
        message: `${updated.name} is now ${updated.amount_cents ? `R ${updated.amount_zar}` : 'free'} ${updated.renewal_label}.`,
      });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { BillingController };
