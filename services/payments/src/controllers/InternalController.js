'use strict';
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');

/**
 * InternalController — CONTRACTS §8.4 (`acco_payments` owner serves the platform):
 *
 *   POST /internal/charges            money IN for another domain's price
 *   GET  /internal/charges            statuses for portal/provider/web UI
 *   GET  /internal/charges/:id        one charge + its audit trail
 *   POST /internal/charges/:id/initiate  re-ask the gateway after an outage
 *   POST /internal/payouts            money OUT, less the 10 % platform fee
 *   GET  /internal/payouts            ·  POST /internal/payouts/:id/initiate
 *   GET  /internal/subscriptions      ·  POST /internal/subscriptions (raises a plan charge)
 *   GET  /internal/subscriptions/active  notify's premium gate (§8.6, plans=…)
 *   GET  /internal/entitlement/:user_id  notify's "is this landlord premium?" (§8.6)
 *   GET  /internal/billing/:user_id   the data behind each portal's own billing UI
 *   GET  /internal/plans              the price list
 *   POST /internal/usage/invoice      metered premium email/SMS → one `usage` charge
 *
 * The doctrine these routes exist to enforce: **other services create money, they never
 * move it** (§8.4). Nothing here changes a charge or payout status — that is
 * WebhookService, driven by the gateway. All of it is X-Internal-Token (§8) with
 * X-Acting-User recorded on the ledger row.
 */
class InternalController {
  constructor({ config, logger, identity, charges, payouts, subscriptions, billing, usage, ledger }) {
    this.config = config;
    this.logger = logger.child ? logger.child('internal') : logger;
    this.identity = identity;
    this.charges = charges;
    this.payouts = payouts;
    this.subscriptions = subscriptions;
    this.billing = billing;
    this.usage = usage;
    this.ledger = ledger;
    this.createCharge = this.createCharge.bind(this);
    this.listCharges = this.listCharges.bind(this);
    this.showCharge = this.showCharge.bind(this);
    this.initiateCharge = this.initiateCharge.bind(this);
    this.createPayout = this.createPayout.bind(this);
    this.listPayouts = this.listPayouts.bind(this);
    this.initiatePayout = this.initiatePayout.bind(this);
    this.payoutQueue = this.payoutQueue.bind(this);
    this.listSubscriptions = this.listSubscriptions.bind(this);
    this.billSubscription = this.billSubscription.bind(this);
    this.activeSubscription = this.activeSubscription.bind(this);
    this.entitlement = this.entitlement.bind(this);
    this.billingFor = this.billingFor.bind(this);
    this.plans = this.plans.bind(this);
    this.invoiceUsage = this.invoiceUsage.bind(this);
    this.previewUsage = this.previewUsage.bind(this);
    this.recentGatewayEvents = this.recentGatewayEvents.bind(this);
  }

  static actor(req) {
    return (req.internal && req.internal.actor) || 'service:peer';
  }

  static id(raw, name = 'id') {
    const id = Validators.positiveId(raw);
    if (!id) throw HttpError.notFound(`${name} must be a positive integer`);
    return id;
  }

  /** Best-effort identity card so an internal render still shows a name (§1: over HTTP). */
  async userShim(userId) {
    const card = await this.identity.user(userId);
    return {
      id: userId,
      role: card ? card.role : '',
      full_name: card ? card.full_name : `User #${userId}`,
      email: card ? card.email : '',
    };
  }

  // ------------------------------------------------------------- charges (in)

  /** POST /internal/charges {user_id, kind, amount_zar, listing_id?|request_id?} */
  async createCharge(req, res, next) {
    try {
      const { values, errors } = Validators.internalCharge(req.body || {});
      if (Object.keys(errors).length) throw HttpError.validation('Check the highlighted fields', errors);

      let amountCents = values.amount_cents;
      if (values.kind === 'plan') {
        // Even an internal caller cannot set a plan price: it comes from `payments.plan`.
        const plan = await this.subscriptions.planByCode(values.plan_code);
        if (!plan) throw HttpError.notFound(`Unknown plan "${values.plan_code}"`);
        if (!plan.amount_cents) {
          return res.status(200).json({ ok: true, charge: null, plan, message: `${plan.name} is free — no charge to raise.` });
        }
        amountCents = plan.amount_cents;
      }

      const out = await this.charges.create({
        userId: values.user_id,
        kind: values.kind,
        amountCents,
        listingId: values.listing_id,
        requestId: values.request_id,
        meta: values.meta,
        actor: InternalController.actor(req),
        initiate: values.initiate,
        savedCard: values.saved_card,
      });
      res.status(201).json({
        charge: out.charge,
        checkout_url: out.checkout_url,
        reference: out.reference,
        gateway: out.gateway,
        fee: out.charge.fee,
        ...(out.gateway && out.gateway.ok === false ? {
          retry_path: `/internal/charges/${out.charge.id}/initiate`,
          message: `Charge saved as pending; the gateway did not accept it (${out.gateway.problem}).`,
        } : {}),
      });
    } catch (err) {
      next(err);
    }
  }

  /** GET /internal/charges?request_id=|listing_id=|user_id=&kind=&status= (§8.4). */
  async listCharges(req, res, next) {
    try {
      const list = await this.charges.search(req.query || {});
      res.json({ charges: list, count: list.length });
    } catch (err) {
      next(err);
    }
  }

  /** GET /internal/charges/:id — one charge plus its money_history trail. */
  async showCharge(req, res, next) {
    try {
      const row = await this.charges.requireRow(req.params.id);
      const history = await this.ledger.historyFor({ table: 'charge', rowIds: [Number(row.id)], limit: 30 });
      res.json({
        charge: this.charges.shape(row),
        trail: history.map((h) => ({ from: h.from_state, to: h.to_state, by: h.by_actor, at: h.at })),
      });
    } catch (err) {
      next(err);
    }
  }

  /** POST /internal/charges/:id/initiate — the retry path after a gateway outage. */
  async initiateCharge(req, res, next) {
    try {
      const row = await this.charges.requireRow(req.params.id);
      const attempt = await this.charges.initiate(row, { actor: InternalController.actor(req) });
      res.json({
        charge: this.charges.shape(attempt.row || row),
        checkout_url: attempt.checkout_url || null,
        reference: attempt.reference || null,
        initiated: attempt.ok,
        ...(attempt.problem ? { problem: attempt.problem, code: attempt.code } : {}),
      });
    } catch (err) {
      next(err);
    }
  }

  // ------------------------------------------------------------- payouts (out)

  /** POST /internal/payouts {user_id, amount_zar, note?, request_id?, bank?} */
  async createPayout(req, res, next) {
    try {
      const out = await this.payouts.create(req.body || {}, { actor: InternalController.actor(req) });
      res.status(201).json({
        payout: out.payout,
        net_zar: out.trail ? Number(out.trail.net_zar) : null,
        trail: out.trail,
        gateway: out.gateway,
        ...(out.gateway && out.gateway.ok === false ? {
          retry_path: `/internal/payouts/${out.payout.id}/initiate`,
          message: `Payout queued; the gateway did not accept the transfer (${out.gateway.problem}).`,
        } : {}),
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /internal/payouts?user_id=&charge_id=&status=
   *
   * `charge_id` is how a peer finds the transfer one payment funded: it reads the job's invoice with
   * `GET /internal/charges?request_id=…&kind=invoice`, then this with the charge id that came back. Two
   * calls over two real columns, rather than a payout column duplicating what the charge already says.
   */
  async listPayouts(req, res, next) {
    try {
      const list = await this.payouts.search(req.query || {});
      res.json({ payouts: list, count: list.length });
    } catch (err) {
      next(err);
    }
  }

  /** POST /internal/payouts/:id/initiate — retry a queued payout (missing details/outage). */
  async initiatePayout(req, res, next) {
    try {
      res.json(await this.payouts.initiateExisting(req.params.id, { actor: InternalController.actor(req) }));
    } catch (err) {
      next(err);
    }
  }

  /** GET /internal/payouts/queue — payouts still waiting to reach the gateway. */
  async payoutQueue(req, res, next) {
    try {
      const list = await this.payouts.queue({ limit: Number(req.query.limit) || 20 });
      res.json({ payouts: list, count: list.length });
    } catch (err) {
      next(err);
    }
  }

  // ---------------------------------------------------- subscriptions, entitlement

  /** GET /internal/subscriptions?user_id= (ARCHITECTURE §3 internal API list). */
  async listSubscriptions(req, res, next) {
    try {
      const userId = Validators.positiveId(req.query.user_id);
      if (userId) {
        return res.json({
          subscription: await this.subscriptions.current(userId),
          entitlement: await this.subscriptions.entitlement(userId),
        });
      }
      const rows = await this.subscriptions.list({
        status: req.query.status || null,
        limit: Number(req.query.limit) || 50,
      });
      return res.json({ subscriptions: rows });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /internal/subscriptions {user_id, plan_code} — raises the `plan` charge; the
   * subscription itself only exists once the gateway says the charge was paid (§5).
   */
  async billSubscription(req, res, next) {
    try {
      const { values, errors } = Validators.subscription(req.body || {});
      if (Object.keys(errors).length) throw HttpError.validation('Check the highlighted fields', errors);
      const userId = InternalController.id(req.body && (req.body.user_id || req.body.owner_user_id), 'user_id');
      const plan = await this.subscriptions.planByCode(values.plan_code);
      if (!plan) throw HttpError.notFound(`Unknown plan "${values.plan_code}"`);
      if (values.cancel || !plan.amount_cents) {
        const user = await this.userShim(userId);
        return res.json(await this.subscriptions.cancel(user, userId));
      }
      const out = await this.charges.create({
        userId,
        kind: 'plan',
        amountCents: plan.amount_cents,
        meta: { plan_code: plan.code, period: plan.period },
        actor: InternalController.actor(req),
      });
      return res.status(201).json({
        charge: out.charge,
        checkout_url: out.checkout_url,
        reference: out.reference,
        plan,
        activates_on: 'charge.paid',
        gateway: out.gateway,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /internal/subscriptions/active?owner_user_id=6&plans=landlord_pro,…
   * The endpoint services/notify's PaymentsClient calls before it spends on a premium
   * channel (§8.6). Read-only, and it never guesses: an unknown owner or a plan that is
   * past_due/expired answers `active:false`, so a paid-for tier is the only key.
   */
  async activeSubscription(req, res, next) {
    try {
      const query = req.query || {};
      const userId = InternalController.id(query.owner_user_id || query.user_id, 'owner_user_id');
      const plans = query.plans !== undefined ? query.plans : query.plan;
      res.json(await this.subscriptions.activeFor(userId, { plans }));
    } catch (err) {
      next(err);
    }
  }

  /** GET /internal/entitlement/:user_id — notify's premium check (§8.6). */
  async entitlement(req, res, next) {
    try {
      const userId = InternalController.id(req.params.user_id, 'user_id');
      res.json(await this.subscriptions.entitlement(userId));
    } catch (err) {
      next(err);
    }
  }

  /** GET /internal/billing/:user_id — data for another portal's billing UI (§4 mandate). */
  async billingFor(req, res, next) {
    try {
      const userId = InternalController.id(req.params.user_id, 'user_id');
      const user = await this.userShim(userId);
      res.json(await this.billing.overview(user));
    } catch (err) {
      next(err);
    }
  }

  /** GET /internal/plans — price list for portal's "Plans & Billing" page. */
  async plans(req, res, next) {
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

  // -------------------------------------------------------------------- usage

  /** POST /internal/usage/invoice {user_id, from?, to?} — §8.5's billing half. */
  async invoiceUsage(req, res, next) {
    try {
      res.json(await this.usage.invoice(req.body || {}, { actor: InternalController.actor(req) }));
    } catch (err) {
      next(err);
    }
  }

  /** GET /internal/usage/preview?user_id=&from=&to= — what a period would cost. */
  async previewUsage(req, res, next) {
    try {
      const userId = InternalController.id(req.query.user_id, 'user_id');
      const out = await this.usage.preview({
        ownerUserId: userId,
        from: req.query.from || null,
        to: req.query.to || null,
      });
      if (!out.ok) throw HttpError.dependency('notify_unavailable', `The notification engine is not answering (${out.problem})`, { user_id: userId });
      res.json(out);
    } catch (err) {
      next(err);
    }
  }

  /** GET /internal/gateway-events — staff ledger oversight / reconciliation aid. */
  async recentGatewayEvents(req, res, next) {
    try {
      const rows = await this.ledger.recentGatewayEvents({
        limit: Number(req.query.limit) || 20,
        source: req.query.source || null,
      });
      res.json({ events: rows, gateway: this.config.resolveGateway(), live: this.config.resolveGateway() === 'paystack' });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { InternalController };
