'use strict';
const { Config } = require('./core/Config');
const { Logger } = require('./core/Logger');
const { Db } = require('./core/Db');
const { IdentityClient } = require('./core/IdentityClient');
const { NotifyClient } = require('./core/NotifyClient');
const { BillingAuth } = require('./core/BillingAuth');
const { InternalAuth } = require('./core/InternalAuth');
const { App } = require('./core/App');
const { Router } = require('./core/Router');

const { GatewayAdapter } = require('./gateways/GatewayAdapter');
const { MandateAdapter } = require('./gateways/MandateAdapter');

const { ChargeRepo } = require('./repositories/ChargeRepo');
const { PayoutRepo } = require('./repositories/PayoutRepo');
const { SubscriptionRepo } = require('./repositories/SubscriptionRepo');
const { PlanRepo } = require('./repositories/PlanRepo');
const { PayerRepo } = require('./repositories/PayerRepo');
const { LedgerRepo } = require('./repositories/LedgerRepo');
const { EventRepo } = require('./repositories/EventRepo');
const { LeaseRepo } = require('./repositories/LeaseRepo');
const { BillRepo } = require('./repositories/BillRepo');
const { AllocationRepo } = require('./repositories/AllocationRepo');
const { MandateRepo } = require('./repositories/MandateRepo');
const { CollectionRepo } = require('./repositories/CollectionRepo');

const { ChargeService } = require('./services/ChargeService');
const { PayoutService } = require('./services/PayoutService');
const { SubscriptionService } = require('./services/SubscriptionService');
const { WebhookService } = require('./services/WebhookService');
const { BillingService } = require('./services/BillingService');
const { UsageService } = require('./services/UsageService');
const { AllocationService } = require('./services/AllocationService');
const { RentService } = require('./services/RentService');

const { SessionController } = require('./controllers/SessionController');
const { BillingController } = require('./controllers/BillingController');
const { CheckoutController } = require('./controllers/CheckoutController');
const { WebhookController } = require('./controllers/WebhookController');
const { InternalController } = require('./controllers/InternalController');
const { RentController } = require('./controllers/RentController');
const { EventController } = require('./controllers/EventController');

/**
 * PaymentsEngine — composition root for services/payments
 * (http://pay.accofinder.test, port 3500), the one service that touches money.
 *
 * Layering, top to bottom: Router → Controllers → Services → Repositories → Db, with the
 * gateway behind GatewayAdapter and identity resolved over HTTP through IdentityClient
 * instead of the `account` schema. This file only wires objects together: no business
 * rules, no SQL, no money maths.
 *
 * The three seams worth reading in the wiring:
 *   • `WebhookService` is the only component given the state-machine write path; every
 *     other service is handed repositories that can create rows but not change a status.
 *   • `UsageService` is the only thing that talks to notify, and notify being down makes
 *     it create nothing rather than bill half a month.
 *   • `RentService` is given a mandate provider only if the environment named one
 *     (Config.resolveMandateProvider). With none wired it still bills, but `collect='mandate'`
 *     is refused and the collection pass returns a reason instead of scheduling nothing —
 *     a debit order is the one thing here that must never be switched on by falling through
 *     a default.
 */
class PaymentsEngine {
  constructor(overrides = {}) {
    this.config = overrides.config || new Config();
    this.logger = overrides.logger || new Logger(this.config.serviceName);

    this.db = new Db(this.config, this.logger);
    // Identity is a peer service over HTTP; it can be stood in for the way the gateway can, so a script
    // can drive these routes with the account service not listening (CONTRACTS §1 — we never read their
    // schema from here, the stand-in reads it in the test process).
    this.identity = overrides.identity || new IdentityClient({ config: this.config, logger: this.logger });
    this.notify = new NotifyClient({ config: this.config, logger: this.logger });

    // Which adapter runs is decided once, from the keys that exist (Config.resolveGateway).
    this.gateway = overrides.gateway || GatewayAdapter.create({ config: this.config, logger: this.logger });
    // The second money rail, decided the same way but with a third answer: `null` means direct debit is
    // switched off, and it is off unless CF_DEBICHECK_PROVIDER says otherwise (Config.resolveGateway has a
    // stub fallback for dev; a mandate must not, because a fake debit order looks exactly like a real one
    // in the bank statement a guest gets).
    this.mandateGateway = overrides.mandateGateway === undefined
      ? MandateAdapter.create({ config: this.config, logger: this.logger })
      : overrides.mandateGateway;

    this.repos = {
      charges: new ChargeRepo(this.db),
      payouts: new PayoutRepo(this.db),
      subscriptions: new SubscriptionRepo(this.db),
      plans: new PlanRepo(this.db),
      payers: new PayerRepo(this.db),
      ledger: new LedgerRepo(this.db),
      events: new EventRepo(this.db),
      // The obligation rail: what a stay owes (lease → lease_line → bill → bill_item) and how it is
      // collected (mandate → mandate_collection, settled by payment_allocation).
      leases: new LeaseRepo(this.db),
      bills: new BillRepo(this.db),
      allocations: new AllocationRepo(this.db),
      mandates: new MandateRepo(this.db),
      collections: new CollectionRepo(this.db),
    };

    // Dependency order matters: subscriptions/webhook/billing/usage/rent receive the charge and
    // subscription *services*, so those must exist before their constructors run.
    this.services = {};

    this.services.charges = new ChargeService({
      db: this.db,
      config: this.config,
      logger: this.logger,
      gateway: this.gateway,
      charges: this.repos.charges,
      ledger: this.repos.ledger,
      payers: this.repos.payers,
      identity: this.identity,
      plans: this.repos.plans,
    });

    // The money → obligation direction: a paid rent charge is settled onto a bill's lines here, and only
    // WebhookService calls it, with the delivery's own transaction — which is why it is a service and not a
    // repository method that any caller could reach.
    this.services.allocator = new AllocationService({
      db: this.db,
      bills: this.repos.bills,
      allocations: this.repos.allocations,
      ledger: this.repos.ledger,
      logger: this.logger,
    });

    // The obligation rail. It is handed `chargeSvc` to raise money and `mandateGateway` (possibly null) to
    // collect it; it is not handed the state machine, so it can never mark its own charge paid.
    //
    // `notify` is the rail's voice (§54): a bill, a granted consent, a cancelled one. It is the same client
    // the webhook uses, because the guest's receipt and the host's settlement notice have to come from one
    // place with one breaker and one idea of what our public URL is — and the settlement notice in particular
    // is sent by WebhookService, not here, because that is where the transaction that made it true commits.
    this.services.rent = new RentService({
      db: this.db,
      config: this.config,
      logger: this.logger,
      leases: this.repos.leases,
      bills: this.repos.bills,
      mandates: this.repos.mandates,
      collections: this.repos.collections,
      allocations: this.repos.allocations,
      allocator: this.services.allocator,
      chargeSvc: this.services.charges,
      charges: this.repos.charges,
      ledger: this.repos.ledger,
      mandateGateway: this.mandateGateway,
      notify: this.notify,
    });

    this.services.payouts = new PayoutService({
      db: this.db,
      config: this.config,
      logger: this.logger,
      gateway: this.gateway,
      payouts: this.repos.payouts,
      ledger: this.repos.ledger,
      identity: this.identity,
    });

    this.services.subscriptions = new SubscriptionService({
      db: this.db,
      config: this.config,
      logger: this.logger,
      subscriptions: this.repos.subscriptions,
      plans: this.repos.plans,
      ledger: this.repos.ledger,
      charges: this.services.charges,
    });

    this.services.webhook = new WebhookService({
      db: this.db,
      config: this.config,
      logger: this.logger,
      gateway: this.gateway,
      charges: this.repos.charges,
      payouts: this.repos.payouts,
      subscriptions: this.repos.subscriptions,
      ledger: this.repos.ledger,
      subscriptionsSvc: this.services.subscriptions,
      payoutSvc: this.services.payouts,
      notify: this.notify,
      rent: this.services.rent,
    });

    this.services.billing = new BillingService({
      db: this.db,
      config: this.config,
      logger: this.logger,
      identity: this.identity,
      charges: this.repos.charges,
      payouts: this.repos.payouts,
      subscriptions: this.repos.subscriptions,
      payers: this.repos.payers,
      plans: this.repos.plans,
      ledger: this.repos.ledger,
      chargeSvc: this.services.charges,
      subscriptionSvc: this.services.subscriptions,
      gateway: this.gateway,
      // The rent block on the billing page comes from the same RentService the internal API uses — the
      // browser reads obligations through it, never around it.
      rent: this.services.rent,
    });

    this.services.usage = new UsageService({
      db: this.db,
      config: this.config,
      logger: this.logger,
      notify: this.notify,
      chargeSvc: this.services.charges,
      ledger: this.repos.ledger,
    });

    this.auth = new BillingAuth({ config: this.config, identity: this.identity, logger: this.logger });
    // §8 machine callers, plus the stub's simulated-delivery door.
    this.internalAuth = new InternalAuth({ config: this.config, logger: this.logger });

    this.controllers = {
      session: new SessionController({
        config: this.config,
        logger: this.logger,
        identity: this.identity,
        auth: this.auth,
        db: this.db,
        gateway: this.gateway,
        notify: this.notify,
        ledger: this.repos.ledger,
        events: this.repos.events,
      }),
      billing: new BillingController({
        config: this.config,
        logger: this.logger,
        billing: this.services.billing,
        charges: this.services.charges,
        payouts: this.services.payouts,
        subscriptions: this.services.subscriptions,
        rent: this.services.rent,
      }),
      checkout: new CheckoutController({
        config: this.config,
        logger: this.logger,
        gateway: this.gateway,
        billing: this.services.billing,
        charges: this.services.charges,
        webhook: this.services.webhook,
        identity: this.identity,
      }),
      webhook: new WebhookController({
        config: this.config,
        logger: this.logger,
        webhook: this.services.webhook,
      }),
      internal: new InternalController({
        config: this.config,
        logger: this.logger,
        identity: this.identity,
        charges: this.services.charges,
        payouts: this.services.payouts,
        subscriptions: this.services.subscriptions,
        billing: this.services.billing,
        usage: this.services.usage,
        ledger: this.repos.ledger,
      }),
      // The obligation rail has its own controller: leases, bills, debit orders and the two daily
      // passes. InternalController stays what its header says — create money, never move it.
      rent: new RentController({
        config: this.config,
        logger: this.logger,
        rent: this.services.rent,
      }),
      events: new EventController({
        config: this.config,
        logger: this.logger,
        events: this.repos.events,
      }),
    };

    this.app = new App({ config: this.config, logger: this.logger, auth: this.auth });
    this.router = new Router({
      app: this.app,
      auth: this.auth,
      internal: this.internalAuth,
      config: this.config,
      controllers: this.controllers,
      gateway: this.gateway,
      // So a refused member is written down next to the refused vendor call it would have made.
      logger: this.logger,
    });
  }

  async start() {
    process.on('unhandledRejection', (reason) => {
      this.logger.error(`unhandled rejection: ${reason && reason.stack ? reason.stack : reason}`);
    });
    process.on('uncaughtException', (err) => {
      this.logger.error(`uncaught exception: ${err && err.stack ? err.stack : err.message}`);
    });
    await this.db.ping();
    this.router.register();
    this.server = await this.app.listen();
    this.onSignal();
    this.logger.info(`money doctrine: only webhooks move state · fee ${this.config.platformFeePct}% · outbox ${this.config.outboxTable} · debit-order rail ${this.mandateGateway ? this.mandateGateway.name : 'off'}`);
    return this.server;
  }

  onSignal() {
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, async () => {
        this.logger.info(`${signal} — shutting down`);
        await this.stop();
        process.exit(0);
      });
    }
  }

  async stop() {
    if (this.server) await this.app.close();
    await this.db.close();
  }
}

if (require.main === module) {
  const engine = new PaymentsEngine();
  engine.start().catch((err) => {
    process.stderr.write(`[payments] FATAL ${err.stack || err.message}\n`);
    process.exit(1);
  });
}

module.exports = { PaymentsEngine };
