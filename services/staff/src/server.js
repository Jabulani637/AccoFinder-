'use strict';
const { Config } = require('./core/Config');
const { Logger } = require('./core/Logger');
const { Db } = require('./core/Db');
const { IdentityClient } = require('./core/IdentityClient');
const { SessionAuth } = require('./core/SessionAuth');
const { MediaUrl } = require('./core/MediaUrl');
const { App } = require('./core/App');
const { Router } = require('./core/Router');

const { LegacyMarketSource } = require('./legacy/LegacyMarketSource');
const { MarketGateway } = require('./gateways/MarketGateway');
const { ProviderGateway } = require('./gateways/ProviderGateway');
const { UserDirectory } = require('./gateways/UserDirectory');

const { ReviewRepo } = require('./repositories/ReviewRepo');
const { UserAdminRepo } = require('./repositories/UserAdminRepo');

const { ListingService } = require('./services/ListingService');
const { AccommodationService } = require('./services/AccommodationService');
const { MaintenanceService } = require('./services/MaintenanceService');
const { DashboardService } = require('./services/DashboardService');

const { AuthController } = require('./controllers/AuthController');
const { DashboardController } = require('./controllers/DashboardController');
const { ListingController } = require('./controllers/ListingController');
const { AccommodationController } = require('./controllers/AccommodationController');
const { MaintenanceController } = require('./controllers/MaintenanceController');
const { EventsController } = require('./controllers/EventsController');
const { MovedController } = require('./controllers/MovedController');

/**
 * StaffPortal — composition root for services/staff (staff.accofinder.test).
 *
 * Layering, top to bottom (docs/CONVENTIONS.md):
 *   Router → Controllers → Services → Gateways / Repositories → HTTP peers | Db
 *
 * This file only wires objects together; it holds no business rules and no SQL.
 * The two databases in play are deliberate (ARCHITECTURE §3, CONTRACTS §8):
 *   acco_staff   — owned here (staff.review_log, staff.user_admin_log, staff.events)
 *   accoffinder  — the shared pre-v2 database, opened ONLY through the listings bridge,
 *                  and only while portal has not shipped its §8.1 read
 *                  (CF_MARKET_SOURCE=api closes it). People are never read from here:
 *                  identity comes over HTTP from the account service (§4).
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
    // Listings only. Identity has no bridge: the account service is the only place a
    // user row may be read from, so this process never queries the `account` schema.
    this.legacyDb = null;
    let legacyMarket = null;
    if (this.config.marketSource !== 'api') {
      this.legacyDb = new Db(this.config.legacyDb, this.logger, 'legacy-accofinder');
      legacyMarket = new LegacyMarketSource({ db: this.legacyDb, logger: this.logger });
    }

    // --- gateways to the owners of each domain ------------------------------
    this.market = new MarketGateway({ config: this.config, logger: this.logger, legacy: legacyMarket });
    this.providers = new ProviderGateway({ config: this.config, logger: this.logger });
    this.directory = new UserDirectory({ identity: this.identity });

    // --- repositories (acco_staff only) -------------------------------------
    // These three tables are still this desk's schema, and they are still what the moderation trail is written
    // to — but since roles brief §8 the writer is Operations, not this process. What is left here reads: the
    // dashboard's counts, and the §3.4 outbox tail that /api/events serves for notify and any exporter.
    this.repos = {
      reviews: new ReviewRepo({ db: this.db }),
      adminLog: new UserAdminRepo({ db: this.db }),
    };

    // --- services ------------------------------------------------------------
    // Moderation, the member register and the provider board are gone from this list: their rules moved with
    // their routes to `services/ops/src/services/{ListingReview,UserAdmin,ProviderBoard}Service.js`. Keeping a
    // second implementation reachable-by-nobody here is how two consoles start disagreeing.
    this.services = {
      listings: new ListingService({ market: this.market, media: this.media, identity: this.identity }),
      accommodation: new AccommodationService({ market: this.market, directory: this.directory, logger: this.logger, media: this.media }),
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
      listings: new ListingController({ listings: this.services.listings }),
      accommodation: new AccommodationController({ accommodation: this.services.accommodation }),
      maintenance: new MaintenanceController({ maintenance: this.services.maintenance }),
      events: new EventsController({ reviews: this.repos.reviews, config: this.config }),
      moved: new MovedController({ config: this.config }),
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
