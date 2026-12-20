'use strict';
const crypto = require('crypto');
const { GatewayAdapter } = require('./GatewayAdapter');
const { HttpClient } = require('../core/HttpClient');
const { CircuitBreaker } = require('../core/CircuitBreaker');
const { Money } = require('../core/Money');

/**
 * PaystackAdapter — the real gateway (ARCHITECTURE §4: ZAR, saved cards, subscriptions,
 * bank transfers). Plain REST over fetch with `Authorization: Bearer <CF_PAYSTACK_SECRET_KEY>`;
 * no SDK, same reason services/web gives for not shipping one.
 *
 * Amounts: Paystack wants the smallest unit, so ZAR R199.00 is `19900` — exactly the
 * integer cents Money works in.
 *
 * Idempotency of OUTBOUND calls: every initiate/reverse call carries OUR reference
 * (`CFPL<id><salt>`), so the single jittered retry HttpClient may make can never
 * create a second payment. Webhook-side idempotency is gateway_event's unique key.
 *
 * Timeouts/breaker: gateway calls are the one peer allowed a longer timeout than the
 * 2 s request-path budget (CF_GATEWAY_TIMEOUT_MS, default 6 s) because a card
 * authorisation is not a page render — but the breaker is the same shape, and a
 * tripped gateway must still leave the charge row `pending` and the checkout retryable
 * (ARCHITECTURE §9.1 rule 3).
 */
class PaystackAdapter extends GatewayAdapter {
  constructor({ config, logger, fetchImpl } = {}) {
    super({ config, logger });
    if (!config.paystackSecretKey) {
      throw new Error('PaystackAdapter needs CF_PAYSTACK_SECRET_KEY');
    }
    this.fetchImpl = fetchImpl || ((url, init) => fetch(url, init));
    this.breaker = new CircuitBreaker({
      name: 'paystack',
      threshold: config.gatewayBreakerThreshold || 3,
      openMs: config.gatewayBreakerMs || 20000,
      logger,
    });
    this.http = new HttpClient({
      baseUrl: config.paystackApi,
      name: 'paystack',
      timeoutMs: config.gatewayTimeoutMs || 6000,
      logger,
      breaker: this.breaker,
      defaultHeaders: { authorization: `Bearer ${config.paystackSecretKey}` },
    });
    this.currency = String(config.currency || 'ZAR').toUpperCase();
    this.callbackUrl = `${config.paystackBase}/pay/return`;
    this.webhookUrl = `${config.paystackBase}/api/webhooks/paystack`;
  }

  get name() { return 'paystack'; }

  get isLive() { return true; }

  // ------------------------------------------------------------------ endpoints

  /** POST /customer — one Paystack customer per platform user, cached in payments.payer. */
  async ensureCustomer({ email, first_name: firstName = '', phone = '', metadata = {} }) {
    const body = { email, first_name: firstName };
    if (phone) body.phone = phone;
    if (Object.keys(metadata).length) body.metadata = metadata;
    const data = await this.#call('POST', '/customer', body, 'create customer');
    return { customer_ref: data && (data.customer_code || data.email_code) || null, raw: data || {} };
  }

  /**
   * POST /transaction/initialize → an authorization_url we hand to the payer.
   * `authCode` (from payer.default_auth_id) turns this into a saved-card charge.
   */
  async initiateCharge({ charge, amountCents, email, reference, metadata = {}, planCode = null, authCode = null }) {
    const body = {
      email,
      amount: Money.round(Number(amountCents) || 0),
      currency: this.currency,
      reference,
      callback_url: this.callbackUrl,
      metadata: { ...metadata, charge_id: Number(charge && charge.id) || null, kind: charge && charge.kind },
    };
    if (authCode) body.authorization_code = authCode;
    if (planCode) body.plan = planCode;
    const data = await this.#call('POST', '/transaction/initialize', body, 'initialize charge');
    return {
      checkout_url: (data && data.authorization_url) || null,
      reference: (data && data.reference) || reference,
      customer_ref: data && data.customer && data.customer.customer_code ? data.customer.customer_code : null,
      access_code: (data && data.access_code) || null,
      raw: PaystackAdapter.sanitise(data),
    };
  }

  /** GET /transaction/verify/:reference — reconciliation of a charge we are unsure about. */
  async verifyTransaction({ reference }) {
    const data = await this.#call('GET', `/transaction/verify/${encodeURIComponent(String(reference))}`, null, 'verify transaction');
    return {
      reference: (data && data.reference) || String(reference),
      status: PaystackAdapter.mapTransactionStatus(data && data.status),
      amount_cents: Number(data && data.amount) || 0,
      raw: PaystackAdapter.sanitise(data),
    };
  }

  /**
   * POST /transferrecipient (if no code given) then POST /transfer.
   * Live payouts additionally need the account's transfer capability + an activated
   * transfer PIN on Paystack's side; when that is refused we surface the error and the
   * payout row stays `pending`, which is the whole point of the state machine.
   */
  async initiatePayout({ payout, amountCents, reference, bank = {} }) {
    if (!amountCents || Number(amountCents) <= 0) {
      throw new Error('initiatePayout needs a positive amount');
    }
    let destination = bank.recipient_code || null;
    if (!destination) {
      if (!bank.account_number || !bank.bank_code) {
        const err = new Error('Paystack payout needs bank details (account_number + bank_code) or a recipient_code');
        err.code = 'bank_details_required';
        throw err;
      }
      const recipient = await this.#call('POST', '/transferrecipient', {
        type: 'nuban',
        name: bank.account_name || `AccoFinder payout ${payout ? payout.user_id : ''}`.trim(),
        account_number: String(bank.account_number),
        bank_code: String(bank.bank_code),
        currency: this.currency,
      }, 'create transfer recipient');
      destination = recipient && (recipient.recipient_code || recipient.data && recipient.data.recipient_code);
    }
    const data = await this.#call('POST', '/transfer', {
      source: 'bank',
      amount: Money.round(Number(amountCents) || 0),
      currency: this.currency,
      destination,
      reference,
      purpose: 'AccoFinder payout',
    }, 'initiate transfer');
    return {
      transfer_ref: (data && (data.transfer_code || data.reference)) || reference,
      bank_ref: destination || null,
      raw: PaystackAdapter.sanitise(data),
    };
  }

  /** POST /refund — asks Paystack for the money back; `charge` only moves on the webhook. */
  async refundCharge({ charge, amountCents, reference, reason = '' }) {
    const transactionId = charge && (charge.gateway_txn_id || charge.gateway_ref);
    if (!transactionId) {
      const err = new Error('cannot refund a charge that has no gateway transaction');
      err.code = 'no_gateway_transaction';
      throw err;
    }
    const body = { transaction: transactionId };
    if (amountCents) body.amount = Money.round(Number(amountCents));
    if (reason) body.remarks = String(reason).slice(0, 200);
    const data = await this.#call('POST', '/refund', body, 'create refund');
    return {
      refund_ref: (data && (data.id ? `refund-${data.id}` : null)) || reference || null,
      status: (data && data.refund_status) || 'pending',
      raw: PaystackAdapter.sanitise(data),
    };
  }

  // ----------------------------------------------------------------- webhooks

  /**
   * CONTRACTS §4: "signature-verified". Paystack signs each delivery with
   * HMAC-SHA512(secret, raw body) in `X-Paystack-Signature`; the secret is the
   * integration's webhook secret (CF_PAYSTACK_WEBHOOK_SECRET, falling back to the
   * secret key). Compared with the raw bytes, before any JSON parsing.
   */
  verifyWebhook({ rawBody, signature }) {
    const secret = this.config.paystackWebhookSecret;
    if (!secret) return { valid: false, reason: 'no webhook secret configured (set CF_PAYSTACK_WEBHOOK_SECRET)' };
    if (!signature) return { valid: false, reason: 'missing X-Paystack-Signature' };
    const digest = crypto
      .createHmac('sha512', String(secret))
      .update(Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8'))
      .digest('hex');
    const a = Buffer.from(digest, 'utf8');
    const b = Buffer.from(String(signature).trim(), 'utf8');
    if (a.length !== b.length) return { valid: false, reason: 'signature length mismatch' };
    if (!crypto.timingSafeEqual(a, b)) return { valid: false, reason: 'signature mismatch' };
    return { valid: true, reason: 'hmac-sha512 ok' };
  }

  /** {event:'charge.success', data:{…}} → our internal envelope (see GatewayAdapter). */
  normalizeEvent(body) {
    const data = (body && body.data) || {};
    const type = String((body && body.event) || (data && data.event) || 'unknown');
    const objectId = data.id !== undefined && data.id !== null
      ? String(data.id)
      : String(data.reference || data.transfers?.[0]?.id || 'noid');
    return {
      source: 'paystack',
      // UNIQUE(source,event_id) is the idempotency key, and one object can legitimately
      // raise several event types (charge.success then refund.processed), so the event
      // id is "type:object-id" — stable for a redelivery, distinct across a lifecycle.
      event_id: `${type}:${objectId}`,
      type,
      occurred_at: PaystackAdapter.eventDate(data),
      data,
    };
  }

  static eventDate(data) {
    for (const key of ['paid_at', 'transaction_date', 'create_time', 'createdAt', 'timestamp']) {
      const value = data && data[key];
      if (!value) continue;
      const d = new Date(typeof value === 'number' && value < 1e11 ? value * 1000 : value);
      if (!Number.isNaN(d.getTime())) return d;
    }
    return null;
  }

  static mapTransactionStatus(status) {
    const s = String(status || '').toLowerCase();
    if (s === 'success' || s === 'paid') return 'paid';
    if (s === 'failed' || s === 'abandoned' || s === 'reversed') return 'failed';
    return 'pending';
  }

  /**
   * What we store in charge.receipt.gateway. Card data never lands here: the last four
   * digits and the brand are the only PAN-derived fields Paystack itself returns, and
   * the authorization code is kept (that IS the saved card) but nothing else from
   * `authorization` survives.
   *
   * `ip_address` is dropped deliberately, though Paystack returns it. It is the payer's
   * position on the network, it is retained for as long as the receipt is, and no line of
   * this codebase reads it — nothing in the dispute, reconciliation or refund path asks the
   * question an IP would answer. Paystack keeps it on their side for the same dispute a
   * chargeback would raise, so the copy here buys a liability and no capability. Existing
   * rows are untouched; only new receipts stop carrying it.
   */
  static sanitise(data) {
    if (!data || typeof data !== 'object') return {};
    const out = {};
    for (const key of ['id', 'domain', 'status', 'message', 'reference', 'amount', 'currency',
      'channel', 'metadata', 'paid_at', 'created_at', 'transferred_at',
      'authorization_url', 'access_code', 'gateway', 'settlement_expiry_date', 'plan',
      'interval', 'next_bill_date', 'reason', 'refund_status', 'last_process_at']) {
      if (data[key] !== undefined) out[key] = data[key];
    }
    if (data.customer && typeof data.customer === 'object') {
      out.customer = {
        id: data.customer.id,
        first_name: data.customer.first_name,
        last_name: data.customer.last_name,
        email: data.customer.email,
        customer_code: data.customer.customer_code || data.customer.code,
      };
    }
    if (data.authorization && typeof data.authorization === 'object') {
      out.authorization = {
        authorization_code: data.authorization.authorization_code,
        last4: data.authorization.last4,
        brand: data.authorization.brand,
        channel: data.authorization.channel,
        transactor: data.authorization.transactor,
      };
    }
    if (data.transfers && Array.isArray(data.transfers)) {
      out.transfers = data.transfers.slice(-3).map((t) => ({
        id: t.id, status: t.status, reference: t.reference, transfer_code: t.transfer_code, amount: t.amount,
      }));
    }
    return out;
  }

  // -------------------------------------------------------------------- http

  async #call(method, path, body, what) {
    const opts = {};
    if (body) opts.json = body;
    const res = await this.http.request(method, path, opts);
    const payload = res.body || {};
    if (!res.ok || payload.status === false) {
      const message = PaystackAdapter.errorMessage(payload, res.status);
      if (this.logger) this.logger.error(`paystack ${what} failed: ${message}`);
      const err = new Error(`paystack could not ${what}: ${message}`);
      err.code = PaystackAdapter.errorCode(payload, res.status);
      err.status = res.status;
      throw err;
    }
    if (this.logger) this.logger.debug(`paystack ${what} ok`);
    return payload.data !== undefined ? payload.data : payload;
  }

  static errorMessage(payload, status) {
    if (payload && typeof payload === 'object') {
      if (payload.message) return String(payload.message);
      if (payload.error) return String(typeof payload.error === 'object' ? JSON.stringify(payload.error) : payload.error);
    }
    return `HTTP ${status}`;
  }

  static errorCode(payload, status) {
    const message = PaystackAdapter.errorMessage(payload, status).toLowerCase();
    if (/transfer|payout|capability|pin/.test(message)) return 'payout_not_enabled';
    if (/bank/.test(message)) return 'bank_details_required';
    if (status === 401 || status === 403) return 'gateway_unauthorised';
    if (status >= 500) return 'gateway_error';
    return 'gateway_rejected';
  }

  async availability() {
    return {
      name: this.name,
      live: this.isLive,
      reachable: this.breaker.available,
      has_key: !!this.config.paystackSecretKey,
      currency: this.currency,
      webhook_url: this.webhookUrl,
      breaker: this.breaker.stateJson(),
      detail: this.breaker.lastProblem || null,
    };
  }
}

module.exports = { PaystackAdapter };
