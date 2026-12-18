'use strict';
const { Config } = require('./core/Config');
const { Logger } = require('./core/Logger');
const { Db } = require('./core/Db');
const { IdentityClient } = require('./core/IdentityClient');
const { MarketClient } = require('./core/MarketClient');
const { NotifyClient } = require('./core/NotifyClient');
const { PayClient } = require('./core/PayClient');
const { ProviderAuth } = require('./core/ProviderAuth');
const { InternalAuth } = require('./core/InternalAuth');
const { App } = require('./core/App');
const { Router } = require('./core/Router');

const { ProviderRepo } = require('./repositories/ProviderRepo');
const { JobRepo } = require('./repositories/JobRepo');
const { JobPhotoRepo } = require('./repositories/JobPhotoRepo');
const { DirectoryRepo } = require('./repositories/DirectoryRepo');
const { MaintenanceRepo } = require('./repositories/MaintenanceRepo');
const { ContractRepo } = require('./repositories/ContractRepo');
const { EventRepo } = require('./repositories/EventRepo');
const { IssueThreadRepo } = require('./repositories/IssueThreadRepo');

const { MediaStore } = require('./core/MediaStore');
const { Photos } = require('./core/Photos');

const { ProfileService } = require('./services/ProfileService');
const { JobService } = require('./services/JobService');
const { JobPhotoService } = require('./services/JobPhotoService');
const { MaintenanceService } = require('./services/MaintenanceService');
const { ContractService } = require('./services/ContractService');
const { IssueThreadService } = require('./services/IssueThreadService');

const { SessionController } = require('./controllers/SessionController');
const { DashboardController } = require('./controllers/DashboardController');
const { JobController } = require('./controllers/JobController');
const { ContractController } = require('./controllers/ContractController');
const { JobPhotoController } = require('./controllers/JobPhotoController');
const { ProfileController } = require('./controllers/ProfileController');
const { DirectoryController } = require('./controllers/DirectoryController');
const { RatingsController } = require('./controllers/RatingsController');
const { NotificationController } = require('./controllers/NotificationController');
const { MediaController } = require('./controllers/MediaController');
const { InternalController } = require('./controllers/InternalController');

/**
 * ProviderPortal — composition root for services/provider
 * (http://provider.accofinder.test, port 3300).
 *
 * Layering, top to bottom: Router → Controllers → Services → Repositories → Db, with
 * identity resolved over HTTP (IdentityClient) instead of the `account` schema.
 * This file wires objects together; it holds no business rules and no SQL.
 */
class ProviderPortal {
  constructor(overrides = {}) {
    this.config = overrides.config || new Config();
    this.logger = overrides.logger || new Logger(this.config.serviceName);

    this.db = new Db(this.config, this.logger);
    this.identity = new IdentityClient({ config: this.config, logger: this.logger });
    // Listing context arrives over HTTP (CONTRACTS §8.1): this service runs no SQL
    // against `listings`/`applications`, whatever database they live in.
    this.market = new MarketClient({ config: this.config, logger: this.logger });
    /** §6: every notice this portal owes a landlord or a tenant goes through the engine. */
    this.notify = overrides.notify || new NotifyClient({ config: this.config, logger: this.logger });
    /** §8.4: what a job was billed at and where my payout is — reads only, and never SQL. */
    this.pay = overrides.pay || new PayClient({ config: this.config, logger: this.logger });

    this.repos = {
      profiles: new ProviderRepo(this.db),
      jobs: new JobRepo(this.db),
      jobPhotos: new JobPhotoRepo(this.db),
      directory: new DirectoryRepo(this.db),
      maintenance: new MaintenanceRepo(this.db),
      contracts: new ContractRepo(this.db),
      events: new EventRepo(this.db),
      thread: new IssueThreadRepo(this.db),
    };

    /** Completion-photo bytes: staged outside the published tree, then written under storage/media. */
    this.store = new MediaStore(this.config);
    this.photos = new Photos(this.config, this.store, this.logger);

    this.auth = new ProviderAuth({
      config: this.config,
      identity: this.identity,
      profiles: this.repos.profiles,
      logger: this.logger,
    });

    // The §8.2 machine surface: shared-secret callers only, no cookie involved.
    this.internalAuth = new InternalAuth({ config: this.config, logger: this.logger });

    this.services = {};
    this.services.profile = new ProfileService({
      profiles: this.repos.profiles,
      directory: this.repos.directory,
      identity: this.identity,
      logger: this.logger,
    });
    // Built before the jobs service, which embeds the evidence strip in a job page.
    this.services.jobPhotos = new JobPhotoService({
      config: this.config,
      photos: this.photos,
      jobPhotos: this.repos.jobPhotos,
      identity: this.identity,
      logger: this.logger,
    });
    /**
     * Built before the services that stamp an agreement on a job: `maintenance.contract` is this desk's
     * schema, so the host↔provider rules live here once and both the provider's own transitions and the
     * §8.2 calls from portal read them off the same object (roles brief §7).
     */
    this.services.contracts = new ContractService({
      db: this.db,
      contracts: this.repos.contracts,
      profiles: this.repos.profiles,
      identity: this.identity,
      market: this.market,
      notify: this.notify,
      events: this.repos.events,
      config: this.config,
      logger: this.logger,
    });
    this.services.jobs = new JobService({
      db: this.db,
      jobs: this.repos.jobs,
      profiles: this.repos.profiles,
      contracts: this.services.contracts,
      identity: this.identity,
      market: this.market,
      notify: this.notify,
      config: this.config,
      logger: this.logger,
      jobPhotos: this.services.jobPhotos,
      pay: this.pay,
    });
    /**
     * The issue thread (db/migrations/2026-12-18-issue-thread.sql) — built after `photos`, because a post's
     * files go through the same prove-then-publish pipeline a provider's completion photos do, and after
     * `contracts`, because the same people the agreement is between are the people allowed to write here.
     */
    this.services.thread = new IssueThreadService({
      config: this.config,
      photos: this.photos,
      thread: this.repos.thread,
      identity: this.identity,
      notify: this.notify,
      logger: this.logger,
    });
    this.services.maintenance = new MaintenanceService({
      db: this.db,
      requests: this.repos.maintenance,
      contracts: this.services.contracts,
      profiles: this.repos.profiles,
      directory: this.repos.directory,
      events: this.repos.events,
      identity: this.identity,
      market: this.market,
      logger: this.logger,
      thread: this.services.thread,
    });

    this.controllers = {
      session: new SessionController({
        config: this.config, identity: this.identity, market: this.market, auth: this.auth,
        logger: this.logger, db: this.db,
      }),
      dashboard: new DashboardController({ profile: this.services.profile, jobs: this.services.jobs }),
      jobs: new JobController({ jobs: this.services.jobs }),
      contracts: new ContractController({ contracts: this.services.contracts, logger: this.logger }),
      photos: new JobPhotoController({
        jobPhotos: this.services.jobPhotos, photos: this.photos, config: this.config,
      }),
      /** Thread media, which is no longer a static file — see controllers/MediaController. */
      media: new MediaController({ thread: this.services.thread, config: this.config, logger: this.logger }),
      profile: new ProfileController({ profile: this.services.profile, jobs: this.services.jobs }),
      directory: new DirectoryController({ profile: this.services.profile }),
      ratings: new RatingsController({ jobs: this.services.jobs }),
      notifications: new NotificationController({ notify: this.notify, config: this.config }),
      internal: new InternalController({
        maintenance: this.services.maintenance, contracts: this.services.contracts,
        thread: this.services.thread, logger: this.logger,
      }),
    };

    this.app = new App({ config: this.config, logger: this.logger, auth: this.auth });
    this.router = new Router({
      app: this.app, auth: this.auth, internal: this.internalAuth, config: this.config, controllers: this.controllers,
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
  const portal = new ProviderPortal();
  portal.start().catch((err) => {
    process.stderr.write(`[provider] FATAL ${err.stack || err.message}\n`);
    process.exit(1);
  });
}

module.exports = { ProviderPortal };
