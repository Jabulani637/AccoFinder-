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

const { ChargeRepo } = require('./repositories/ChargeRepo');
const { PayoutRepo } = require('./repositories/PayoutRepo');
const { SubscriptionRepo } = require('./repositories/SubscriptionRepo');
const { PlanRepo } = require('./repositories/PlanRepo');
const { PayerRepo } = require('./repositories/PayerRepo');
const { LedgerRepo } = require('./repositories/LedgerRepo');
const { EventRepo } = require('./repositories/EventRepo');

const { ChargeService } = require('./services/ChargeService');
const { PayoutService } = require('./services/PayoutService');
const { SubscriptionService } = require('./services/SubscriptionService');
const { WebhookService } = require('./services/WebhookService');
const { BillingService } = require('./services/BillingService');
const { UsageService } = require('./services/UsageService');

const { SessionController } = require('./controllers/SessionController');
const { BillingController } = require('./controllers/BillingController');
const { CheckoutController } = require('./controllers/CheckoutController');
const { WebhookController } = require('./controllers/WebhookController');
const { InternalController } = require('./controllers/InternalController');
const { EventController } = require('./controllers/EventController');

/**
 * PaymentsEngine — composition root for services/payments
 * (http://pay.accofinder.localhost, port 3500), the one service that touches money.
 *
 * Layering, top to bottom: Router → Controllers → Services → Repositories → Db, with the
 * gateway behind GatewayAdapter and identity resolved over HTTP through IdentityClient
 * instead of the `account` schema. This file only wires objects together: no business
 * rules, no SQL, no money maths.
 *
 * The two seams worth reading in the wiring:
 *   • `WebhookService` is the only component given the state-machine write path; every
 *     other service is handed repositories that can create rows but not change a status.
 *   • `UsageService` is the only thing that talks to notify, and notify being down makes
 *     it create nothing rather than bill half a month.
 */
class PaymentsEngine {
  constructor(overrides = {}) {
    this.config = overrides.config || new Config();
    this.logger = overrides.logger || new Logger(this.config.serviceName);

    this.db = new Db(this.config, this.logger);
    this.identity = new IdentityClient({ config: this.config, logger: this.logger });
    this.notify = new NotifyClient({ config: this.config, logger: this.logger });

    // Which adapter runs is decided once, from the keys that exist (Config.resolveGateway).
    this.gateway = overrides.gateway || GatewayAdapter.create({ config: this.config, logger: this.logger });

    this.repos = {
      charges: new ChargeRepo(this.db),
      payouts: new PayoutRepo(this.db),
      subscriptions: new SubscriptionRepo(this.db),
      plans: new PlanRepo(this.db),
      payers: new PayerRepo(this.db),
      ledger: new LedgerRepo(this.db),
      events: new EventRepo(this.db),
    };

    // Dependency order matters: subscriptions/webhook/billing/usage receive the charge and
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
      notify: this.notify,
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
    this.logger.info(`money doctrine: only webhooks move state · fee ${this.config.platformFeePct}% · outbox ${this.config.outboxTable}`);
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
