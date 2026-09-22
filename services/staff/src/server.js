'use strict';
const { Config } = require('./core/Config');
const { Logger } = require('./core/Logger');
const { Db } = require('./core/Db');
const { IdentityClient } = require('./core/IdentityClient');
const { SessionAuth } = require('./core/SessionAuth');
const { MediaUrl } = require('./core/MediaUrl');
const { NotifyClient } = require('./core/NotifyClient');
const { App } = require('./core/App');
const { Router } = require('./core/Router');

const { LegacyMarketSource } = require('./legacy/LegacyMarketSource');
const { LegacyUserSource } = require('./legacy/LegacyUserSource');
const { MarketGateway } = require('./gateways/MarketGateway');
const { ProviderGateway } = require('./gateways/ProviderGateway');
const { UserDirectory } = require('./gateways/UserDirectory');

const { ReviewRepo } = require('./repositories/ReviewRepo');
const { UserAdminRepo } = require('./repositories/UserAdminRepo');

const { ReviewService } = require('./services/ReviewService');
const { ListingService } = require('./services/ListingService');
const { AccommodationService } = require('./services/AccommodationService');
const { UserAdminService } = require('./services/UserAdminService');
const { ProviderService } = require('./services/ProviderService');
const { MaintenanceService } = require('./services/MaintenanceService');
const { DashboardService } = require('./services/DashboardService');

const { AuthController } = require('./controllers/AuthController');
const { DashboardController } = require('./controllers/DashboardController');
const { ReviewController } = require('./controllers/ReviewController');
const { ListingController } = require('./controllers/ListingController');
const { AccommodationController } = require('./controllers/AccommodationController');
const { UserController } = require('./controllers/UserController');
const { ProviderController } = require('./controllers/ProviderController');
const { MaintenanceController } = require('./controllers/MaintenanceController');
const { AuditController } = require('./controllers/AuditController');

/**
 * StaffPortal — composition root for services/staff (staff.accofinder.localhost).
 *
 * Layering, top to bottom (docs/CONVENTIONS.md):
 *   Router → Controllers → Services → Gateways / Repositories → HTTP peers | Db
 *
 * This file only wires objects together; it holds no business rules and no SQL.
 * The two databases in play are deliberate (ARCHITECTURE §3, CONTRACTS §8):
 *   acco_staff   — owned here (staff.review_log, staff.user_admin_log, staff.events)
 *   accoffinder  — the shared pre-v2 database, opened ONLY through legacy/ bridges,
 *                  and only while the owning services have not shipped §8.1/§4 reads
 *                  (CF_MARKET_SOURCE / CF_USER_SOURCE = api closes them completely).
 */
class StaffPortal {
  constructor(overrides = {}) {
    this.config = overrides.config || new Config();
    this.logger = overrides.logger || new Logger(this.config.serviceName);

    // --- own database -------------------------------------------------------
    this.db = new Db(this.config.db, this.logger, 'acco_staff');

    // --- identity over HTTP (§1) -------------------------------------------
    this.identity = overrides.identity || new IdentityClient({ config: this.config, logger: this.logger });
    this.auth = new SessionAuth({ identity: this.identity, config: this.config, logger: this.logger });
    this.media = new MediaUrl(this.config.mediaBaseUrl);

    // --- transitional bridges (README §Transitional sources) ----------------
    this.legacyDb = null;
    let legacyMarket = null;
    let legacyUsers = null;
    const needsLegacy = this.config.marketSource !== 'api' || this.config.userSource !== 'api';
    if (needsLegacy) {
      this.legacyDb = new Db(this.config.legacyDb, this.logger, 'legacy-accofinder');
      if (this.config.marketSource !== 'api') legacyMarket = new LegacyMarketSource({ db: this.legacyDb, logger: this.logger });
      if (this.config.userSource !== 'api') legacyUsers = new LegacyUserSource({ db: this.legacyDb, logger: this.logger });
    }

    // --- gateways to the owners of each domain ------------------------------
    this.market = new MarketGateway({ config: this.config, logger: this.logger, legacy: legacyMarket });
    this.providers = new ProviderGateway({ config: this.config, logger: this.logger });
    this.directory = new UserDirectory({ identity: this.identity, config: this.config, logger: this.logger, legacy: legacyUsers });
    /** §6: staff never notifies a user directly — the engine owns every bell and email. */
    this.notify = new NotifyClient({ config: this.config, logger: this.logger });

    // --- repositories (acco_staff only) -------------------------------------
    this.repos = {
      reviews: new ReviewRepo({ db: this.db }),
      adminLog: new UserAdminRepo({ db: this.db }),
    };

    // --- services ------------------------------------------------------------
    this.services = {
      review: new ReviewService({
        market: this.market, reviews: this.repos.reviews, identity: this.identity, media: this.media, logger: this.logger,
        notify: this.notify, config: this.config,
      }),
      listings: new ListingService({ market: this.market, media: this.media, identity: this.identity }),
      accommodation: new AccommodationService({ market: this.market, directory: this.directory, logger: this.logger, media: this.media }),
      users: new UserAdminService({
        directory: this.directory, identity: this.identity, adminLog: this.repos.adminLog, config: this.config, logger: this.logger,
      }),
      providers: new ProviderService({
        providers: this.providers, identity: this.identity, adminLog: this.repos.adminLog, logger: this.logger,
        notify: this.notify, config: this.config,
      }),
      maintenance: new MaintenanceService({ providers: this.providers, identity: this.identity, logger: this.logger }),
      dashboard: new DashboardService({
        market: this.market,
        providers: this.providers,
        directory: this.directory,
        reviews: this.repos.reviews,
        adminLog: this.repos.adminLog,
        identity: this.identity,
        logger: this.logger,
      }),
    };

    // --- controllers ---------------------------------------------------------
    this.controllers = {
      auth: new AuthController({ config: this.config, auth: this.auth, dashboard: this.services.dashboard, db: this.db, logger: this.logger }),
      dashboard: new DashboardController({ dashboard: this.services.dashboard }),
      review: new ReviewController({ review: this.services.review }),
      listings: new ListingController({ listings: this.services.listings }),
      accommodation: new AccommodationController({ accommodation: this.services.accommodation }),
      users: new UserController({ users: this.services.users }),
      providers: new ProviderController({ providers: this.services.providers }),
      maintenance: new MaintenanceController({ maintenance: this.services.maintenance }),
      audit: new AuditController({
        review: this.services.review, userAdmin: this.services.users, reviews: this.repos.reviews, config: this.config,
      }),
    };

    this.app = new App({ config: this.config, logger: this.logger, auth: this.auth });
    this.router = new Router({
      app: this.app, auth: this.auth, config: this.config, controllers: this.controllers,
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
    if (this.legacyDb) {
      try {
        await this.legacyDb.ping();
      } catch (err) {
        // The transitional source is optional: the API paths still work without it,
        // so this is a warning, not a boot failure (§9.1 degrade, never cascade).
        this.logger.warn(`transitional database ${this.config.legacyDb.database} unreachable: ${err.message}`);
      }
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
    if (this.legacyDb) await this.legacyDb.close();
  }
}

if (require.main === module) {
  const portal = new StaffPortal();
  portal.start().catch((err) => {
    process.stderr.write(`[staff] FATAL ${err.stack || err.message}\n`);
    process.exit(1);
  });
}

module.exports = { StaffPortal };
