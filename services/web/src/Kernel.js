'use strict';

const Config = require('./core/Config');
const ClientAddress = require('./core/ClientAddress');
const Logger = require('./core/Logger');
const Db = require('./core/Db');
const Template = require('./core/Template');
const IdentityClient = require('./core/IdentityClient');
const SessionAuth = require('./core/SessionAuth');
const HttpClient = require('./core/HttpClient');
const { CircuitBreaker } = require('./core/CircuitBreaker');
const NotifyClient = require('./core/NotifyClient');
const MapsClient = require('./core/MapsClient');
const PortalClient = require('./core/PortalClient');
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
const DemandRepository = require('./repositories/DemandRepository');
const ListingQaRepository = require('./repositories/ListingQaRepository');

const FixtureLoader = require('./services/FixtureLoader');
const TaxonomyService = require('./services/TaxonomyService');
const ListingService = require('./services/ListingService');
const ApplicationService = require('./services/ApplicationService');
const ConversationService = require('./services/ConversationService');
const IssueService = require('./services/IssueService');
const NotificationService = require('./services/NotificationService');
const ProfileService = require('./services/ProfileService');
const OfferService = require('./services/OfferService');
const DemandService = require('./services/DemandService');
const ListingQaService = require('./services/ListingQaService');
const PromotionService = require('./services/PromotionService');
const CompareService = require('./services/CompareService');
const RoleApplicationService = require('./services/RoleApplicationService');
const CommunityService = require('./services/CommunityService');

const HomeController = require('./controllers/HomeController');
const SearchController = require('./controllers/SearchController');
const ListingController = require('./controllers/ListingController');
const PropertyController = require('./controllers/PropertyController');
const ApplicationController = require('./controllers/ApplicationController');
const ApiListingController = require('./controllers/ApiListingController');
const AuthController = require('./controllers/AuthController');
const IssueController = require('./controllers/IssueController');
const NotificationController = require('./controllers/NotificationController');
const ProfileController = require('./controllers/ProfileController');
const RoleApplicationController = require('./controllers/RoleApplicationController');
const OfferController = require('./controllers/OfferController');
const MapsController = require('./controllers/MapsController');
const CompareController = require('./controllers/CompareController');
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

    /**
     * Which address the per-caller budgets are charged to, set before anything that reads it.
     *
     * A deployment property, resolved once, exactly like `services/account/src/Core/App.php` does it:
     * `CF_TRUSTED_PROXIES` names the machines whose forwarding headers may be read, `CF_IP_STRATEGY` says
     * how to read one, and `CF_IP_HEADERS` says which headers are worth reading at all. Unset, the walk
     * runs with an empty proxy list, which means the socket peer is the answer — the conservative reading,
     * and the one that made the local gateway behave identically before and after. Finding F11 was a
     * *deployment* misreading, so it gets deployment levers here rather than a guess baked into the code,
     * and the third lever is the one production needed: App Service does not put the caller in
     * `X-Forwarded-For`, it puts it in `X-Client-IP`. See `src/core/ClientAddress.js`.
     */
    ClientAddress.configure(this.config.ipStrategy, this.config.trustedProxies, this.config.ipHeaders);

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
    // The other side of the same peer. `/api/conversations` is chat's screen for a signed-in browser, so
    // `chatClient` forwards the visitor's cookie. A residents' room is not opened by a browser: it is created
    // because the platform now knows someone moved in, which is a service-to-service write and therefore
    // carries `x-internal-token` and the acting user (CONTRACTS §8.2). Same baseUrl, same breaker.
    this.chatInternalClient = new HttpClient({
      baseUrl: this.config.chatApiUrl, name: 'chat-internal', timeoutMs: this.config.httpTimeoutMs,
      logger: this.logger, defaultHeaders: { 'x-internal-token': this.config.internalSecret },
      breaker: this.#breaker('chat'),
    });
    // CONTRACTS §8.2: maintenance issues are provider's rows. We call its internal API
    // with the shared token; we never open a connection to `maintenance.*`.
    this.providerClient = new HttpClient({
      baseUrl: this.config.providerInternalUrl, name: 'provider', timeoutMs: this.config.httpTimeoutMs,
      logger: this.logger, defaultHeaders: { 'x-internal-token': this.config.internalSecret },
      breaker: this.#breaker('provider'),
    });
    // The upload half of the same peer, built the way `accountFilesClient` below is: an issue report carries
    // photos and clips, and a 25 MB clip on a phone connection is not finished inside the 2 s a page may wait
    // for an answer. One breaker, because one process is behind both — a provider too slow to take a clip is
    // too slow to list trades for the composer.
    this.providerFilesClient = new HttpClient({
      baseUrl: this.config.providerInternalUrl, name: 'provider-files',
      timeoutMs: this.config.issueMediaTimeoutMs, logger: this.logger,
      defaultHeaders: { 'x-internal-token': this.config.internalSecret },
      breaker: this.#breaker('provider'),
    });
    // A member's own profile is account's row, so www reads and writes it over HTTP with
    // the visitor's cookie forwarded — no internal token, because the cookie is the
    // credential (same transport IdentityClient uses for /api/me). CONTRACTS §1.
    this.accountClient = new HttpClient({
      baseUrl: this.config.accountInternalUrl, name: 'account', timeoutMs: this.config.httpTimeoutMs, logger: this.logger,
      breaker: this.#breaker('account'),
    });
    // The upload half of the same peer (brief §5): a 10 MB document and a reply that has to seal an ID number
    // before it answers. One breaker, because one process is behind both — an account that is too slow to
    // accept a deed is too slow to render a profile page.
    this.accountFilesClient = new HttpClient({
      baseUrl: this.config.accountInternalUrl, name: 'account-files',
      timeoutMs: this.config.applicationTimeoutMs, logger: this.logger,
      breaker: this.#breaker('account'),
    });
    // CONTRACTS §6: a landlord hears about a new applicant from the engine, never from a
    // row we write ourselves.
    this.notify = new NotifyClient({ config: this.config, logger: this.logger });
    // CONTRACTS §7: maps are a peer service, called over loopback with the internal token.
    // A page holds only the public `pk.` browser key for drawing the map; the server key
    // stays here. A dead map service costs a pin, not a search.
    this.maps = new MapsClient({ config: this.config, logger: this.logger });
    // Brief §8: the offer state machine is portal's, not ours. A seeker's number travels as a
    // loopback call carrying the internal token and the acting user, and the private floor travels
    // nowhere — `pricingFor()` gives web `can_offer` and a suggested band built from the asking
    // price, which is the only shape that keeps §2's "the floor is private" true by construction.
    this.portal = new PortalClient({ config: this.config, logger: this.logger });
    /** `/api/maps/*` is a metered vendor behind a public route: a caller gets a minute's worth. */
    this.mapBudget = new RequestBudget({
      name: 'maps',
      requests: this.config.getInt('CF_MAPS_BUDGET_PER_MIN', 30),
      windowMs: 60000,
      logger: this.logger,
    });
    /** A report is a short note, not a chat box: one member gets a handful a minute. */
    this.reportBudget = new RequestBudget({
      name: 'report',
      requests: 5,
      windowMs: 60000,
      logger: this.logger,
      code: 'report_budget_exceeded',
      refusal: 'Too many reports from here',
    });
    /** Questions are public writing: a member gets a handful a minute, not a billboard. */
    this.qaBudget = new RequestBudget({
      name: 'qa',
      requests: 10,
      windowMs: 60000,
      logger: this.logger,
      code: 'qa_budget_exceeded',
      refusal: 'Too many questions from here',
    });

    // ---- repositories (SQL only, plus the identity-API reader for user cards)
    this.listingRepo = new ListingRepository({ db: this.db, logger: this.logger });
    this.userRepo = new UserRepository({ identity: this.identity, logger: this.logger });
    this.applicationRepo = new ApplicationRepository({ db: this.db, logger: this.logger });
    this.eventRepo = new EventRepository({ db: this.db, logger: this.logger });
    this.taxonomyRepo = new TaxonomyRepository({ db: this.db, logger: this.logger });
    this.chatRepo = new ChatRepository({ db: this.db, logger: this.logger });
    // The seeker's own marks on a listing — a view and a save — which is brief §6's demand. The table
    // is the landlord service's schema and this service's only write there; see DemandRepository.
    this.demandRepo = new DemandRepository({ db: this.db, logger: this.logger });
    // The public questions and comments under a listing. Same schema, same reason: the act
    // happens on www's page, and portal reads the rows for the landlord's own screen.
    this.listingQaRepo = new ListingQaRepository({ db: this.db, logger: this.logger });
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
    // Applying to hold a desk (roles-applications-contracts-brief §5/§6). account owns the rows and the
    // document, provider owns the list of trades, so www is a courier for both and keeps neither. The second
    // client is the same peer on a longer clock: 2 s is what a page may wait for an answer, not what a member
    // photographing a title deed in a hallway needs.
    this.roleApplicationService = new RoleApplicationService({
      accountClient: this.accountClient, filesClient: this.accountFilesClient,
      providerClient: this.providerClient, logger: this.logger,
    });
    // Brief §3's discounts are portal's arithmetic, so web only ever asks what a seeker may be shown.
    // One service for every surface that prints a price — the card, the detail page, the apply page, the
    // offer form and the JSON — because "one price at a time" fails the moment two of them ask
    // separately and get an answer either side of a window opening. It is built before the applications
    // because filing one has to record the figure the seeker was shown, and that answer exists only for
    // the length of the window (§6).
    this.promotionService = new PromotionService({
      portal: this.portal, config: this.config, logger: this.logger,
    });
    this.applicationService = new ApplicationService({
      applicationRepo: this.applicationRepo, listingService: this.listingService,
      eventRepo: this.eventRepo, profileService: this.profileService, logger: this.logger, config: this.config,
      notify: this.notify, promotionService: this.promotionService,
    });
    // The residents' room (§8.1 `chat.conversation kind='community'`). The two services need each other:
    // confirmation opens the room, and the room list is read from the confirmed acceptances. That cycle is
    // broken by an assignment rather than a constructor argument, and `ApplicationService.communities` is
    // already optional — a web process whose chat peer never answers still confirms move-ins, which is the
    // member's own write.
    this.communityService = new CommunityService({
      chatInternalClient: this.chatInternalClient, applicationService: this.applicationService,
      config: this.config, logger: this.logger,
    });
    this.applicationService.communities = this.communityService;
    this.conversationService = new ConversationService({
      chatClient: this.chatClient, chatRepo: this.chatRepo, listingService: this.listingService,
      applicationService: this.applicationService, config: this.config, logger: this.logger,
    });
    this.issueService = new IssueService({
      providerClient: this.providerClient, providerFilesClient: this.providerFilesClient,
      applicationService: this.applicationService, config: this.config, logger: this.logger,
    });
    this.notificationService = new NotificationService({ notify: this.notify, config: this.config, logger: this.logger });
    // An offer is an application with a number on it, and the number's rules are portal's. So this
    // service holds no negotiation state of its own: it files the application web owns and asks
    // portal to open or answer the thread (docs/hybrid-pricing-brief.md §8).
    this.offerService = new OfferService({
      portal: this.portal, applicationService: this.applicationService,
      profileService: this.profileService, config: this.config, logger: this.logger,
    });
    // Demand is web's own: the acts being counted happen on web's pages, and §6's landlord reads the
    // rows straight out of the shared schema rather than being told about them over HTTP.
    this.demandService = new DemandService({ demandRepo: this.demandRepo, logger: this.logger });
    // Public questions: the listing page writes them, the landlord reads them in portal.
    this.listingQaService = new ListingQaService({
      qaRepo: this.listingQaRepo, notify: this.notify, config: this.config, logger: this.logger,
    });
    // §5's comparison is the one page that needs three readers at once: the seeker's own bookmarks,
    // portal's answer times, and the map service's trips. It holds no state of its own and every seat
    // is optional, because a peer that is not answering costs a signal, not the page.
    this.compareService = new CompareService({
      demandService: this.demandService, listingRepo: this.listingRepo,
      listingService: this.listingService, promotionService: this.promotionService,
      portal: this.portal, maps: this.maps, logger: this.logger,
    });

    // ---- controllers
    const shared = { template: this.template, config: this.config, logger: this.logger, sessionAuth: this.sessionAuth, urls: this.urls };
    this.controllers = {
      home: new HomeController({
        ...shared, listingService: this.listingService, applicationService: this.applicationService,
        taxonomyService: this.taxonomyService, issueService: this.issueService,
        demandService: this.demandService, promotionService: this.promotionService,
      }),
      search: new SearchController({
        ...shared, listingService: this.listingService, applicationService: this.applicationService,
        taxonomyService: this.taxonomyService, demandService: this.demandService,
        promotionService: this.promotionService,
      }),
      listing: new ListingController({
        ...shared, listingService: this.listingService, applicationService: this.applicationService,
        conversationService: this.conversationService, nearbyCache: this.nearbyCache,
        offerService: this.offerService, demandService: this.demandService,
        promotionService: this.promotionService, qaService: this.listingQaService,
      }),
      property: new PropertyController({
        ...shared, listingService: this.listingService, applicationService: this.applicationService,
        demandService: this.demandService, promotionService: this.promotionService,
      }),
      application: new ApplicationController({
        ...shared, applicationService: this.applicationService, conversationService: this.conversationService,
      }),
      api: new ApiListingController({
        ...shared, listingService: this.listingService, taxonomyService: this.taxonomyService,
        applicationService: this.applicationService, demandService: this.demandService,
        promotionService: this.promotionService,
      }),
      auth: new AuthController({ ...shared, sessionAuth: this.sessionAuth }),
      issues: new IssueController({ ...shared, issueService: this.issueService }),
      notifications: new NotificationController({ ...shared, notificationService: this.notificationService }),
      profile: new ProfileController({
        ...shared, profileService: this.profileService, applicationService: this.applicationService,
      }),
      roles: new RoleApplicationController({ ...shared, roleApplicationService: this.roleApplicationService }),
      offers: new OfferController({
        ...shared, offerService: this.offerService, listingService: this.listingService,
        applicationService: this.applicationService, promotionService: this.promotionService,
      }),
      maps: new MapsController({
        ...shared, mapsClient: this.maps, listingService: this.listingService, nearbyCache: this.nearbyCache,
      }),
      compare: new CompareController({ ...shared, compareService: this.compareService }),
      pages: new StaticPageController({ ...shared, db: this.db, listingService: this.listingService, profileService: this.profileService, communityService: this.communityService, peers: () => this.peerStatus() }),
    };

    // ---- HTTP
    this.web = new WebApp({
      config: this.config, logger: this.logger, template: this.template, urls: this.urls,
      flashes: this.flashes, sessionAuth: this.sessionAuth, identity: this.identity,
      controllers: this.controllers,
      mapBudget: this.mapBudget, qaBudget: this.qaBudget,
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
    // Portal has its own breaker (it is a client, not a Kernel-owned one), so it reports in apart.
    Object.assign(out, this.portal.peerStatus());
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
      this.logger.warn(this.config.isProduction
        ? 'no live listings in the database — production serves the empty marketplace, and fixtures are never enabled here'
        : 'no live listings in the database; set CF_FIXTURES=1 to render fixtures/listings.json instead');
    }
    if (this.config.fixturesEnabled) {
      // A fixtures-only host has no account service for a signed-in link such as /applications to reach,
      // so the sample seeker (`Config.demoSeeker`) stands in — and is given a little to look at: a
      // shortlist and a couple of applications, all held in memory. Seeded here, after the database has
      // been read, because `fixturesEnabled` is already false the moment real rows were found above.
      const demo = this.config.demoSeeker;
      const ids = this.fixtureLoader.ids();
      const applications = await this.applicationService.seedDemo({ userId: demo.id, listingIds: ids });
      const saved = this.demandService.seedDemoSaves({ userId: demo.id, listingIds: ids.slice(0, 4) });
      this.logger.info('CF_FIXTURES=1 — sample seeker ready', {
        user_id: demo.id, applications, saved,
      });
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
