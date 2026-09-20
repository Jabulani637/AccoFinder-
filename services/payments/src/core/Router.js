'use strict';

/**
 * Router — the single place that maps URLs → controller methods and states the access
 * rule for every line (docs/CONTRACTS.md §4 services/payments + §8.4 + §8.6).
 *
 *   public:      /api/health, /healthz, /api/ready, /api/status
 *                POST /api/webhooks/paystack   (authenticated by the gateway's own HMAC,
 *                not by a cookie or a token — that is what "signature-verified" means)
 *   identity:    /api/me, /api/logout                     (any signed-in AccoFinder user)
 *   pages:       /, /invoices/:id, /pay/checkout/:id, /pay/return     → 302 to login
 *   browser JSON:/api/mine/…, /api/plans                             → 401/403 JSON
 *   writes:      POST/PUT on those + /pay/checkout/:id/simulate       → X-Requested-With
 *   staff:       /api/charges/:id/refund, POST /api/plans/:code        → staff/admin only
 *   machines:    /internal/…, /api/events, /api/webhooks/stub          → X-Internal-Token
 *
 * `/api/webhooks/stub` is mounted only while StubGateway is the active adapter, so the
 * simulated-delivery door simply does not exist in a deployment that has Paystack keys.
 */
class Router {
  constructor({ app, auth, internal, config, controllers, gateway }) {
    this.app = app;
    this.auth = auth;
    this.internal = internal;
    this.config = config;
    this.gateway = gateway;
    this.c = controllers;
    this.http = app.expressApp;
  }

  /** Express 4 does not await handlers: turn a rejected promise into next(err). */
  static wrap(fn) {
    return (req, res, next) => {
      try {
        const out = fn(req, res, next);
        if (out && typeof out.catch === 'function') out.catch(next);
      } catch (err) {
        next(err);
      }
    };
  }

  pageGuard() {
    return [Router.wrap(this.auth.requireBillingPage())];
  }

  apiGuard() {
    return [Router.wrap(this.auth.requireBillingApi())];
  }

  staffGuard() {
    return [Router.wrap(this.auth.requireStaffApi())];
  }

  writeGuard() {
    return [this.app.xhrOnly(), ...this.apiGuard()];
  }

  staffWriteGuard() {
    return [this.app.xhrOnly(), ...this.staffGuard()];
  }

  /** CONTRACTS §8: service-to-service routes — shared secret, no cookie, no CSRF header. */
  internalGuard() {
    return [Router.wrap(this.internal.require())];
  }

  register() {
    const { session, billing, checkout, webhook, internal, events } = this.c;
    const h = Router.wrap;
    const i = () => this.internalGuard();

    // --- ops + navbar endpoints every AccoFinder service exposes ---------------
    this.http.get('/api/health', h(session.health));
    this.http.get('/healthz', h(session.health));
    this.http.get('/api/ready', h(session.ready));
    this.http.get('/api/status', h(session.status));
    this.http.get('/api/me', this.auth.optionalIdentity(), h(session.me));
    this.http.post('/api/logout', h(session.logout));
    this.http.get('/favicon.ico', (req, res) => res.status(204).end());

    // --- the gateway's webhook door (CONTRACTS §4, §5: this drives ALL state) --
    this.http.post('/api/webhooks/paystack', h(webhook.paystack));
    if (this.config.stubGatewayActive()) {
      this.http.post('/api/webhooks/stub', i(), h(webhook.stub));
    }

    // --- billing pages (cookie) ----------------------------------------------
    this.http.get('/', this.pageGuard(), h(billing.index));
    this.http.get('/invoices/:id(\\d+)', this.pageGuard(), h(billing.receiptPage));
    this.http.get('/pay/checkout/:id(\\d+)', this.pageGuard(), h(checkout.page));
    this.http.get('/pay/return', this.pageGuard(), h(checkout.returnPage));

    // --- billing JSON API (cookie; each role sees only its own money) --------
    this.http.get('/api/mine/billing', this.apiGuard(), h(billing.apiBilling));
    this.http.get('/api/mine/charges', this.apiGuard(), h(billing.apiCharges));
    this.http.get('/api/mine/payouts', this.apiGuard(), h(billing.apiPayouts));
    this.http.get('/api/mine/invoices/:id(\\d+)', this.apiGuard(), h(billing.apiReceipt));
    this.http.get('/api/plans', this.apiGuard(), h(billing.apiPlans));

    this.http.post('/api/mine/checkout', this.writeGuard(), h(billing.checkout));
    this.http.put('/api/mine/default-card', this.writeGuard(), h(billing.defaultCard));
    this.http.post('/api/mine/subscription', this.writeGuard(), h(billing.subscription));
    this.http.post('/pay/checkout/:id(\\d+)/simulate', this.writeGuard(), h(checkout.simulate));

    // --- staff/admin money controls (Phase 7.1) ------------------------------
    this.http.post('/api/charges/:id(\\d+)/refund', this.staffWriteGuard(), h(billing.refund));
    this.http.post('/api/plans/:code', this.staffWriteGuard(), h(billing.configurePlan));

    // --- internal domain API, CONTRACTS §8.4 ("create money, never move it") --
    this.http.post('/internal/charges', i(), h(internal.createCharge));
    this.http.get('/internal/charges', i(), h(internal.listCharges));
    this.http.get('/internal/charges/:id(\\d+)', i(), h(internal.showCharge));
    this.http.post('/internal/charges/:id(\\d+)/initiate', i(), h(internal.initiateCharge));

    this.http.post('/internal/payouts', i(), h(internal.createPayout));
    this.http.get('/internal/payouts', i(), h(internal.listPayouts));
    this.http.get('/internal/payouts/queue', i(), h(internal.payoutQueue));
    this.http.post('/internal/payouts/:id(\\d+)/initiate', i(), h(internal.initiatePayout));

    this.http.get('/internal/subscriptions', i(), h(internal.listSubscriptions));
    this.http.get('/internal/subscriptions/active', i(), h(internal.activeSubscription));
    this.http.post('/internal/subscriptions', i(), h(internal.billSubscription));
    this.http.get('/internal/entitlement/:user_id(\\d+)', i(), h(internal.entitlement));
    this.http.get('/internal/subscription/:user_id(\\d+)', i(), h(internal.entitlement));

    this.http.get('/internal/billing/:user_id(\\d+)', i(), h(internal.billingFor));
    this.http.get('/internal/plans', i(), h(internal.plans));
    this.http.post('/internal/usage/invoice', i(), h(internal.invoiceUsage));
    this.http.get('/internal/usage/preview', i(), h(internal.previewUsage));
    this.http.get('/internal/gateway-events', i(), h(internal.recentGatewayEvents));

    // --- outbox pull, CONTRACTS §3.4 (consumers keep their own after_id) ------
    this.http.get('/api/events/latest', i(), h(events.latest));
    this.http.get('/api/events', i(), h(events.tail));

    this.http.use(this.app.notFound());
    this.http.use(this.app.errorHandler());
    return this;
  }
}

module.exports = { Router };
