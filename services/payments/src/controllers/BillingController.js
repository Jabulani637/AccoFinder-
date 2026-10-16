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
 *   POST /api/mine/rent/pay       {bill_id, amount_cents?} → a `rent` charge for that period
 *   POST /api/mine/rent/mandate   {lease_id, bank, account_type, account_last4} → a debit-order consent
 *   POST /api/mine/rent/mandate/cancel {lease_id} → end that consent and pay each period here instead
 *   PUT  /api/mine/default-card   {charge_id} | {clear:true}
 *   POST /api/mine/subscription   {plan_code} | {cancel:true}
 *   GET  /api/plans               the price list, read from `payments.plan`
 *
 * Staff/admin only (Phase 7.1): POST /api/charges/:id/refund, POST /api/plans/:code.
 *
 * Every `/api/mine/*` handler reads `req.userId`, set by the cookie guard, and passes it
 * down: there is no route here that can show someone else's money, and no write that
 * takes an amount from a browser. The rent routes are the same rule in a stricter form —
 * a browser may name a PERIOD it wants to settle and ask to pay less than it costs, and
 * `RentService` then reads the amount off that bill's own outstanding balance.
 */
class BillingController {
  constructor({ config, logger, billing, charges, payouts, subscriptions, rent = null }) {
    this.config = config;
    this.logger = logger;
    this.billing = billing;
    this.charges = charges;
    this.payouts = payouts;
    this.subscriptions = subscriptions;
    // The obligation rail (RentService). Optional: a deployment with the rent tables not yet applied
    // answers 404 `rent_not_wired` instead of throwing on an undefined service.
    this.rent = rent;
    this.index = this.index.bind(this);
    this.apiBilling = this.apiBilling.bind(this);
    this.apiCharges = this.apiCharges.bind(this);
    this.apiPayouts = this.apiPayouts.bind(this);
    this.checkout = this.checkout.bind(this);
    this.apiRent = this.apiRent.bind(this);
    this.payRent = this.payRent.bind(this);
    this.rentMandate = this.rentMandate.bind(this);
    this.cancelRentMandate = this.cancelRentMandate.bind(this);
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
      const overview = await this.billing.overview(req.user, { status: req.query.status, kind: req.query.kind });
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

  /**
   * GET /api/mine/rent — the rent block on its own, for the portals that link here and for a page that
   * refreshes "has my rent landed yet?" without re-reading the plan, the payouts and the card on file.
   */
  async apiRent(req, res, next) {
    try {
      res.json({ user_id: req.userId, rent: await this.billing.rentBlock(req.userId) });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/mine/rent/pay {bill_id, amount_cents?} — "pay this period".
   *
   * Two things this deliberately cannot do, and both are the reason it is a separate route from
   * `/api/mine/checkout`: it cannot pay a bill that is not the signed-in user's own (`RentService.payBill`
   * compares the cookie user to `lease.resident_user_id` and answers 403), and it cannot pay an amount a
   * browser typed. `bill_id` says WHICH period; the amount is that period's outstanding balance, and
   * `amount_cents` can only ever ask for less than it. Whether the money arrived is answered by the
   * gateway's webhook, exactly as it is for every other charge.
   */
  async payRent(req, res, next) {
    try {
      if (!this.rent) throw HttpError.notFound('Rent billing is not switched on for this deployment');
      const body = req.body || {};
      const billId = Validators.id(body.bill_id, { required: true, name: 'bill_id' });
      if (billId.error || !billId.value) throw HttpError.validation('bill_id is required', { bill_id: billId.error || 'Tell us which period to pay.' });

      // Read the guest's own payables first. Not for authority — `payBill` has that — but so a typo, a
      // stale tab, or someone else's bill id answers 404 here instead of a 403 two layers down.
      const rent = await this.billing.rentBlock(req.userId);
      const payable = (rent.payables || []).find((b) => Number(b.bill_id) === Number(billId.value) && b.outstanding_cents > 0);
      if (!payable) throw HttpError.notFound('That period is not something you can pay');

      // Optional, and only ever a request to pay LESS than the period costs.
      let amountCents = null;
      if (body.amount_cents !== undefined && body.amount_cents !== null && body.amount_cents !== '') {
        const cents = Number.parseInt(String(body.amount_cents), 10);
        if (!Number.isFinite(cents) || cents < 100) throw HttpError.validation('amount_cents must be whole cents', { amount_cents: 'Whole cents, at least R 1,00.' });
        amountCents = cents;
      } else if (body.amount_zar !== undefined && body.amount_zar !== null && body.amount_zar !== '') {
        const amount = Validators.amount(body.amount_zar, { name: 'amount_zar', required: false });
        if (amount.error) throw HttpError.validation('Check the amount', { amount_zar: amount.error });
        amountCents = amount.value;
      }

      const out = await this.rent.payBill(req.user, Number(billId.value), { amountCents });
      res.status(201).json({
        bill_id: out.bill_id,
        charge: out.charge,
        amount_cents: out.amount_cents,
        fee: out.charge && out.charge.fee ? out.charge.fee : null,
        checkout_url: out.checkout_url || null,
        reference: out.reference || null,
        gateway: out.gateway || { ok: true },
        period_from: payable.period_from,
        redirect: out.checkout_url || `/invoices/${(out.charge || {}).id}`,
        message: out.gateway && out.gateway.ok === false
          ? 'We saved what you asked to pay, but the bank page is not answering — try again in a moment.'
          : 'Opening the payment page…',
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/mine/rent/mandate {lease_id, bank, account_type, account_last4} — "take my rent by debit
   * order instead". This only ever STARTS a consent: the guest approves it inside their own banking app,
   * and nothing here can make a mandate `active`. No bank account number is accepted, on purpose — the
   * provider holds it and we keep its reference (POPIA, and the reason `Validators.mandateRequest` refuses
   * one that is sent).
   */
  async rentMandate(req, res, next) {
    try {
      if (!this.rent) throw HttpError.notFound('Rent billing is not switched on for this deployment');
      const body = req.body || {};
      const { values, errors } = Validators.mandateRequest(body);
      if (Object.keys(errors).length) throw HttpError.validation('Check the highlighted fields', errors);
      const out = await this.rent.requestMandate(req.user, values.lease_id, {
        bank: values.bank, account_type: values.account_type,
        account_last4: values.account_last4, account_holder_name: body.account_holder_name,
      });
      res.status(out.existing ? 200 : 201).json({
        ...out,
        redirect: out.checkout_url || null,
        message: out.checkout_url
          ? 'Approve it in your banking app and the rent starts collecting itself.'
          // Not "your host has not switched it on" — the consent row exists by this point; what is missing
          // is the provider's approval link. Naming the wrong cause here sends a guest to the wrong person.
          : 'The consent is recorded, but the debit-order provider did not hand back an approval link — try again in a moment, or pay this period here.',
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/mine/rent/mandate/cancel {lease_id} — "stop taking it from my bank, I will pay it myself".
   *
   * The reverse door of `rentMandate`, and just as powerless: it can end a consent, it cannot revive one,
   * and the reason is fixed to `by_guest` because that is the only reason this surface can honestly speak
   * for. A debit order the bank stopped arrives through the provider's own signal
   * (`POST /internal/mandates/:id/cancel`), and `RentService.cancelMandate` refuses a browser that tries to
   * claim it — `cancel_reason` is the record a dispute six months from now reads to work out who stopped
   * what, so a page must not be able to choose that word.
   *
   * What the guest gets back is the sentence that is true afterwards: the stay is on `manual` collection,
   * so the periods keep appearing on this page to be paid here. No fee, no penalty, no waiting — consenting
   * again is the same form below.
   */
  async cancelRentMandate(req, res, next) {
    try {
      if (!this.rent) throw HttpError.notFound('Rent billing is not switched on for this deployment');
      const body = req.body || {};
      const leaseId = Validators.id(body.lease_id, { required: true, name: 'lease_id' });
      if (leaseId.error || !leaseId.value) {
        throw HttpError.validation('lease_id is required', { lease_id: leaseId.error || 'Tell us which stay to stop debiting.' });
      }

      const out = await this.rent.cancelMandate({
        leaseId: Number(leaseId.value),
        reason: 'by_guest',
        user: req.user,
      });
      const stopped = (out.cancelled_collection_ids || []).length;
      res.json({
        lease_id: Number(out.mandate.lease_id),
        mandate: out.mandate,
        already: out.already,
        from: out.from,
        collect: out.collect,
        cancelled_collections: stopped,
        redirect: '/',
        message: out.already
          ? 'That debit order was already cancelled — nothing was asked of your bank again.'
          : (stopped
            // Worth saying out loud: a guest who cancels two days before the 1st has a debit sitting in a
            // queue, and "cancelled" on its own would leave them watching for a money that is not coming.
            ? `Your debit order is cancelled, and the ${stopped} debit${stopped === 1 ? '' : 's'} still waiting to reach your bank went with it. Pay each period here until you consent again.`
            : 'Your debit order is cancelled. Pay each period here until you consent again.'),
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
