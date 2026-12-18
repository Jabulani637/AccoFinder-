'use strict';

/**
 * GatewayAdapter — the interface ARCHITECTURE §4 requires ("gateway = Paystack behind a
 * GatewayAdapter class so it can be swapped"). Everything the rest of the service may
 * ask a gateway, and nothing else:
 *
 *   ensureCustomer()      register/look up the payer
 *   initiateCharge()      money IN  → { checkout_url, reference }
 *   initiatePayout()      money OUT → { transfer_ref }
 *   refundCharge()        money BACK → { refund_ref }   (state still moves by webhook)
 *   verifyWebhook()       "did the gateway really send this body?"
 *   normalizeEvent()      gateway's shape → OUR shape { source, event_id, type, data }
 *   availability()        for /api/ready
 *
 * Three implementations: `PaystackAdapter` (real REST over fetch), `StubGateway`
 * (local dev: a simulated checkout page whose "Pay" button feeds the SAME webhook
 * handler a real delivery would) and `UnconfiguredGateway` (a host with no gateway at
 * all — every money call refuses). Which one runs is decided once, in `create()`, from
 * the keys that actually exist in the environment and whether this is a production app
 * — never from an `if (dev)` in a service or repository.
 *
 * Nothing in this file may touch the database, and nothing outside these classes may
 * build a gateway URL.
 */
class GatewayAdapter {
  /** @param {{config:Config, logger?:object}} deps */
  constructor({ config, logger } = {}) {
    if (new.target === GatewayAdapter) {
      throw new Error('GatewayAdapter is an interface — use PaystackAdapter or StubGateway');
    }
    this.config = config;
    this.logger = logger;
  }

  /** 'paystack' | 'stub' — stored as gateway_event.source and payments.payer.gateway. */
  get name() {
    throw new Error('GatewayAdapter.name must be implemented');
  }

  /** True when real money can move through this adapter. */
  get isLive() {
    return false;
  }

  /** @returns {Promise<{customer_ref:string, raw:object}>} */
  async ensureCustomer() { // eslint-disable-line no-unused-vars
    throw new Error(`${this.name}: ensureCustomer not implemented`);
  }

  /** @returns {Promise<{checkout_url:string, reference:string, customer_ref:?string, raw:object}>} */
  async initiateCharge() { // eslint-disable-line no-unused-vars
    throw new Error(`${this.name}: initiateCharge not implemented`);
  }

  /** @returns {Promise<{transfer_ref:string, bank_ref:?string, raw:object}>} */
  async initiatePayout() { // eslint-disable-line no-unused-vars
    throw new Error(`${this.name}: initiatePayout not implemented`);
  }

  /** @returns {Promise<{refund_ref:string, raw:object}>} */
  async refundCharge() { // eslint-disable-line no-unused-vars
    throw new Error(`${this.name}: refundCharge not implemented`);
  }

  /** @returns {Promise<{reference:string, status:string, raw:object}>} reconciliation */
  async verifyTransaction() { // eslint-disable-line no-unused-vars
    throw new Error(`${this.name}: verifyTransaction not implemented`);
  }

  /**
   * @param {{rawBody:Buffer|string, signature:string, secret?:string}} delivery
   * @returns {{valid:boolean, reason:string}}
   */
  verifyWebhook() { // eslint-disable-line no-unused-vars
    throw new Error(`${this.name}: verifyWebhook not implemented`);
  }

  /**
   * Gateway body → the one internal event shape WebhookService understands.
   * @returns {{source:string, event_id:string, type:string, occurred_at:?Date, data:object}}
   */
  normalizeEvent() {
    throw new Error(`${this.name}: normalizeEvent not implemented`);
  }

  /** For /api/ready and the billing page's status pill. */
  async availability() {
    return { name: this.name, live: this.isLive, reachable: true, detail: null };
  }

  /**
   * Composition-root helper: pick the adapter from the environment.
   * @param {{config:Config, logger?:object, fetchImpl?:Function}} deps
   * @returns {GatewayAdapter}
   */
  static create({ config, logger, fetchImpl } = {}) {
    const mode = config.resolveGateway();
    /* eslint-disable global-require */
    if (mode === 'paystack') {
      const { PaystackAdapter } = require('./PaystackAdapter');
      return new PaystackAdapter({ config, logger, fetchImpl });
    }
    if (mode === 'unconfigured') {
      const { UnconfiguredGateway } = require('./UnconfiguredGateway');
      return new UnconfiguredGateway({ config, logger });
    }
    const { StubGateway } = require('./StubGateway');
    return new StubGateway({ config, logger });
    /* eslint-enable global-require */
  }

  /** Reference prefix per kind, so a Paystack dashboard search reads like our ledger. */
  static referenceFor(kind, id, salt) {
    const map = {
      application_fee: 'AF', deposit: 'DP', holding_fee: 'HF', plan: 'PL', invoice: 'IV', usage: 'US',
      // 'RT' for a lease-bill settlement and 'BK' for a booking: a gateway dashboard searched by
      // reference has to read like the ledger it reconciles, and 'BF' already means something else in
      // the payments world.
      rent: 'RT', booking_fee: 'BK',
    };
    const tag = map[String(kind)] || 'CH';
    return `CF${tag}${id}${String(salt).slice(0, 8).toUpperCase()}`;
  }
}

module.exports = { GatewayAdapter };
