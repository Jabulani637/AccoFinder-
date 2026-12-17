'use strict';
const { Money } = require('../core/Money');
const { Charge } = require('../models/Charge');
const { HttpError } = require('../core/HttpError');
const { IdentityClient } = require('../core/IdentityClient');

/**
 * CheckoutController — the money-IN front door of a browser, in its two forms:
 *
 *   /pay/checkout/:id            the STUB's simulated hosted page (dev, no Paystack keys)
 *   /pay/checkout/:id/simulate   its "Pay"/"Decline"/"Refund" buttons
 *   /pay/return                  the landing page after a REAL hosted checkout
 *
 * The whole point of the stub page is that it behaves like Paystack's page: clicking Pay
 * does not update a row. It makes the gateway's own event and feeds it to
 * WebhookService — the same `ingest()` a live delivery uses, through the same signature
 * question, the same gateway_event dedupe and the same §5 walk. The event body is built
 * HERE, server-side, from the ledger row: the browser only ever names an outcome, never
 * an amount, a status or someone else's charge.
 *
 * `internalTokenMatches: true` is set by us, in process, after this request has already
 * been authenticated as the charge's owner (or staff) and CSRF-checked — it is the stub
 * adapter's answer to "did the gateway send this?", not a credential a client holds.
 */
class CheckoutController {
  constructor({ config, logger, gateway, billing, charges, webhook, identity }) {
    this.config = config;
    this.logger = logger.child ? logger.child('checkout') : logger;
    this.gateway = gateway;
    this.billing = billing;
    this.charges = charges;
    this.webhook = webhook;
    this.identity = identity;
    this.page = this.page.bind(this);
    this.simulate = this.simulate.bind(this);
    this.returnPage = this.returnPage.bind(this);
  }

  /** Outcome a dev can ask for → the gateway event name it stands for. */
  static get OUTCOMES() {
    return { success: 'charge.success', failed: 'charge.failed', refund: 'refund.processed' };
  }

  /** GET /pay/checkout/:id */
  async page(req, res, next) {
    try {
      const view = await this.billing.checkoutView(req.user, req.params.id);
      const charge = view.charge;
      const stub = this.config.stubGatewayActive();

      // Live gateway: the payer belongs on Paystack's hosted page, not ours.
      if (!stub && charge.checkout_url && /^https?:/i.test(charge.checkout_url)) {
        return res.redirect(charge.checkout_url);
      }

      res.render('checkout', {
        title: `Payment #${charge.id} · ${charge.kind_label}`,
        view,
        charge,
        stub,
        outcomes: stub ? CheckoutController.outcomesFor(req.user, charge) : [],
        gateway_error: charge.gateway_error || null,
        fee: view.fee,
      });
    } catch (err) {
      next(err);
    }
  }

  /** Who may press which button: a refund is a staff action even in dev. */
  static outcomesFor(user, charge) {
    if (!charge.can_pay) {
      return charge.status === 'paid' && Charge.machine.allows('paid', 'refunded')
        // #59: the same question the POST route asks (`config.isStaffRole`), asked the same way — of the `staff`
        // grant. A button the server would refuse is not a button to print, and the door is not a role word.
        ? (IdentityClient.holds(user, 'staff', 'admin') ? ['refund'] : [])
        : [];
    }
    return ['success', 'failed'];
  }

  /** POST /pay/checkout/:id/simulate {outcome} */
  async simulate(req, res, next) {
    try {
      if (!this.config.stubGatewayActive()) {
        throw HttpError.forbidden('The live gateway is active — the simulated checkout page is disabled');
      }
      const outcome = String((req.body && req.body.outcome) || 'success').trim().toLowerCase();
      const type = CheckoutController.OUTCOMES[outcome];
      if (!type) {
        throw HttpError.validation('outcome must be success, failed or refund', {
          outcome: `Unknown outcome "${outcome}".`,
        });
      }
      if (outcome === 'refund' && !this.config.isStaffRole(req.user)) {
        throw HttpError.forbidden('Only staff can issue a refund, even on the simulated checkout');
      }

      const view = await this.billing.checkoutView(req.user, req.params.id);
      const row = view.row;
      if (outcome !== 'refund' && !Charge.fromRow(row).can_pay) {
        throw HttpError.conflict('not_payable', `This charge is already "${row.status}"`);
      }
      if (outcome === 'refund' && row.status !== 'paid') {
        throw HttpError.conflict('not_refundable', `A "${row.status}" charge cannot be refunded (CONTRACTS §5)`);
      }

      const email = this.identity.emailFor(req.user, row.user_id);
      const event = outcome === 'refund'
        ? this.gateway.refundEvent({ charge: row })
        : this.gateway.chargeEvent({ charge: row, outcome, email });

      const result = await this.webhook.ingest({
        body: event,
        internalTokenMatches: true,
        actor: `user:${row.user_id}`,
      });

      const fresh = await this.charges.forUser(row.user_id, row.id);
      const charge = this.charges.shape(fresh);
      this.logger.info(`simulated ${outcome} on charge #${row.id} by user=${req.user.id} → ${charge.status}`);
      res.json({
        ...result,
        charge,
        status: charge.status,
        message: CheckoutController.messageFor(outcome, result, charge),
        redirect: `/invoices/${charge.id}`,
      });
    } catch (err) {
      next(err);
    }
  }

  static messageFor(outcome, result, charge) {
    if (result && result.duplicate) {
      return 'That payment was already processed — the gateway event was deduped, nothing moved twice.';
    }
    if (outcome === 'success') return `Payment confirmed — the gateway event moved this charge to ${charge.status}.`;
    if (outcome === 'failed') return `Payment declined — the charge is ${charge.status}, nothing was charged.`;
    return `Refund confirmed by the gateway — the charge is ${charge.status}.`;
  }

  /**
   * GET /pay/return?reference=… — where a HOSTED checkout sends the payer back to.
   * It reads status, it never sets it: the `charge.success` webhook is what proves the
   * money moved, and it may still be in flight (CONTRACTS §5).
   */
  async returnPage(req, res, next) {
    try {
      const reference = String(req.query.reference || '').trim();
      if (!reference) throw HttpError.notFound('No gateway reference on this return');
      const row = await this.charges.byGatewayRef(reference);
      if (!row || Number(row.user_id) !== Number(req.user.id)) {
        throw HttpError.notFound('That payment is not on your account');
      }
      const charge = this.charges.shape(row);
      if (charge.status === 'paid') return res.redirect(`/invoices/${charge.id}`);
      res.status(200).render('pending', {
        title: 'Waiting for the gateway',
        charge,
        reference,
      });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { CheckoutController };
