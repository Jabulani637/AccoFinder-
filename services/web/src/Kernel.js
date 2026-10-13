'use strict';

const Config = require('./core/Config');
const Logger = require('./core/Logger');
const Db = require('./core/Db');
const Template = require('./core/Template');
const IdentityClient = require('./core/IdentityClient');
const SessionAuth = require('./core/SessionAuth');
const HttpClient = require('./core/HttpClient');
const { CircuitBreaker } = require('./core/CircuitBreaker');
const NotifyClient = require('./core/NotifyClient');
const MapsClient = require('./core/MapsClient');
const UrlBuilder = require('./core/UrlBuilder');
const FlashStore = require('./core/FlashStore');
const RequestBudget = require('./middleware/RequestBudget');

const ListingRepository = require('./repositories/ListingRepository');
const ApplicationRepository = require('./repositories/ApplicationRepository');
const UserRepository = require('./repositories/UserRepository');
const EventRepository = require('./repositories/EventRepository');
const TaxonomyRepository = require('./repositories/TaxonomyRepository');
const ChatRepository = require('./repositories/ChatRepository');
const NearbyCache = require('./repositories/NearbyCache');

const FixtureLoader = require('./services/FixtureLoader');
const TaxonomyService = require('./services/TaxonomyService');
const ListingService = require('./services/ListingService');
const ApplicationService = require('./services/ApplicationService');
const ConversationService = require('./services/ConversationService');
const IssueService = require('./services/IssueService');
const NotificationService = require('./services/NotificationService');
const ProfileService = require('./services/ProfileService');

const HomeController = require('./controllers/HomeController');
const SearchController = require('./controllers/SearchController');
const ListingController = require('./controllers/ListingController');
const ApplicationController = require('./controllers/ApplicationController');
const ApiListingController = require('./controllers/ApiListingController');
const AuthController = require('./controllers/AuthController');
const IssueController = require('./controllers/IssueController');
const NotificationController = require('./controllers/NotificationController');
const ProfileController = require('./controllers/ProfileController');
const MapsController = require('./controllers/MapsController');
const StaticPageController = require('./controllers/StaticPageController');

const WebApp = require('./WebApp');

/**
 * Kernel — the composition root of services/web.
 *
 * Everything is constructed once, top-down (core → repositories → services →
 * controllers → WebApp) and injected, so no module ever reaches for a global and
 * a unit test can build any layer in isolation with stubs.
 */
class Kernel {
  /** @param {{config?: Config, logger?: Logger}} [opts] */
  constructor(opts = {}) {
    this.config = opts.config || new Config(process.env);
    this.logger = opts.logger || new Logger({ service: 'web' });

    // ---- core
    this.db = new Db({ dbConfig: this.config.db, logger: this.logger });
    this.template = new Template({ viewsDir: this.config.viewsDir, cache: this.config.isProduction });
    // CONTRACTS §1: identity is resolved by calling services/account, never by
    // querying `account.*`. Shared by SessionAuth and the landlord-card lookup.
    this.identity = new IdentityClient({ config: this.config, logger: this.logger });
    this.sessionAuth = new SessionAuth({ config: this.config, logger: this.logger, identity: this.identity });
    this.flashes = new FlashStore();
    this.urls = new UrlBuilder({ config: this.config });
    /** @type {Map<string, CircuitBreaker>} one breaker per downstream peer (§9.2). */
    this.peers = new Map();
    this.chatClient = new HttpClient({
      baseUrl: this.config.chatApiUrl, name: 'chat', timeoutMs: this.config.httpTimeoutMs, logger: this.logger,
      breaker: this.#breaker('chat'),
    });
    // CONTRACTS §8.2: maintenance issues are provider's rows. We call its internal API
    // with the shared token; we never open a connection to `maintenance.*`.
    this.providerClient = new HttpClient({
      baseUrl: this.config.providerInternalUrl, name: 'provider', timeoutMs: this.config.httpTimeoutMs,
      logger: this.logger, defaultHeaders: { 'x-internal-token': this.config.internalSecret },
      breaker: this.#breaker('provider'),
    });
    // A member's own profile is account's row, so www reads and writes it over HTTP with
    // the visitor's cookie forwarded — no internal token, because the cookie is the
    // credential (same transport IdentityClient uses for /api/me). CONTRACTS §1.
    this.accountClient = new HttpClient({
      baseUrl: this.config.accountInternalUrl, name: 'account', timeoutMs: this.config.httpTimeoutMs, logger: this.logger,
      breaker: this.#breaker('account'),
    });
    // CONTRACTS §6: a landlord hears about a new applicant from the engine, never from a
    // row we write ourselves.
    this.notify = new NotifyClient({ config: this.config, logger: this.logger });
    // CONTRACTS §7: maps are a peer service, called over loopback with the internal token.
    // A page never holds a vendor token, and a dead map service costs a pin, not a search.
    this.maps = new MapsClient({ config: this.config, logger: this.logger });
    /** `/api/maps/*` is a metered vendor behind a public route: a caller gets a minute's worth. */
    this.mapBudget = new RequestBudget({
      name: 'maps',
      requests: this.config.getInt('CF_MAPS_BUDGET_PER_MIN', 30),
      windowMs: 60000,
      logger: this.logger,
    });

    // ---- repositories (SQL only, plus the identity-API reader for user cards)
    this.listingRepo = new ListingRepository({ db: this.db, logger: this.logger });
    this.userRepo = new UserRepository({ identity: this.identity, logger: this.logger });
    this.applicationRepo = new ApplicationRepository({ db: this.db, logger: this.logger });
    this.eventRepo = new EventRepository({ db: this.db, logger: this.logger });
    this.taxonomyRepo = new TaxonomyRepository({ db: this.db, logger: this.logger });
    this.chatRepo = new ChatRepository({ db: this.db, logger: this.logger });
    // Amenities are a five-bucket sweep at a geocoder's one request per second, so the
    // answer is kept for a day: the second seeker on a listing reads a row, not a vendor.
    this.nearbyCache = new NearbyCache({
      db: this.db, logger: this.logger,
      ttlMs: this.config.getInt('CF_NEARBY_TTL_HOURS', 24) * 60 * 60 * 1000,
    });

    // ---- services (business rules)
    this.fixtureLoader = new FixtureLoader({
      fixturesDir: this.config.fixturesDir, enabled: this.config.fixturesEnabled, logger: this.logger,
    });
    this.taxonomyService = new TaxonomyService({ taxonomyRepo: this.taxonomyRepo, logger: this.logger });
    this.listingService = new ListingService({
      listingRepo: this.listingRepo, userRepo: this.userRepo, fixtureLoader: this.fixtureLoader, logger: this.logger,
    });
    this.profileService = new ProfileService({ accountClient: this.accountClient, logger: this.logger });
    this.applicationService = new ApplicationService({
      applicationRepo: this.applicationRepo, listingService: this.listingService,
      eventRepo: this.eventRepo, profileService: this.profileService, logger: this.logger, config: this.config,
      notify: this.notify,
    });
    this.conversationService = new ConversationService({
      chatClient: this.chatClient, chatRepo: this.chatRepo, listingService: this.listingService,
      applicationService: this.applicationService, config: this.config, logger: this.logger,
    });
    this.issueService = new IssueService({
      providerClient: this.providerClient, applicationService: this.applicationService, logger: this.logger,
    });
    this.notificationService = new NotificationService({ notify: this.notify, config: this.config, logger: this.logger });

    // ---- controllers
    const shared = { template: this.template, config: this.config, logger: this.logger, sessionAuth: this.sessionAuth, urls: this.urls };
    this.controllers = {
      home: new HomeController({
        ...shared, listingService: this.listingService, applicationService: this.applicationService,
        taxonomyService: this.taxonomyService, issueService: this.issueService,
      }),
      search: new SearchController({
        ...shared, listingService: this.listingService, applicationService: this.applicationService,
        taxonomyService: this.taxonomyService,
      }),
      listing: new ListingController({
        ...shared, listingService: this.listingService, applicationService: this.applicationService,
        conversationService: this.conversationService, nearbyCache: this.nearbyCache,
      }),
      application: new ApplicationController({
        ...shared, applicationService: this.applicationService, conversationService: this.conversationService,
      }),
      api: new ApiListingController({
        ...shared, listingService: this.listingService, taxonomyService: this.taxonomyService,
        applicationService: this.applicationService,
      }),
      auth: new AuthController({ ...shared, sessionAuth: this.sessionAuth }),
      issues: new IssueController({ ...shared, issueService: this.issueService }),
      notifications: new NotificationController({ ...shared, notificationService: this.notificationService }),
      profile: new ProfileController({
        ...shared, profileService: this.profileService, applicationService: this.applicationService,
      }),
      maps: new MapsController({
        ...shared, mapsClient: this.maps, listingService: this.listingService, nearbyCache: this.nearbyCache,
      }),
      pages: new StaticPageController({ ...shared, db: this.db, listingService: this.listingService, peers: () => this.peerStatus() }),
    };

    // ---- HTTP
    this.web = new WebApp({
      config: this.config, logger: this.logger, template: this.template, urls: this.urls,
      flashes: this.flashes, sessionAuth: this.sessionAuth, controllers: this.controllers,
      mapBudget: this.mapBudget,
    });
  }

  /** One breaker per peer, so a dead chat cannot stop account from being tried (§9.2). */
  #breaker(name) {
    if (!this.peers.has(name)) {
      this.peers.set(name, new CircuitBreaker({
        name,
        threshold: this.config.breakerThreshold,
        openMs: this.config.breakerOpenMs,
        logger: this.logger,
      }));
    }
    return this.peers.get(name);
  }

  /** Who is currently failing fast, for /api/ready and the startup log. */
  peerStatus() {
    const out = {};
    for (const [name, breaker] of this.peers) {
      // The state name, not a blanket "circuit_open": a peer whose recovery probe is
      // still in flight is a different thing to read at 03:00 than one being refused.
      out[name] = breaker.state === 'closed' ? 'ok' : `${breaker.state} (${breaker.lastProblem})`;
    }
    Object.assign(out, this.notify.peerStatus());
    Object.assign(out, this.maps.peerStatus());
    return out;
  }

  /** Starts listening; reports what it can actually reach. */
  async start({ port = this.config.port, host = this.config.host } = {}) {
    const server = await this.web.listen(port, host);

    let dbState = 'ok';
    try { await this.db.ping(); } catch (err) { dbState = err.message; }
    const dbLive = await this.listingRepo.countLive().catch(() => 0);

    this.logger.info(`listening on http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`, {
      env: this.config.env, db: dbState, live_listings_in_db: dbLive,
    });
    if (this.config.fixturesEnabled) {
      // The flag stands in for a listings table that has no rows yet. Once the database has
      // real rows, a fixture page would be a demo row in front of a member, and an application
      // against it could only ever be kept in memory — so the flag stops here, whatever .env says.
      if (dbLive > 0) {
        this.config.fixturesSuppressed = true;
        this.fixtureLoader.enabled = false;
        this.logger.warn(`CF_FIXTURES=1 ignored — the database already has ${dbLive} live listing(s), so every page is served from the database`);
      } else {
        this.logger.warn('CF_FIXTURES=1 — fixtures/listings.json feeds the site while the database has no live rows',
          this.fixtureLoader.describe());
      }
    } else if (!dbLive) {
      this.logger.warn('no live listings in the database; set CF_FIXTURES=1 to render fixtures/listings.json instead');
    }
    if (dbState !== 'ok') this.logger.warn('database unreachable — pages will fall back or show 502');
    return server;
  }

  async stop() {
    await this.web.close();
    await this.db.close();
    this.logger.info('stopped');
  }
}

module.exports = Kernel;
