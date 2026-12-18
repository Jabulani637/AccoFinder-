'use strict';
const { GatewayAdapter } = require('./GatewayAdapter');

/**
 * UnconfiguredGateway — what a deployment gets when it has no payment gateway and has not
 * asked for the local stand-in.
 *
 * Before this class existed, "no keys" fell through to StubGateway, which is a development
 * tool: its checkout page takes a payer's click and turns it into a `charge.success` event
 * that writes the ledger exactly as a real delivery would. On a host that is serving members
 * that is not a fallback, it is a way to mark rent paid without paying it.
 *
 * So this adapter does nothing, on purpose. Every money call rejects with one named cause, and
 * ChargeService.initiate() already turns a rejection into `{ok:false, code}` and leaves the
 * charge row `pending` — the same shape a gateway outage produces, so nothing is half-written
 * and the bill stays retryable.
 *
 * The pill on the billing page and `/api/health` report `unconfigured`, which is the truth an
 * operator needs: money cannot move here until CF_PAYSTACK_SECRET_KEY is set.
 */
class UnconfiguredGateway extends GatewayAdapter {
  get name() { return 'unconfigured'; }

  /** Nothing through here can move money — that is the whole point of the class. */
  get isLive() { return false; }

  /** @returns {Error} one cause, named: this environment has no gateway keys. */
  refused() {
    const err = new Error('No payment gateway is configured: set CF_PAYSTACK_SECRET_KEY (and CF_PAYSTACK_WEBHOOK_SECRET) on this app');
    err.code = 'gateway_not_configured';
    return err;
  }

  async ensureCustomer() { throw this.refused(); }

  async initiateCharge() { throw this.refused(); }

  async initiatePayout() { throw this.refused(); }

  async refundCharge() { throw this.refused(); }

  async verifyTransaction() { throw this.refused(); }

  /**
   * A delivery cannot be authentic when there is no gateway to authenticate it, so nothing
   * this route could receive is allowed to reach the state machine. The route itself is not
   * mounted unless an adapter is active; this is the second lock.
   */
  verifyWebhook() {
    return { valid: false, reason: 'no payment gateway is configured for this deployment' };
  }

  normalizeEvent() { throw this.refused(); }

  async availability() {
    return {
      name: this.name,
      live: false,
      reachable: false,
      detail: 'No payment gateway is configured, so payments cannot be taken, refunded or paid out.',
    };
  }
}

module.exports = { UnconfiguredGateway };
