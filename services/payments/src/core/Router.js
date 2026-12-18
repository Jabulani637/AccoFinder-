'use strict';

const { RequestBudget } = require('./RequestBudget');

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
 *   money:       POST /api/mine/checkout, /api/mine/subscription,
 *                POST /api/mine/rent/pay                              → + a per-member
 *                allowance per minute, refused with 429 + Retry-After
 *   staff:       /api/charges/:id/refund, POST /api/plans/:code        → staff/admin only
 *   machines:    /internal/…, /api/events, /api/webhooks/stub          → X-Internal-Token
 *
 * `/api/webhooks/stub` is mounted only while StubGateway is the active adapter, so the
 * simulated-delivery door simply does not exist in a deployment that has Paystack keys.
 * `/internal/mandates/:id/grant` is mounted only while the debit-order rail is the stub, for the same
 * reason in a more serious form: a door that marks a mandate authorised is a door to a real debit.
 */
class Router {
  constructor({ app, auth, internal, config, controllers, gateway, budget = null, logger = null }) {
    this.app = app;
    this.auth = auth;
    this.internal = internal;
    this.config = config;
    this.gateway = gateway;
    this.c = controllers;
    this.http = app.expressApp;
    /**
     * One allowance for the doors that dial a gateway. Built here rather than at the composition
     * root so every existing `new Router({...})` keeps working, and so the routes and their limit
     * stay on the same page — a guard registered three files away is a guard someone removes.
     */
    this.budget = budget || new RequestBudget({
      requests: config.int('CF_CHECKOUT_BUDGET_PER_MIN', 10),
      windowMs: 60000,
      logger,
    });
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

  /**
   * A write that dials a gateway, so it carries a member's per-minute allowance as well.
   *
   * The budget runs last: it keys on `req.userId`, which only exists once the cookie guard has
   * accepted the session, and refusing an anonymous request with 429 would tell a scraper they
   * had hit a wall rather than telling them to sign in.
   *
   * Deliberately absent from the mandate *cancellation* and from `/api/mine/default-card`: a
   * member ending their own debit authority is the safety valve on this page, and a valve that
   * has to wait for a window is not a valve.
   */
  moneyGuard() {
    return [...this.writeGuard(), this.budget.middleware()];
  }

  staffWriteGuard() {
    return [this.app.xhrOnly(), ...this.staffGuard()];
  }

  /** CONTRACTS §8: service-to-service routes — shared secret, no cookie, no CSRF header. */
  internalGuard() {
    return [Router.wrap(this.internal.require())];
  }

  register() {
    const { session, billing, checkout, webhook, internal, events, rent } = this.c;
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
    // The rent half on its own: a portal page that only wants "has my rent landed?" reads this instead of
    // the whole billing overview. Still only ever the caller's own obligations (RentService filters by id).
    this.http.get('/api/mine/rent', this.apiGuard(), h(billing.apiRent));

    this.http.post('/api/mine/checkout', this.moneyGuard(), h(billing.checkout));
    this.http.put('/api/mine/default-card', this.writeGuard(), h(billing.defaultCard));
    this.http.post('/api/mine/subscription', this.moneyGuard(), h(billing.subscription));
    // A guest names a PERIOD here, never an amount to charge themselves; the number comes off that bill's
    // own outstanding balance (RentService.payBill), and only that stay's resident can name it.
    this.http.post('/api/mine/rent/pay', this.moneyGuard(), h(billing.payRent));
    this.http.post('/api/mine/rent/mandate', this.writeGuard(), h(billing.rentMandate));
    // The same consent's other way out. It can end a debit order and nothing else — starting one needs the
    // bank's own approval, and granting one needs the provider's reference — so this is the least dangerous
    // write on the page: after it the guest is back to paying each period here, which was already possible.
    this.http.post('/api/mine/rent/mandate/cancel', this.writeGuard(), h(billing.cancelRentMandate));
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

    // --- the obligation rail: leases, bills, debit orders (CONTRACTS §8.4 too) --
    // Same rule as every other internal route — create obligations and money, never settle them. A bill
    // is written from the lease's own numbers, a pay request is capped at the bill's balance, and only a
    // webhook moves a charge or grants a mandate.
    this.http.post('/internal/leases', i(), h(rent.openLease));
    this.http.get('/internal/leases/:id(\\d+)', i(), h(rent.showLease));
    this.http.post('/internal/leases/:id(\\d+)/lines', i(), h(rent.addLine));
    this.http.post('/internal/leases/:id(\\d+)/lines/:line_id(\\d+)/close', i(), h(rent.closeLine));
    this.http.post('/internal/leases/:id(\\d+)/status', i(), h(rent.setStatus));
    this.http.post('/internal/leases/:id(\\d+)/collect', i(), h(rent.setCollect));

    this.http.post('/internal/rent/pass', i(), h(rent.billPass));
    this.http.post('/internal/rent/collections', i(), h(rent.collectionPass));
    this.http.get('/internal/rent/collections/batch', i(), h(rent.collectionBatch));
    this.http.get('/internal/rent/collections/awaiting', i(), h(rent.awaitingCollections));
    this.http.get('/internal/rent/host/:user_id(\\d+)', i(), h(rent.hostLedger));
    this.http.get('/internal/rent/guest/:user_id(\\d+)', i(), h(rent.guestPayables));

    this.http.get('/internal/bills/:id(\\d+)', i(), h(rent.showBill));
    this.http.get('/internal/bills/:id(\\d+)/payments', i(), h(rent.billPayments));
    this.http.post('/internal/bills/:id(\\d+)/pay', i(), h(rent.payBill));
    this.http.post('/internal/mandates', i(), h(rent.requestMandate));
    // Ending a debit order is mounted always, unlike the simulated grant below: a deployment with a real
    // provider is exactly the deployment where the bank gets to stop taking money. It moves the consent,
    // never the cash, and it has to name the reason it did so.
    this.http.post('/internal/mandates/:id(\\d+)/cancel', i(), h(rent.cancelMandate));

    // The simulated grant, mounted only while the debit-order rail is the stub — the same treatment
    // /api/webhooks/stub gets, and for the same reason: a deployment with a real provider must not have
    // a door that makes a mandate look authorised at the bank.
    //
    // The collection result door gets the same treatment, and for the same reason in reverse: a confirmed
    // debit is MONEY, and in production only the provider's authenticated webhook (§6, #47) may say that the
    // bank took it. Leaving a peer-writable version of that claim mounted against a live provider would let
    // anything holding the internal token settle a rent bill without the bank moving a cent.
    if (this.config.resolveMandateProvider() === 'stub') {
      this.http.post('/internal/mandates/:id(\\d+)/grant', i(), h(rent.stubGrant));
      this.http.post('/internal/collections/:id(\\d+)/result', i(), h(rent.collectionResult));
    }

    // --- outbox pull, CONTRACTS §3.4 (consumers keep their own after_id) ------
    this.http.get('/api/events/latest', i(), h(events.latest));
    this.http.get('/api/events', i(), h(events.tail));

    this.http.use(this.app.notFound());
    this.http.use(this.app.errorHandler());
    return this;
  }
}

module.exports = { Router };
