'use strict';
const { Config } = require('./core/Config');
const { Logger } = require('./core/Logger');
const { Db } = require('./core/Db');
const { Http } = require('./core/Http');
const { IdentityClient } = require('./core/IdentityClient');
const { PaymentsClient } = require('./core/PaymentsClient');
const { NotifyAuth } = require('./core/NotifyAuth');
const { InternalAuth } = require('./core/InternalAuth');
const { App } = require('./core/App');
const { Router } = require('./core/Router');

const { NotificationRepo } = require('./repositories/NotificationRepo');
const { EntitlementRepo } = require('./repositories/EntitlementRepo');
const { UsageRepo } = require('./repositories/UsageRepo');
const { EventRepo } = require('./repositories/EventRepo');
const { ContactRepo } = require('./repositories/ContactRepo');
const { PreferenceRepo } = require('./repositories/PreferenceRepo');

const { TransportRegistry } = require('./transports/TransportRegistry');

const { EntitlementService } = require('./services/EntitlementService');
const { NotifyService } = require('./services/NotifyService');
const { InboxService } = require('./services/InboxService');
const { BillingService } = require('./services/BillingService');
const { EventService } = require('./services/EventService');

const { SessionController } = require('./controllers/SessionController');
const { InboxController } = require('./controllers/InboxController');
const { NotifyController } = require('./controllers/NotifyController');
const { EntitlementController } = require('./controllers/EntitlementController');
const { BillingController } = require('./controllers/BillingController');
const { EventController } = require('./controllers/EventController');

/**
 * NotifyEngine — composition root for services/notify
 * (http://notify.accofinder.test, port 3400, database `acco_notify`).
 *
 * Layering, top to bottom: Router → Controllers → Services → Repositories → Db, with
 * identity resolved over HTTP (IdentityClient) and transports reached through
 * TransportRegistry so a console log line and a real SMTP relay are the same call
 * (docs/CONVENTIONS.md "Architecture", docs/ARCHITECTURE.md §9).
 *
 * This file only wires objects together: no business rules, no SQL, no copy.
 */
class NotifyEngine {
  constructor(overrides = {}) {
    this.config = overrides.config || new Config();
    this.logger = overrides.logger || new Logger(this.config.serviceName, this.config.logLevel, {
      file: this.config.logFile,
    });

    this.db = overrides.db || new Db(this.config, this.logger);
    this.identity = overrides.identity || new IdentityClient({ config: this.config, logger: this.logger });
    this.payments = overrides.payments || new PaymentsClient({ config: this.config, logger: this.logger });

    this.repos = {
      notifications: new NotificationRepo(this.db),
      entitlements: new EntitlementRepo(this.db),
      usage: new UsageRepo(this.db),
      events: new EventRepo(this.db),
      contacts: new ContactRepo(this.db),
      preferences: new PreferenceRepo(this.db),
    };

    this.transports = overrides.transports || new TransportRegistry({
      config: this.config,
      logger: this.logger,
      http: new Http({ timeoutMs: this.config.transportTimeoutMs, retries: 0, logger: this.logger }),
    });

    this.auth = new NotifyAuth({
      config: this.config,
      identity: this.identity,
      contacts: this.repos.contacts,
      logger: this.logger,
    });

    // The §8 machine surface: shared-secret callers only, no cookie involved.
    this.internalAuth = new InternalAuth({ config: this.config, logger: this.logger });

    // Built first because the trigger engine asks it whether a channel may be used.
    const entitlementService = new EntitlementService({
      entitlements: this.repos.entitlements,
      config: this.config,
      payments: this.payments,
      events: this.repos.events,
      logger: this.logger,
    });

    this.services = {
      entitlement: entitlementService,
      notify: new NotifyService({
        db: this.db,
        config: this.config,
        logger: this.logger,
        notifications: this.repos.notifications,
        usage: this.repos.usage,
        events: this.repos.events,
        contacts: this.repos.contacts,
        preferences: this.repos.preferences,
        entitlementService,
        transports: this.transports,
      }),
      inbox: new InboxService({
        db: this.db,
        config: this.config,
        logger: this.logger,
        notifications: this.repos.notifications,
        events: this.repos.events,
        identity: this.identity,
        preferences: this.repos.preferences,
      }),
      billing: new BillingService({
        usage: this.repos.usage,
        events: this.repos.events,
        config: this.config,
        logger: this.logger,
      }),
      events: new EventService({
        events: this.repos.events,
        config: this.config,
        logger: this.logger,
      }),
    };

    this.controllers = {
      session: new SessionController({
        config: this.config,
        identity: this.identity,
        auth: this.auth,
        db: this.db,
        logger: this.logger,
      }),
      inbox: new InboxController({
        inbox: this.services.inbox,
        config: this.config,
        auth: this.auth,
        entitlementService: this.services.entitlement,
        billing: this.services.billing,
        logger: this.logger,
      }),
      notify: new NotifyController({
        notify: this.services.notify,
        config: this.config,
        logger: this.logger,
        identity: this.identity,
        payments: this.payments,
        entitlementService: this.services.entitlement,
        preferences: this.repos.preferences,
      }),
      entitlement: new EntitlementController({
        entitlementService: this.services.entitlement,
        billing: this.services.billing,
        config: this.config,
      }),
      billing: new BillingController({ billing: this.services.billing }),
      events: new EventController({ events: this.services.events }),
    };

    this.app = new App({ config: this.config, logger: this.logger, auth: this.auth });
    this.router = new Router({
      app: this.app,
      auth: this.auth,
      internal: this.internalAuth,
      config: this.config,
      controllers: this.controllers,
    });
  }

  async start() {
    process.on('unhandledRejection', (reason) => {
      this.logger.error(`unhandled rejection: ${reason && reason.stack ? reason.stack : reason}`);
    });
    process.on('uncaughtException', (err) => {
      this.logger.error(`uncaught exception: ${err && err.stack ? err.stack : err.message}`);
    });
    // Deliberately NOT fatal: an unreachable DB must still boot the service so that
    // /api/health stays green and /api/ready can explain itself (ARCHITECTURE §9.3).
    try {
      await this.db.ping();
    } catch (err) {
      this.logger.error(`starting with an unreachable database: ${err.message} — /api/ready will report 503`);
    }
    this.router.register();
    this.server = await this.app.listen();
    this.onSignal();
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
  const engine = new NotifyEngine();
  engine.start().catch((err) => {
    process.stderr.write(`[notify] FATAL ${err.stack || err.message}\n`);
    process.exit(1);
  });
}

module.exports = { NotifyEngine };
