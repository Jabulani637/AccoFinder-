'use strict';
const crypto = require('crypto');
const { GatewayAdapter } = require('./GatewayAdapter');
const { Money } = require('../core/Money');

/**
 * StubGateway — the dev adapter, active whenever no Paystack keys exist
 * (CF_GATEWAY=auto + empty CF_PAYSTACK_SECRET_KEY, or CF_GATEWAY=stub).
 *
 * It simulates a CHECKOUT, not a database update. Concretely:
 *
 *   1. initiateCharge() returns a local page (/pay/checkout/:id) instead of a hosted
 *      Paystack authorization_url.
 *   2. The "Pay" button on that page produces an event shaped EXACTLY like a Paystack
 *      webhook body and feeds it to WebhookService — the same `ingest()` the real
 *      /api/webhooks/paystack route calls, through the same signature check (which the
 *      stub satisfies by construction), the same gateway_event dedupe and the same §5
 *      state machine.
 *
 * There is deliberately no path from a click to an UPDATE of charge.status: no
 * `markPaid()`, no test-only write helper, nothing that could let dev pass a test
 * production would fail. Flipping a card, failing a transfer and replaying a delivery
 * all go through the gateway's own event vocabulary.
 */
class StubGateway extends GatewayAdapter {
  constructor({ config, logger } = {}) {
    super({ config, logger });
    this.nonce = crypto.randomBytes(4).toString('hex').toUpperCase();
  }

  get name() { return 'stub'; }

  /** Nothing here can move real money — /api/ready and the billing page say so. */
  get isLive() { return false; }

  // ------------------------------------------------------------------ endpoints

  async ensureCustomer({ email }) {
    const code = `CUS_STUB_${StubGateway.digest(email || 'anonymous').slice(0, 10)}`;
    return { customer_ref: code, raw: { id: 1, customer_code: code, email: email || null } };
  }

  /** A local checkout page carrying the charge id — no network, no hosted page. */
  async initiateCharge({ charge, amountCents, reference, metadata = {} }) {
    const chargeId = charge && charge.id ? Number(charge.id) : null;
    if (!chargeId) throw new Error('StubGateway.initiateCharge needs a saved charge row');
    return {
      checkout_url: `/pay/checkout/${chargeId}`,
      reference: reference || StubGateway.chargeReference(chargeId, this.nonce),
      customer_ref: `CUS_STUB_${StubGateway.digest(String(chargeId)).slice(0, 10)}`,
      access_code: `STUBAC${StubGateway.digest(String(chargeId)).slice(0, 12).toUpperCase()}`,
      amount_cents: Money.round(Number(amountCents) || 0),
      raw: { authorization_url: `/pay/checkout/${chargeId}`, access_code: null, reference, metadata },
    };
  }

  async initiatePayout({ payout, amountCents, reference }) {
    const payoutId = payout && payout.id ? Number(payout.id) : null;
    if (!payoutId) throw new Error('StubGateway.initiatePayout needs a saved payout row');
    return {
      transfer_ref: reference || `TRF_STUB_${payoutId}`,
      bank_ref: `STUB-NUBAN-${String(payout.user_id || 'x')}`,
      amount_cents: Money.round(Number(amountCents) || 0),
      raw: { id: 900000 + payoutId, transfer_code: `TRF_STUB_${payoutId}`, status: 'ONGOING' },
    };
  }

  async refundCharge({ charge, amountCents, reference }) {
    const chargeId = charge && charge.id ? Number(charge.id) : null;
    return {
      refund_ref: reference || `RFD_STUB_${chargeId}`,
      status: 'pending',
      amount_cents: Money.round(Number(amountCents) || 0),
      raw: { id: 800000 + (chargeId || 0), refund_status: 'processing', transaction: chargeId },
    };
  }

  /**
   * The stub has no server side to reconcile against — our own ledger is the only
   * record, which is precisely why an unresolved `pending`/`auth` charge is reported
   * as such instead of being guessed at.
   */
  async verifyTransaction({ reference }) {
    return {
      reference: String(reference || ''),
      status: 'unknown',
      amount_cents: 0,
      raw: { note: 'StubGateway has no hosted state; resolve the charge from payments.charge' },
    };
  }

  // ----------------------------------------------------------------- webhooks

  /**
   * A stub delivery cannot be signed (there is no shared secret with a fake gateway),
   * so authenticity is the route's `X-Internal-Token` guard — see Router's
   * `/api/webhooks/stub` line, which is only mounted while this adapter is active.
   */
  verifyWebhook({ internalTokenMatches }) {
    if (!this.config.stubGatewayActive()) {
      return { valid: false, reason: 'stub deliveries are refused while the gateway is not the stub' };
    }
    if (!internalTokenMatches) return { valid: false, reason: 'stub delivery lacked a valid X-Internal-Token' };
    return { valid: true, reason: 'stub adapter (dev): accepted behind the internal-token guard' };
  }

  /** Same envelope Paystack sends: {event, data} — so the handler is one code path. */
  normalizeEvent(body) {
    const data = (body && body.data) || {};
    const type = String((body && body.event) || (body && body.type) || 'unknown');
    const objectId = data.id !== undefined && data.id !== null ? String(data.id) : (data.reference || 'noid');
    return {
      source: 'stub',
      event_id: String(body && body.event_id ? body.event_id : `${type}:${objectId}`),
      type,
      occurred_at: data.paid_at || data.transaction_date ? new Date(data.paid_at || data.transaction_date) : null,
      data,
    };
  }

  // ------------------------------------------------- simulated gateway payloads

  /**
   * A `charge.success` / `charge.failed` body for one of our charges.
   * The event id is deterministic per (charge, outcome) so hammering the "Pay" button
   * is answered by the dedupe key, exactly like a Paystack redelivery.
   */
  chargeEvent({ charge, outcome = 'success', email = null, savedCard = true }) {
    const status = outcome === 'failed' ? 'failed' : 'success';
    const reference = StubGateway.chargeReference(charge.id, this.nonce);
    const cents = Money.centsOf(charge.amount_zar);
    const auth = savedCard && outcome !== 'failed' ? {
      authorization_code: `AUTH_STUB_${StubGateway.digest(`card:${charge.user_id}`).slice(0, 12)}`,
      last4: '4084',
      brand: 'visa',
      channel: 'card',
      transactor: 'account',
    } : null;
    return {
      event: outcome === 'failed' ? 'charge.failed' : 'charge.success',
      data: {
        id: 700000 + Number(charge.id),
        domain: 'test',
        status,
        message: outcome === 'failed' ? 'Card declined (stub)' : 'Approved (stub)',
        reference,
        amount: Money.round(cents),
        currency: String(this.config.currency || 'ZAR').toUpperCase(),
        channel: 'test_card',
        paid_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
        customer: {
          id: 1,
          first_name: 'Stub',
          last_name: 'Payer',
          email: email || `user${charge.user_id}@accofinder.invalid`,
          code: `CUS_STUB_${StubGateway.digest(String(charge.user_id)).slice(0, 10)}`,
        },
        ...(auth ? { authorization: auth } : {}),
        metadata: {
          charge_id: Number(charge.id),
          user_id: Number(charge.user_id),
          kind: charge.kind,
          listing_id: charge.listing_id === null || charge.listing_id === undefined ? null : Number(charge.listing_id),
          request_id: charge.request_id === null || charge.request_id === undefined ? null : Number(charge.request_id),
        },
      },
    };
  }

  /**
   * Payout lifecycle. `initiated` moves pending → in_transit, `success` → paid,
   * `failed` → reversed; each outcome has its own stable event id, so replaying the
   * same one is a dedupe no-op while the next step is still processed.
   */
  payoutEvent({ payout, stage = 'success' }) {
    const id = Number(payout.id);
    const typeMap = { initiated: 'transfer.initiate', success: 'transfer.success', failed: 'transfer.failed', reversed: 'transfer.reversed' };
    const statusMap = { initiated: 'ONGOING', success: 'SUCCESS', failed: 'FAILED', reversed: 'FAILED' };
    const type = typeMap[stage] || typeMap.success;
    const reference = `TRF_STUB_${id}`;
    return {
      event: type,
      data: {
        id: 600000 + id,
        domain: 'test',
        type: 'nuban',
        source: 'balance',
        amount: Money.centsOf(payout.amount_zar),
        currency: String(this.config.currency || 'ZAR').toUpperCase(),
        status: statusMap[stage] || 'SUCCESS',
        reference,
        transfer_code: reference,
        timestamp: new Date().toISOString(),
        transfers: [{ id: 610000 + id, status: statusMap[stage] || 'SUCCESS', reference, transfer_code: reference, amount: Money.centsOf(payout.amount_zar) }],
        beneficiary: { id: 1, name: `AccoFinder payout ${id}`, account_number: '0000000000', bank_code: '000000000', currency: 'ZAR' },
        metadata: { payout_id: id },
      },
    };
  }

  /** `refund.processed` for a paid charge → charge.paid → charge.refunded (§5). */
  refundEvent({ charge, amountCents = null }) {
    const id = Number(charge.id);
    const cents = amountCents === null ? Money.centsOf(charge.amount_zar) : Money.round(Number(amountCents));
    return {
      event: 'refund.processed',
      data: {
        id: 500000 + id,
        domain: 'test',
        status: 'success',
        refund_status: 'SUCCESS',
        transaction: StubGateway.chargeTransactionId(id),
        amount: cents,
        currency: String(this.config.currency || 'ZAR').toUpperCase(),
        reference: `RFD_STUB_${id}`,
        reason: 'approved',
        created_at: new Date().toISOString(),
        metadata: { charge_id: id },
      },
    };
  }

  /** A failed renewal invoice → subscription active → past_due (§5). */
  invoiceFailedEvent({ subscription, reason = 'card declined (stub)' }) {
    const id = Number(subscription.id);
    return {
      event: 'invoice.payment_failed',
      data: {
        id: 400000 + id,
        domain: 'test',
        status: 'pending',
        reason,
        next_bill_date: new Date(Date.now() + 86400000).toISOString(),
        subscription: { id: `SUB_STUB_${id}`, plan: { plan_code: subscription.plan_code || 'landlord_pro' } },
        metadata: { subscription_id: id },
      },
    };
  }

  /** A successful renewal → past_due → active (§5 "renews via webhook"). */
  subscriptionRenewEvent({ subscription, planCode = null }) {
    const id = Number(subscription.id);
    return {
      event: 'subscription.renew',
      data: {
        id: 300000 + id,
        domain: 'test',
        status: 'active',
        next_bill_date: SubscriptionNextDateLike.idFor(this.config).toISOString(),
        subscription: { id: `SUB_STUB_${id}`, plan: { plan_code: planCode || subscription.plan_code || 'landlord_pro' } },
        metadata: { subscription_id: id },
      },
    };
  }

  async availability() {
    return {
      name: this.name,
      live: false,
      reachable: true,
      detail: 'StubGateway — simulated checkout feeding the real webhook path (dev only)',
    };
  }

  // -------------------------------------------------------------------- ids

  static chargeReference(chargeId, salt = 'STUB') {
    return `CFSTUB${chargeId}${String(salt).slice(0, 8).toUpperCase()}`;
  }

  static chargeTransactionId(chargeId) {
    return 700000 + Number(chargeId);
  }

  /** Stable, non-reversible short hash — stub ids must not look like real PANs/keys. */
  static digest(value) {
    return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
  }
}

/** Tiny helper so a renewal date reads as "one month out" without importing the model. */
class SubscriptionNextDateLike {
  static idFor(config) {
    const d = new Date();
    d.setMonth(d.getMonth() + 1);
    return d;
  }
}

module.exports = { StubGateway };
