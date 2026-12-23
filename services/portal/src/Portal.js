'use strict';
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const { Config } = require('./core/Config');
const { Logger } = require('./core/Logger');
const { Db } = require('./core/Db');
const { Cookies } = require('./core/Cookies');
const { Flash } = require('./core/Flash');
const { Photos } = require('./core/Photos');
const { buildMediaStore } = require('./core/MediaStore');
const { PropertyGeocode } = require('./core/PropertyGeocode');
const { MapsClient } = require('./core/MapsClient');
const { Http } = require('./core/Http');
const { HttpClient } = require('./core/HttpClient');
const { CircuitBreaker } = require('./core/CircuitBreaker');
const { SessionAuth } = require('./core/SessionAuth');
const { IdentityClient } = require('./core/IdentityClient');
const { NotifyClient } = require('./core/NotifyClient');
const { PayClient } = require('./core/PayClient');
const { InternalAuth } = require('./core/InternalAuth');
const { App } = require('./core/App');

const { TaxonomyRepository } = require('./repositories/TaxonomyRepository');
const { ListingRepository } = require('./repositories/ListingRepository');
const { PhotoRepository } = require('./repositories/PhotoRepository');
const { ApplicationRepository } = require('./repositories/ApplicationRepository');
const { NegotiationRepository } = require('./repositories/NegotiationRepository');
const { DemandRepository } = require('./repositories/DemandRepository');
const { PromotionRepository } = require('./repositories/PromotionRepository');
const { EventRepository } = require('./repositories/EventRepository');
const { PropertyRepository } = require('./repositories/PropertyRepository');
const { PropertyPhotoRepository } = require('./repositories/PropertyPhotoRepository');
const { BlockRepository } = require('./repositories/BlockRepository');
const { SupportRepository } = require('./repositories/SupportRepository');
const { HousingRepository } = require('./repositories/HousingRepository');
const { ListingQaRepository } = require('./repositories/ListingQaRepository');

const { TaxonomyService } = require('./services/TaxonomyService');
const { ListingService } = require('./services/ListingService');
const { PhotoService } = require('./services/PhotoService');
const { ChatService } = require('./services/ChatService');
const { ApplicationService } = require('./services/ApplicationService');
const { NegotiationService } = require('./services/NegotiationService');
const { PriceSuggestionService } = require('./services/PriceSuggestionService');
const { PriceInsightService } = require('./services/PriceInsightService');
const { PromotionService } = require('./services/PromotionService');
const { AvailabilityService } = require('./services/AvailabilityService');
const { PropertyService } = require('./services/PropertyService');
const { PropertyPhotoService } = require('./services/PropertyPhotoService');
const { DashboardService } = require('./services/DashboardService');
const { RentLedger } = require('./services/RentLedger');
const { MaintenanceService } = require('./services/MaintenanceService');
const { LeaseDeskService } = require('./services/LeaseDeskService');
const { AttentionCentre } = require('./services/AttentionCentre');
const { SupportService } = require('./services/SupportService');
const { HousingService } = require('./services/HousingService');
const { ListingQaService } = require('./services/ListingQaService');

const { PageController } = require('./controllers/PageController');
const { ListingController } = require('./controllers/ListingController');
const { PhotoController } = require('./controllers/PhotoController');
const { ApplicationController } = require('./controllers/ApplicationController');
const { NegotiationController } = require('./controllers/NegotiationController');
const { PromotionController } = require('./controllers/PromotionController');
const { PropertyController } = require('./controllers/PropertyController');
const { PropertyPhotoController } = require('./controllers/PropertyPhotoController');
const { AvailabilityController } = require('./controllers/AvailabilityController');
const { MaintenanceController } = require('./controllers/MaintenanceController');
const { LeasesController } = require('./controllers/LeasesController');
const { RentController } = require('./controllers/RentController');
const { SessionController } = require('./controllers/SessionController');
const { NotificationController } = require('./controllers/NotificationController');
const { InternalController } = require('./controllers/InternalController');
const { SupportController } = require('./controllers/SupportController');
const { HousingController } = require('./controllers/HousingController');
const { QaController } = require('./controllers/QaController');

/**
 * Composition root: builds core -> repositories -> services -> controllers, then registers the
 * whole portal route table. server.js only calls `new Portal().start()`.
 */
class Portal {
  constructor() {
    this.config = Config.load(path.join(__dirname, '..'));
    Logger.boot(this.config.service, this.config.env);
    /** Reference point for /api/ready's `uptime_s`. */
    this.startedAt = Date.now();

    this.db = new Db(this.config);
    this.cookies = new Cookies(this.config);
    this.flash = new Flash(this.config, this.cookies);
    /** CONTRACTS §7: where a listing photo's bytes live, chosen by CF_MEDIA_BACKEND. */
    this.media = buildMediaStore(this.config);
    this.photosCore = new Photos(this.config, this.media);

    const repos = {
      taxonomy: new TaxonomyRepository(this.db),
      listings: new ListingRepository(this.db),
      photos: new PhotoRepository(this.db),
      applications: new ApplicationRepository(this.db),
      // Hybrid pricing: the thread and its offers. One SQL home, like every other table here.
      negotiations: new NegotiationRepository(this.db),
      // Phase 2: the discount windows over a listing's asking price, and the rows §3's struck-through
      // figure is measured against (`ListingRepository.rentHistory`).
      promotions: new PromotionRepository(this.db),
      /**
       * Phase 3's demand read: `listings.listing_demand_event`, the rows `services/web` writes when a
       * signed-in seeker looks at or saves a unit. Read-only here on purpose — a suggestion tool that
       * could feed its own input would be a number the platform grew rather than one it observed.
       */
      demand: new DemandRepository(this.db),
      events: new EventRepository(this.db),
      properties: new PropertyRepository(this.db),
      propertyPhotos: new PropertyPhotoRepository(this.db),
      blocks: new BlockRepository(this.db),
      support: new SupportRepository(this.db),
      housing: new HousingRepository(this.db),
      // Web writes the public questions; this is the landlord's read of the same rows.
      qa: new ListingQaRepository(this.db),
    };
    this.repos = repos;

    /** @type {Map<string, CircuitBreaker>} one breaker per downstream peer (§9.2). */
    this.peers = new Map();
    const chatHttp = new HttpClient({
      baseUrl: this.config.urls.chatApi, name: 'chat',
      timeoutMs: this.config.httpTimeoutMs, breaker: this.#breaker('chat'),
    });
    /** §8.2: every maintenance read/write in portal goes through this client — never SQL. */
    const providerHttp = new HttpClient({
      baseUrl: this.config.urls.providerApi, name: 'provider',
      timeoutMs: this.config.httpTimeoutMs, breaker: this.#breaker('provider'),
    });
    /** §6: every user-facing moment in this service is delivered by the notify engine. */
    this.notify = new NotifyClient({ config: this.config });
    /**
     * docs/ops-lease-signing.md: the signing engine lives in ops, so lease work is an HTTP read/write
     * here and never SQL — the same rule §8.2 imposes on maintenance. The budget is its own setting rather
     * than `httpTimeoutMs` because a desk page has to fail inside a page render, while an uploaded scan is
     * streamed and gets `HttpClient`'s upload budget instead (see `LeaseDeskService.#send`).
     *
     * The breaker is registered under `ops`, so `/api/ready` reports a fast-failing signing peer in the same
     * words it uses for chat, provider and payments without this file naming it twice.
     */
    const opsHttp = new HttpClient({
      baseUrl: this.config.urls.opsApi, name: 'ops',
      timeoutMs: this.config.signing.timeoutMs, breaker: this.#breaker('ops'),
    });
    /**
     * CONTRACTS §8.4 and brief §5: the only way this service makes money exist is by asking
     * `services/payments` for a charge. `retries: 0` lives inside PayClient for a reason — a POST
     * that is answered twice is a seeker charged twice — and the breaker here is what /api/ready
     * reports when the money peer is failing fast.
     */
    const paymentsHttp = new HttpClient({
      baseUrl: this.config.pricing.payApi, name: 'payments',
      timeoutMs: Number(this.config.pricing.payTimeoutMs || this.config.httpTimeoutMs),
      retries: 0, breaker: this.#breaker('payments'),
    });
    this.pay = new PayClient({ config: this.config, http: paymentsHttp });
    /** CONTRACTS §7: the only way this service reaches a map, and the only way a browser reaches one. */
    this.maps = new MapsClient({ config: this.config });
    /** §8: identity is an HTTP read — this service has no grant on the account schema. */
    this.identity = new IdentityClient({ config: this.config });
    this.services = {
      taxonomy: new TaxonomyService({ taxonomy: repos.taxonomy }),
      chat: new ChatService({ config: this.config, http: chatHttp }),
      /** §5/§8.6 plus the job invoice: the desk moves work orders through provider and bills them
       *  through payments. `pay` is the same client the negotiation rail uses, so one service can
       *  raise a charge in exactly one way. */
      maintenance: new MaintenanceService({ config: this.config, http: providerHttp, notify: this.notify, pay: this.pay }),
      /**
       * The host's lease desk: this service's session, ops' state machine. A proxy rather than a service
       * of its own because the rules that decide what a host may do to a document live with the document
       * (§5 of the signing doc), and a second copy here would be a second authority for the same signature.
       */
      leases: new LeaseDeskService({ config: this.config, http: opsHttp }),
      events: repos.events,
    };
    this.services.availability = new AvailabilityService({
      db: this.db,
      blocks: repos.blocks,
      listings: repos.listings,
      properties: repos.properties,
      identity: this.identity,
    });
    this.services.listing = new ListingService({
      db: this.db,
      listings: repos.listings,
      photos: repos.photos,
      taxonomy: this.services.taxonomy,
      events: repos.events,
      identity: this.identity,
      config: this.config,
      // L4's date field is checked against the calendar before it is written, so the listing save
      // needs the one place that knows what "free" means.
      availability: this.services.availability,
      // ...and L4's property select writes listings.property_id, so the same save asks the
      // portfolio whose building it is.
      properties: repos.properties,
    });
    this.services.photo = new PhotoService({
      config: this.config,
      photos: this.photosCore,
      photosRepo: repos.photos,
      listings: repos.listings,
    });
    this.services.application = new ApplicationService({
      db: this.db,
      applications: repos.applications,
      events: repos.events,
      chat: this.services.chat,
      identity: this.identity,
      notify: this.notify,
      config: this.config,
      // An acceptance opens the stay in the service that owns rent (CONTRACTS §8.4), so the same
      // PayClient that raises a holding fee is the one that raises `lease`, and the landlord's /rent
      // page reads back exactly what was written there. Both are optional by design: a service built
      // without them still decides applications, it just cannot bill anyone.
      pay: this.pay,
      negotiations: repos.negotiations,
    });
    /**
     * Hybrid pricing (docs/hybrid-pricing-brief.md). One module owns rounds, turn expiry, the
     * auto-accept/auto-reject rules, the price lock into the application, the holding-fee call, the
     * notices and the chat card — and it is reached by the landlord's pages here and by
     * `services/web` over /internal/negotiations, so a seeker's counter and a landlord's counter
     * cannot grow into two rule sets.
     */
    this.services.negotiation = new NegotiationService({
      db: this.db,
      negotiations: repos.negotiations,
      applications: repos.applications,
      events: repos.events,
      notify: this.notify,
      chat: this.services.chat,
      pay: this.pay,
      identity: this.identity,
      config: this.config,
      // Pricing settings are saved through the listing's own validator, which is the one path that
      // knows a live unit's rent rise goes back for staff review.
      listingService: this.services.listing,
    });
    /**
     * Phase 2's discount windows (brief §3). A promotion never writes `rent_zar`: it is a dated window
     * over it, and the price a seeker is allowed to read is decided here — against the landlord's own
     * private floor for the live case, and against `listing_price_history` for whether the old figure
     * may be struck through. Both the landlord's page and `services/web`'s card ask this one module.
     */
    this.services.promotion = new PromotionService({
      db: this.db,
      listings: repos.listings,
      promotions: repos.promotions,
      events: repos.events,
      config: this.config,
    });
    /**
     * Phase 3's suggestion tool (brief §6). It reads the seeker's own attention rows and the unit's own
     * price history, works the documented arithmetic out in `models/PriceSuggestion`, and writes nothing
     * at all except through `NegotiationService.savePricing` when a landlord presses apply — which is
     * the same door the pricing screen uses, so a suggested rent meets the validator, the tier rules and
     * the live-unit review transition exactly like a typed one, and `rent_zar` keeps one writer.
     */
    this.services.suggestion = new PriceSuggestionService({
      config: this.config,
      demand: repos.demand,
      listings: repos.listings,
      listingService: this.services.listing,
      negotiationService: this.services.negotiation,
    });
    /**
     * Phase 4's insight read (brief §9). It runs the same ownership door as the suggestion above, reads
     * the unit's own offer outcomes, agreements, price trail and application statuses, and hands the
     * pricing screen numbers about what has already happened rather than a price to move. It writes
     * nothing, and it is given no repository that could make it do so — no `promotions`, no
     * `negotiationService`, no `listingService` write path.
     */
    this.services.insights = new PriceInsightService({
      config: this.config,
      demand: repos.demand,
      listings: repos.listings,
      applications: repos.applications,
      negotiations: repos.negotiations,
      listingService: this.services.listing,
    });
    this.services.property = new PropertyService({
      properties: repos.properties,
      availability: this.services.availability,
      photos: this.photosCore,
      // A material edit to a building sends its live units back for review, and that transition
      // belongs to ListingService — the only path that writes status history and the platform event.
      db: this.db,
      listingService: this.services.listing,
      // Deleting the building cascades its photo rows away; the rows are only half of a photo.
      propertyPhotos: repos.propertyPhotos,
    });
    // The building's own gallery: same cap, same media pipeline, one parent table swapped for the
    // other — so the two photo lanes cannot drift into two different rules for one landlord.
    this.services.propertyPhotos = new PropertyPhotoService({
      config: this.config,
      photos: this.photosCore,
      propertyPhotos: repos.propertyPhotos,
      properties: repos.properties,
    });
    this.services.dashboard = new DashboardService({
      listings: repos.listings,
      applications: this.services.application,
      events: repos.events,
      propertyService: this.services.property,
    });
    /**
     * The host's rent page reads the ledger `services/payments` computes — never one portal builds
     * from charge rows it has no grant on. Listing labels come from this service's own SQL (scoped to
     * the host) and guest names from the identity API, so a stay reads as "Naledi · Flat 3" rather
     * than two numbers.
     */
    this.services.rent = new RentLedger({
      pay: this.pay,
      listings: repos.listings,
      identity: this.identity,
      config: this.config,
    });
    /**
     * The dashboard's one question — "what needs me today?" — answered from the three reads that
     * already exist: the rent ledger, the application counts, and provider's request list. It adds
     * no table and no arithmetic: the money is payments' statement, the leases are the stays on it.
     */
    this.services.attention = new AttentionCentre({
      applications: this.services.application,
      rent: this.services.rent,
      maintenance: this.services.maintenance,
      // Public questions on the landlord's listings, read from the same table web writes.
      questions: new ListingQaService({ qaRepo: repos.qa }),
    });
    /**
     * The platform's own help desk (§15). Kept apart from `maintenance` on purpose: this is a
     * customer of AccoFinder asking AccoFinder, not a tenant reporting a broken tap to a landlord.
     */
    this.services.support = new SupportService({ support: repos.support });
    /**
     * Phase 3's bedroom inventory and the tenancies that hang off it. The rules that must hold are in
     * the database (one live allocation per bed, one per student, a bed belongs to its room); this
     * service owns the judgement calls on top and never writes an "occupied" flag — the bed_state view
     * answers that. Money is not computed here: a stay's rent is read from payments by the same client
     * the application acceptance used to open it.
     */
    this.services.housing = new HousingService({ housing: repos.housing, pay: this.pay });

    this.auth = new SessionAuth({ config: this.config, cookies: this.cookies, identity: this.identity });

    this.controllers = {
      pages: new PageController({
        config: this.config,
        dashboardService: this.services.dashboard,
        attentionService: this.services.attention,
        chatService: this.services.chat,
        listingService: this.services.listing,
        photoService: this.services.photo,
        applicationService: this.services.application,
        availabilityService: this.services.availability,
        propertyService: this.services.property,
        taxonomyService: this.services.taxonomy,
        // L7's acceptance form asks which free bed the applicant takes, so the page reads the same
        // inventory the decision will write to.
        housingService: this.services.housing,
        LISTING_STATUSES: ['draft', 'submitted', 'live', 'rejected', 'deactivated'],
      }),
      listings: new ListingController({
        config: this.config,
        listingService: this.services.listing,
        photoService: this.services.photo,
        taxonomyService: this.services.taxonomy,
        // L4 re-renders with its property block and its next-free line intact after a refused save,
        // so the controller reads both the portfolio and the calendar.
        propertyService: this.services.property,
        availabilityService: this.services.availability,
      }),
      photos: new PhotoController({
        config: this.config,
        photos: this.photosCore,
        photoService: this.services.photo,
        listingService: this.services.listing,
      }),
      applications: new ApplicationController({
        applicationService: this.services.application,
        listingService: this.services.listing,
        availabilityService: this.services.availability,
        // An acceptance places the person into a free bed, so the decision cannot be recorded before
        // the room is read. Optional in the constructor so a Kernel without housing still decides —
        // it simply accepts without placing, which is the state this module was in before Phase 3.
        housingService: this.services.housing,
      }),
      negotiations: new NegotiationController({
        config: this.config,
        negotiationService: this.services.negotiation,
        listingService: this.services.listing,
        // §6's suggestion panel is part of the pricing screen, so it hangs off the controller that
        // renders that screen — one page, one render path, and the panel cannot be shown without the
        // pricing rules it is measured against.
        suggestionService: this.services.suggestion,
        // §9's measures belong to the same screen as §6's suggestion, for the same reason: a landlord
        // who is being told a price to consider is the reader who needs to see what their current price
        // has already done. One read per page render, and the panel cannot appear without the pricing
        // rules it is measured beside.
        insightService: this.services.insights,
      }),
      promotions: new PromotionController({
        config: this.config,
        promotionService: this.services.promotion,
        listingService: this.services.listing,
      }),
      properties: new PropertyController({
        config: this.config,
        propertyService: this.services.property,
        // L3's `Use this address`. A read-only lookup that writes nothing, so it hangs off the
        // controller rather than the service that owns the row. The shared map service goes first
        // when it is running; the free direct lookup is its fallback.
        geocoder: new PropertyGeocode(this.config, { maps: this.maps }),
        // L3's typeahead and map: a browser asks this service, and only this service asks the map.
        maps: this.maps,
        // L2's `shared for this property` band is a block on the page, so the page reads the gallery
        // (3-states/01 §L2) — no second photo screen.
        propertyPhotoService: this.services.propertyPhotos,
      }),
      propertyPhotos: new PropertyPhotoController({
        config: this.config,
        photos: this.photosCore,
        propertyPhotoService: this.services.propertyPhotos,
      }),
      availability: new AvailabilityController({
        propertyService: this.services.property,
        availabilityService: this.services.availability,
      }),
      rent: new RentController({
        config: this.config,
        rentLedger: this.services.rent,
        // The retry that opens a stay lives with the application it belongs to, so it re-uses that
        // service's ownership check instead of inventing a second one here.
        applicationService: this.services.application,
      }),
      maintenance: new MaintenanceController({
        maintenance: this.services.maintenance,
        // §7: an invitation and a host-raised job both name a building, and `listings.property` is this
        // service's own table — the picker is read here rather than passed through the provider client.
        propertyService: this.services.property,
      }),
      support: new SupportController({ support: this.services.support }),
      /**
       * `/leases` — the host's own signing desk, rendered from `shared/ui/views/leases/` in this service's
       * chrome. It is built unconditionally and mounted conditionally (`config.signing.enabled`), because a
       * controller that exists but is unreachable is a different fact from one that was never composed, and
       * the route table below is the place that decision is visible.
       */
      leases: new LeasesController({
        config: this.config,
        leases: this.services.leases,
        // The desk's property select is portal's own portfolio: `listings.property` is this service's table,
        // and ops resolves the same rows for the same landlord, so one id means one building on both desks.
        propertyService: this.services.property,
      }),
      qa: new QaController({
        config: this.config,
        listingService: this.services.listing,
        qa: new ListingQaService({ qaRepo: repos.qa }),
      }),
      housing: new HousingController({
        housing: this.services.housing,
        // The housing pages sit under a building it has to recognise, so it reads the portfolio
        // through the module that already proves ownership.
        propertyService: this.services.property,
      }),
      session: new SessionController({
        config: this.config,
        auth: this.auth,
        cookies: this.cookies,
      }),
      notifications: new NotificationController({ config: this.config, notify: this.notify }),
      internal: new InternalController({
        config: this.config,
        listingService: this.services.listing,
        taxonomyService: this.services.taxonomy,
        photoService: this.services.photo,
        photos: this.photosCore,
        listings: repos.listings,
        // §8.1 `GET /internal/properties/:id`: provider asks this service who owns a building,
        // because `listings.property` is portal's table and a contract or a host-raised job is
        // about the place rather than a unit in it.
        properties: repos.properties,
      }),
    };

    this.internalAuth = new InternalAuth({ config: this.config, logger: Logger });

    this.app = new App(this.config, { flash: this.flash });
    this.app.express.use(this.auth.attach());
    this.#registerRoutes();
    this.app.mountErrorHandling();
  }

  /**
   * Middlewares: HTML pages need a host session; /api/* answers in JSON or 403 page style.
   *
   * Two gates, in this order, because they answer two different questions and go stale on two different clocks.
   * `requireLandlord()` asks whether the account holds the host desk and may reply from the 60 s identity cache;
   * `requireStepUp()` asks whether *this session* has answered the second factor, and calls the account service
   * every time (docs/roles-applications-contracts-brief.md §4). Folding the second into the first would have made
   * a completed verification bounce the member back to the code screen until the cache expired, and would have
   * kept the desk open for a minute after a logout — a cached answer is exactly wrong for a fact that changes the
   * moment somebody types a code.
   *
   * `sensitivePageGuard` is brief §4's last clause: the few routes that destroy a record or end a relationship
   * ask the factor again, and accept it only if it was answered within CF_STEP_UP_FRESH_MINUTES.
   */
  get hostGuard() { return [this.auth.requireLandlord()]; }

  get pageGuard() { return [...this.hostGuard, this.auth.requireStepUp()]; }

  get sensitivePageGuard() { return [...this.hostGuard, this.auth.requireStepUp({ fresh: true })]; }

  get apiGuard() { return [Http.markApi, Http.ajaxGuard, this.auth.requireLandlordApi(), this.auth.requireStepUp()]; }

  /** The JSON twin of `sensitivePageGuard`, so a destructive call cannot walk in through the API door that the
   *  screen itself does not use. */
  get sensitiveApiGuard() { return [Http.markApi, Http.ajaxGuard, this.auth.requireLandlordApi(), this.auth.requireStepUp({ fresh: true })]; }

  /** One breaker per peer, so a dead chat cannot stop provider from being tried (§9.2). */
  #breaker(name) {
    if (!this.peers.has(name)) {
      this.peers.set(name, new CircuitBreaker({
        name, threshold: this.config.breakerThreshold, openMs: this.config.breakerOpenMs, logger: Logger,
      }));
    }
    return this.peers.get(name);
  }

  /** Who is failing fast right now, for /api/ready (§9.2). */
  peerStatus() {
    const out = {};
    for (const [name, breaker] of this.peers) {
      // The state name, not a blanket "circuit_open": a peer whose recovery probe is
      // still in flight is a different thing to read at 03:00 than one being refused.
      out[name] = breaker.state === 'closed' ? 'ok' : `${breaker.state} (${breaker.lastProblem})`;
    }
    return Object.assign(out, this.notify.peerStatus());
  }

  #registerRoutes() {
    const router = express.Router();
    const c = this.controllers;
    /** Express calls handlers with `this` unbound, so bind each one to its controller. */
    const handler = (controller, name) => Http.wrap(controller[name].bind(controller));
    const pages = (route, controller, name, method = 'get') => router[method](route, ...this.pageGuard, handler(controller, name));
    const api = (route, controller, name, method = 'get') => router[method](route, ...this.apiGuard, handler(controller, name));
    const form = (route, controller, name, method = 'post') => router[method](route, ...this.pageGuard, handler(controller, name));
    /**
     * The destructive few, named one line each rather than matched by a rule so the list is the documentation.
     * Brief §4 asks for the factor again on "designated sensitive actions"; what qualifies here is an action that
     * cannot be taken back by editing the screen afterwards — a building and its rooms gone, a bed and the
     * allocation standing on it gone, a property and its photos and the enquiries standing on it gone, a trade's
     * access to the host's properties ended, a tenancy closed early. Nothing else: deciding an application or
     * saving a price is a day's work, and neither is lifting a block or handing back a photo, both of which the
     * host can simply do again. Stopping a host six times a day to type six digits is not protection, it is a
     * reason to leave the desk. Each of these is paired with its /api twin where one exists, because the door
     * is the guard and not the button.
     */
    const sensitiveForm = (route, controller, name, method = 'post') => (
      router[method](route, ...this.sensitivePageGuard, handler(controller, name))
    );
    const sensitiveApi = (route, controller, name, method = 'delete') => (
      router[method](route, ...this.sensitiveApiGuard, handler(controller, name))
    );

    // ---- liveness + identity (navbar.js calls /api/me on every page) -------------------------
    /**
     * These probes run without a session — a load balancer has no cookie — so what they answer
     * is scoped to the question a probe asks. The identity cache's hit rate, how many uploaded
     * files exist, which storage backend holds the photos and the sentence a failed connection
     * produced are the operator's view of the same service, and they go out only to a caller
     * carrying CONTRACTS §8's secret, compared in constant time.
     * @param {{headers?:object}} req
     * @returns {boolean}
     */
    const isOperator = (req) => {
      const expected = this.config.internalSecret;
      if (!expected) return false;
      const given = String((req.headers && req.headers['x-internal-token']) || '');
      if (!given || given.length !== expected.length) return false;
      return crypto.timingSafeEqual(Buffer.from(given, 'utf8'), Buffer.from(expected, 'utf8'));
    };
    /** CONTRACTS §4: no auth, no DB — the platform health probe. */
    router.get('/api/health', (req, res) => res.json({ status: 'ok', service: this.config.service }));
    router.get('/health', Http.wrap(async (req, res) => {
      const dbUp = await this.db.health().catch(() => false);
      const body = {
        service: this.config.service,
        status: dbUp ? 'ok' : 'degraded',
        db: dbUp,
      };
      if (isOperator(req)) {
        body.session_cache = this.auth.stats;
        body.uploads = await this.photosCore.storedCount();
      }
      res.status(dbUp ? 200 : 503).json(body);
    }));
    /**
     * GET /api/ready — dependency detail, per DEPLOYMENT §6. Only portal's own database
     * answers 503: an unreachable account service degrades the pages that need a live
     * session while the rest still render, so a load balancer must not drop this
     * instance for a peer outage — that would take working capacity with it (§9.2).
     *
     * Every public check is one of a few state words; `problems` carries what produced them and
     * is operator-only, because a driver message quotes the host, the port and the role.
     */
    router.get('/api/ready', Http.wrap(async (req, res) => {
      const operator = isOperator(req);
      const checks = { database: 'unknown', identity: 'unknown' };
      const problems = {};
      let detail = 'ready';
      try {
        await this.db.health();
        checks.database = 'ok';
      } catch (err) {
        problems.database = (err && err.message) || 'unreachable';
        checks.database = 'unreachable';
        detail = 'not_ready';
      }
      // The account probe rides the identity breaker, so an open circuit says so here in
      // the same words the other peers use rather than as a timeout to be interpreted.
      try {
        const { status } = await this.identity.http.get('/healthz');
        checks.identity = status < 500 ? 'ok' : 'unreachable';
        if (status >= 500) problems.identity = `account answered ${status}`;
      } catch (err) {
        const breaker = this.identity.http.breaker;
        if (breaker && breaker.isBroken()) {
          checks.identity = 'circuit_open';
          problems.identity = `circuit_open (${breaker.lastProblem})`;
        } else {
          checks.identity = 'unreachable';
          problems.identity = (err && err.message) || 'unreachable';
        }
      }
      // A tripped breaker is a degradation, never a reason to leave the load balancer:
      // the feature around that peer is serving its fallback (§9.2).
      for (const [peer, state] of Object.entries(this.peerStatus())) {
        if (state === 'ok') {
          checks[peer] = 'ok';
          continue;
        }
        const [word, ...rest] = String(state).split(' (');
        checks[peer] = word === 'closed' ? 'ok' : word;
        if (rest.length) problems[peer] = String(state);
        if (detail === 'ready') detail = 'degraded';
      }
      if (detail === 'ready' && checks.identity !== 'ok') detail = 'degraded';

      const body = {
        status: detail,
        service: this.config.service,
        checks,
        uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
      };
      if (operator) {
        // Not a probe: which backend holds the photos, and the origin a browser must be
        // able to reach for them. Wrong here means an unreachable <img src> everywhere.
        body.media = this.media.describe();
        /*
         * The signing peer's own counters, for the same reason media is here: when a host says "the desk is
         * empty", `ops: circuit_open` next to `meta_cached: true` and four failed reads is a different diagnosis
         * from a breaker that never opened. Nothing in it is a secret — no token, no document id, no signer — and
         * it is absent for every caller that is not carrying CONTRACTS §8's.
         */
        if (this.config.signing.enabled) body.signing = this.services.leases.health();
        if (Object.keys(problems).length) body.problems = problems;
      }
      res.status(detail === 'not_ready' ? 503 : 200).json(body);
    }));
    router.get('/api/me', handler(c.session, 'me'));
    router.post('/api/logout', handler(c.session, 'logout'));
    router.post('/logout', handler(c.session, 'logoutHtml'));
    // The shared navbar bell polls these on every portal page (§9 one bell).
    api('/api/notifications', c.notifications, 'bell');
    api('/api/notifications/read', c.notifications, 'read', 'post');

    // ---- pages -------------------------------------------------------------------------------
    pages('/', c.pages, 'dashboard');
    pages('/properties', c.properties, 'index');
    // Before /properties/:id: that route would otherwise swallow /properties/new as a property id.
    pages('/properties/new', c.properties, 'form');
    pages('/properties/:id', c.properties, 'show');
    pages('/properties/:id/edit', c.properties, 'editForm');
    pages('/availability', c.availability, 'index');
    pages('/listings', c.pages, 'listings');
    pages('/listings/new', c.pages, 'newListing');
    pages('/listings/:id/edit', c.pages, 'editListing');
    pages('/listings/:id/photos', c.pages, 'photos');
    pages('/applications', c.pages, 'applications');
    pages('/applications/:id', c.pages, 'application');

    // ---- hybrid pricing: the offers desk, one thread, one unit's pricing (brief §2–§4) --------
    pages('/negotiations', c.negotiations, 'index');
    pages('/negotiations/:id(\\d+)', c.negotiations, 'show');
    pages('/listings/:id(\\d+)/pricing', c.negotiations, 'pricing');

    // ---- phase 2: scheduled discounts on one unit (brief §3) --------------------------------
    pages('/listings/:id(\\d+)/promotions', c.promotions, 'index');

    // ---- public questions on one unit: answer in place, hide or reveal ----------------------
    // The conversation is written on www; this screen is where the landlord reads all of it,
    // including the posts they have hidden. Numeric ids, so /listings/new can never match here.
    pages('/listings/:id(\\d+)/questions', c.qa, 'index');
    form('/listings/:id(\\d+)/questions/:postId(\\d+)/reply', c.qa, 'reply');
    form('/listings/:id(\\d+)/questions/:postId(\\d+)/hide', c.qa, 'hide');
    form('/listings/:id(\\d+)/questions/:postId(\\d+)/reveal', c.qa, 'reveal');

    // ---- rent: the host's ledger, and the retry that opens a stay ---------------------------
    pages('/rent', c.rent, 'index');
    api('/api/rent', c.rent, 'api');

    // ---- maintenance desk (§5 loop: approve -> assign -> confirm) ---------------------------
    pages('/maintenance', c.maintenance, 'index');
    pages('/providers', c.maintenance, 'directory');
    api('/api/maintenance', c.maintenance, 'api');
    form('/maintenance/:id/decide', c.maintenance, 'decide');
    form('/maintenance/:id/assign', c.maintenance, 'assign');
    // Idempotent in payments (a job with an invoice reports that invoice), so the retry door a host
    // sees when a close-out could not reach the billing service is safe to press twice.
    form('/maintenance/:id(\\d+)/invoice', c.maintenance, 'invoice');
    /*
     * One job on its own page, because a resident's report arrives with photographs and a clip, and a card
     * in a queue is not a screen anybody can triage from (db/migrations/2026-12-18-issue-thread.sql).
     * Numeric ids, so `/maintenance/new` posted from the desk above can never land here.
     *
     * The reply route deliberately carries no upload middleware: portal's photo routes parse a body, this one
     * forwards a stream. Buffering a host's 25 MB clip on the core that renders the desk is the same mistake
     * twice, and provider owns the file rules anyway — so an error the host sees is provider's sentence, and
     * the form must therefore be `multipart/form-data` with its target fixed to this page rather than a `next`
     * field carried inside a body nothing on this side reads.
     */
    pages('/maintenance/:id(\\d+)', c.maintenance, 'show');
    form('/maintenance/:id(\\d+)/reply', c.maintenance, 'reply');
    form('/maintenance/:id(\\d+)/files/:attachment(\\d+)/delete', c.maintenance, 'deleteFile');

    // ---- §7: the host's own providers, and the work they raise for themselves ----------------
    // `/providers` finds somebody, `/contracts` is the record of who agreed. The two are separate pages
    // because the two questions are different ("who could do this" vs "who is mine"), and the invite
    // lives on the first so a host never has to leave the directory to act on it.
    pages('/contracts', c.maintenance, 'contracts');
    form('/providers/invite', c.maintenance, 'invite');
    // Ends a trade's access to everything this host has listed. Brief §4's second factor, asked again.
    sensitiveForm('/contracts/:id(\\d+)/revoke', c.maintenance, 'revoke');
    form('/maintenance/new', c.maintenance, 'raiseJob');

    // ---- platform support: our own help desk, not a tenant's maintenance request (§15) --------
    pages('/support', c.support, 'index');
    pages('/support/:id(\\d+)', c.support, 'show');
    api('/api/support', c.support, 'api');
    form('/support', c.support, 'create');
    form('/support/:id(\\d+)/reply', c.support, 'reply');
    form('/support/:id(\\d+)/close', c.support, 'close');
    form('/support/:id(\\d+)/reopen', c.support, 'reopen');

    // ---- housing: bedroom inventory, allocations desk, tenant register, placement papers -------
    // Fixed paths before the id routes for the same reason /properties/new is ordered that way.
    pages('/housing', c.housing, 'index');
    pages('/housing/allocations', c.housing, 'allocations');
    pages('/housing/tenants', c.housing, 'tenants');
    pages('/housing/allocations/:id(\\d+)', c.housing, 'allocation');
    pages('/housing/documents/:id(\\d+)', c.housing, 'document');
    pages('/housing/properties/:id(\\d+)', c.housing, 'property');
    pages('/housing/rooms/:id(\\d+)', c.housing, 'room');
    form('/housing/buildings', c.housing, 'addBuilding');
    sensitiveForm('/housing/buildings/:id(\\d+)/delete', c.housing, 'deleteBuilding');
    form('/housing/floors', c.housing, 'addFloor');
    sensitiveForm('/housing/floors/:id(\\d+)/delete', c.housing, 'deleteFloor');
    form('/housing/rooms/:id(\\d+)/placement', c.housing, 'placeRoom');
    form('/housing/rooms/:id(\\d+)/beds', c.housing, 'addBed');
    form('/housing/beds/:id(\\d+)/state', c.housing, 'bedState');
    sensitiveForm('/housing/beds/:id(\\d+)/delete', c.housing, 'deleteBed');
    form('/housing/allocations', c.housing, 'allocate');
    form('/housing/allocations/:id(\\d+)/confirm', c.housing, 'confirm');
    sensitiveForm('/housing/allocations/:id(\\d+)/cancel', c.housing, 'cancel');
    form('/housing/allocations/:id(\\d+)/transfer', c.housing, 'transfer');
    form('/housing/allocations/:id(\\d+)/check-in', c.housing, 'checkIn');
    form('/housing/allocations/:id(\\d+)/check-out', c.housing, 'checkOut');
    form('/housing/allocations/:id(\\d+)/review', c.housing, 'review');
    form('/housing/allocations/:id(\\d+)/documents', c.housing, 'issueDocument');

    /*
     * ---- lease signing: the host's own desk (§ docs/ops-lease-signing.md) ----------------------
     *
     * One flag, one block. `CF_SIGNING_ENABLED=0` takes the whole feature out of the route table *and* out of the
     * sidebar, because a tile that leads to a 404 is worse than a missing tile, and this is the console a host
     * cannot work around: if the signing peer is not there, the desk should not pretend to be.
     *
     * Pages and form posts use `pageGuard`, matching ops' own console rather than inventing a third rule for the
     * same document. The JSON surface uses `apiGuard`, which is what `shared/ui/signing/signing.js` sends
     * `X-Requested-With: fetch` to satisfy on every write.
     *
     * `/leases/new` is ordered before `/leases/:id` for the reason every other fixed path here is: "new" parses as
     * neither a number nor a route this desk knows, and a table that depends on match order is a bug waiting for
     * the next word.
     */
    if (this.config.signing.enabled) {
      pages('/leases', c.leases, 'index');
      pages('/leases/new', c.leases, 'newForm');
      pages('/leases/:id(\\d+)', c.leases, 'show');
      /**
       * Two byte reads that live under `/api` only because the shared view builds their URL from `deskApi`, and are
       * mounted as pages on purpose: pdf.js asks for them with a plain `fetch`, and a host whose session lapsed
       * needs the login redirect every other page on this console gives them, not a JSON envelope rendered as a
       * blank page.
       */
      pages('/api/leases/:id(\\d+)/source.pdf', c.leases, 'sourcePdf');
      pages('/api/leases/:id(\\d+)/executed.pdf', c.leases, 'executedPdf');

      form('/leases', c.leases, 'create');
      /**
       * The scan, streamed to ops without being read here (`LeaseDeskService.upload`). No upload middleware on
       * this route for the same reason `/maintenance/:id/reply` carries none: portal's JSON and form parsers do
       * not match a multipart body, so the bytes are still on the socket when the handler runs, and the file rules
       * — size, MIME, page count — belong to the service that stores the document. Buffering a host's 25 MB scan
       * on the core that renders their desk would make this service hold a copy of a lease it has no grant on.
       */
      form('/leases/:id(\\d+)/document', c.leases, 'upload');
      form('/leases/:id(\\d+)/generate', c.leases, 'generate');
      form('/leases/:id(\\d+)/details', c.leases, 'details');
      form('/leases/:id(\\d+)/party', c.leases, 'addParty');
      form('/leases/:id(\\d+)/party/:signerId(\\d+)/remove', c.leases, 'removeParty');
      /* Mints a link and re-renders the desk with it: the token exists in this response and nowhere else, so a
         redirect cannot carry it and a query parameter would log it. */
      form('/leases/:id(\\d+)/party/:signerId(\\d+)/link', c.leases, 'partyLink');
      form('/leases/:id(\\d+)/send', c.leases, 'send');
      form('/leases/:id(\\d+)/remind', c.leases, 'remind');
      form('/leases/:id(\\d+)/void', c.leases, 'voidDocument');
      form('/leases/:id(\\d+)/delete', c.leases, 'discard');

      /**
       * The JSON surface the browser desk drives, registered from the one list the controller keeps
       * (`LeasesController.JSON_SURFACE`) rather than twelve lines here. Every path reaches the same `proxy`
       * handler, which rebuilds ops' `/agreements…` sub-path from `req.path` and refuses anything that did not come
       * through this table — so adding a route without adding it to the list gets nothing proxied, and the list
       * cannot be walked into another service's internal API.
       */
      for (const [verb, tail] of LeasesController.JSON_SURFACE) {
        router[verb](`${LeasesController.API_MOUNT}${tail}`, ...this.apiGuard, handler(c.leases, 'proxy'));
      }
    }

    // ---- HTML form actions (302 + flash, or the form re-rendered with .cf-form-error) --------
    form('/listings', c.listings, 'create');
    form('/listings/:id/save', c.listings, 'update');
    form('/listings/:id/submit', c.listings, 'submit');
    form('/listings/:id/deactivate', c.listings, 'deactivate');
    form('/listings/:id/reactivate', c.listings, 'reactivate');
    form('/listings/:id/photos', c.photos, 'upload');
    form('/photos/:id/delete', c.photos, 'destroy');
    form('/properties/:id/photos', c.propertyPhotos, 'upload');
    form('/property-photos/:id/delete', c.propertyPhotos, 'destroy');
    form('/applications/:id/decision', c.applications, 'decide');
    form('/applications/:id/chat', c.applications, 'chat');
    // Idempotent by the lease's own unique pair, which is what makes a retry safe to offer a host.
    form('/applications/:id(\\d+)/lease', c.rent, 'openLedger');
    form('/negotiations/:id(\\d+)/decide', c.negotiations, 'decide');
    form('/listings/:id(\\d+)/pricing', c.negotiations, 'savePricing');
    // §6's apply, next to the screen that printed the figure. A different path from the pricing save on
    // purpose: this one takes no rent from the browser — it recomputes the suggestion and writes that.
    form('/listings/:id(\\d+)/pricing/suggestion', c.negotiations, 'applySuggestion');
    form('/listings/:id(\\d+)/promotions', c.promotions, 'create');
    // An edit and a cancel both key on the window, not on the unit: the landlord pressed a button on a
    // row, and the row already knows which listing it discounts.
    form('/promotions/:id(\\d+)/save', c.promotions, 'update');
    form('/promotions/:id(\\d+)/cancel', c.promotions, 'cancel');
    form('/properties', c.properties, 'create');
    form('/properties/geocode', c.properties, 'geocode');
    form('/properties/:id/geocode', c.properties, 'geocode');
    form('/properties/:id/save', c.properties, 'update');
    // §4's list, and the one that was missing from it: unlike a block or a photo, nothing here is undoable
    // from this screen afterwards.
    sensitiveForm('/properties/:id/delete', c.properties, 'remove');
    form('/listings/:id/property', c.properties, 'setParent');
    form('/listings/:id/blocks', c.availability, 'saveBlock');
    form('/blocks/:id/remove', c.availability, 'removeBlock');
    form('/listings/:id/availability/publish', c.availability, 'publish');

    // ---- JSON API (CONTRACTS §4, X-Requested-With: fetch guarded) ----------------------------
    api('/api/taxonomy', c.listings, 'taxonomy');
    api('/api/dashboard', c.pages, 'apiDashboard');
    api('/api/properties', c.properties, 'apiIndex');
    api('/api/properties', c.properties, 'create', 'post');
    // Before /api/properties/:id, the same reason /properties/new is (delta §20): "geocode" is not a
    // property id, and a route order that lets a param route see it turns the button into a 400.
    api('/api/properties/geocode', c.properties, 'geocode', 'post');
    // L3's address typeahead. A signed-in landlord only; the map service meters the vendor spend.
    api('/api/addresses/search', c.properties, 'addressSearch');
    api('/api/properties/:id', c.properties, 'apiShow');
    api('/api/properties/:id', c.properties, 'update', 'put');
    sensitiveApi('/api/properties/:id', c.properties, 'remove', 'delete');
    api('/api/properties/:id/availability', c.availability, 'apiProperty');
    api('/api/properties/:id/photos', c.propertyPhotos, 'list');
    api('/api/properties/:id/photos', c.propertyPhotos, 'upload', 'post');
    api('/api/listings/:id/availability', c.availability, 'apiListing');
    api('/api/listings/:id/blocks', c.availability, 'saveBlock', 'post');
    api('/api/listings/:id/availability/publish', c.availability, 'publish', 'post');
    api('/api/blocks/:id', c.availability, 'removeBlock', 'delete');
    api('/api/listings/:id/property', c.properties, 'setParent', 'put');
    api('/api/listings/mine', c.listings, 'mine');
    api('/api/listings/:id/applications', c.applications, 'forListing');
    api('/api/listings/:id/photos', c.photos, 'list');
    api('/api/listings/:id', c.listings, 'show');
    api('/api/listings', c.listings, 'create', 'post');
    api('/api/listings/:id', c.listings, 'update', 'put');
    api('/api/listings/:id/submit', c.listings, 'submit', 'post');
    api('/api/listings/:id/deactivate', c.listings, 'deactivate', 'post');
    api('/api/listings/:id/reactivate', c.listings, 'reactivate', 'post');
    api('/api/listings/:id/photos', c.photos, 'upload', 'post');
    api('/api/applications', c.applications, 'mine');
    api('/api/applications/:id', c.applications, 'show');
    api('/api/applications/:id/identity', c.applications, 'identity');
    api('/api/applications/:id/decision', c.applications, 'decide', 'put');
    api('/api/negotiations', c.negotiations, 'mine');
    api('/api/negotiations/:id(\\d+)', c.negotiations, 'showApi');
    api('/api/negotiations/:id(\\d+)/decide', c.negotiations, 'decide', 'put');
    api('/api/listings/:id(\\d+)/pricing', c.negotiations, 'savePricing', 'put');
    api('/api/listings/:id(\\d+)/promotions', c.promotions, 'mine');
    api('/api/listings/:id(\\d+)/promotions', c.promotions, 'create', 'post');
    api('/api/promotions/:id(\\d+)', c.promotions, 'update', 'put');
    api('/api/promotions/:id(\\d+)/cancel', c.promotions, 'cancel', 'post');
    // §7's price trail, read back on the pricing screen and by a phone.
    api('/api/listings/:id(\\d+)/price-history', c.listings, 'priceHistory');
    // §6's arithmetic as data, and the same one press, for a phone. The read is a GET because the
    // answer is recomputed on every call and nothing about looking at it changes a price.
    api('/api/listings/:id(\\d+)/pricing/suggestion', c.negotiations, 'suggestion');
    api('/api/listings/:id(\\d+)/pricing/suggestion/apply', c.negotiations, 'applySuggestion', 'post');
    api('/api/photos/:id', c.photos, 'destroy', 'delete');
    api('/api/property-photos/:id', c.propertyPhotos, 'destroy', 'delete');

    // ---- internal domain API (CONTRACTS §8.1/§8.3): token guard, never a cookie --------------
    /** Other services read and move listings through here — no listings SQL lives outside portal. */
    const internal = (route, name, method = 'get', controller = c.internal) => {
      router[method](route, Http.markApi, this.internalAuth.middleware(), handler(controller, name));
    };
    internal('/internal/taxonomy', 'taxonomy');
    internal('/internal/listings', 'search');
    internal('/internal/listings', 'create', 'post');
    internal('/internal/listings/:id(\\d+)', 'show');
    internal('/internal/listings/:id(\\d+)/photos', 'uploadPhotos', 'post');
    internal('/internal/listings/:id(\\d+)/transition', 'transition', 'post');
    /**
     * A building, and who owns it (§8.1). `services/provider` needs the owner before it can accept a
     * contract scoped to a property or a job raised at one — the host's portal states both, and this is
     * the answer that turns the statement into a check.
     */
    internal('/internal/properties/:id(\\d+)', 'property');

    /**
     * Who holds which unit (§8.1). `services/provider` asks this before it lets a maintenance report
     * through as "a tenant reporting their own home" (src/core/MarketClient.js:16, and
     * MaintenanceService §5's `tenancy_verified`), and until this line existed the probe only ever got
     * portal's framework 404 back — so every report was filed unverified and the acceptance rule stayed
     * a comment in a file instead of a check. The read is a pair (listing + applicant), never a list of
     * a building's applicants: the caller is asking one question about one person.
     */
    internal('/internal/applications', 'internalApplications', 'get', c.applications);

    /**
     * Hybrid pricing's seeker-facing door (brief §4): `services/web` renders the cards and the
     * offer form, and this service decides what an offer does. `X-Acting-User` is optional because
     * the applicant id arrives in the body or the query, and every read is scoped by it — a guessed
     * negotiation id answers 404 rather than revealing somebody else's thread.
     */
    internal('/internal/listings/:id(\\d+)/pricing', 'internalPricing', 'get', c.negotiations);
    /**
     * Phase 2's price answer for `services/web`: the live window's figure and whether the old rent may
     * be struck through. One listing per request, and a batch form for a page of cards, so a search
     * results screen does not fan out into one request per result (§8.1's own reasoning).
     */
    internal('/internal/listings/:id(\\d+)/promotions', 'internalListing', 'get', c.promotions);
    internal('/internal/promotions', 'internalBatch', 'get', c.promotions);
    /**
     * Phase 4, §5's "landlord reply time" for a page of units — the seeker's comparison view asks once
     * for all four. No actor is needed and no person is in the answer: it is counts of threads and
     * hours about a unit, which is why it sits next to the promotions batch instead of with the reads
     * a seeker's own threads go through.
     */
    internal('/internal/response-times', 'internalResponseTimes', 'get', c.negotiations);
    internal('/internal/negotiations', 'internalMine', 'get', c.negotiations);
    internal('/internal/negotiations', 'internalOpen', 'post', c.negotiations);
    internal('/internal/negotiations/:id(\\d+)', 'internalShow', 'get', c.negotiations);
    internal('/internal/negotiations/:id(\\d+)/respond', 'internalRespond', 'post', c.negotiations);

    this.app.use(router);
  }

  async start() {
    const dbUp = await this.db.health().catch((err) => { Logger.error(`database unreachable: ${err.message}`); return false; });
    Logger.info(`database ${dbUp ? 'reachable' : 'UNREACHABLE'} (schema listings/applications owned elsewhere)`);
    Logger.info(`photos backend ${JSON.stringify(this.media.describe())}, uploads staged in ${this.config.uploads.staging}`);
    this.server = await this.app.listen();
    this.#watchdog();
    return this.server;
  }

  /** Close idle-pool/pg + in-flight sessions on SIGINT/SIGTERM (process-supervisor friendly). */
  #watchdog() {
    let closing = false;
    const shutdown = (signal) => {
      if (closing) return;
      closing = true;
      Logger.info(`${signal} received, closing portal`);
      this.server.close(() => {});
      this.db.close().finally(() => process.exit(0));
      setTimeout(() => process.exit(0), 1500).unref();
    };
    ['SIGINT', 'SIGTERM'].forEach((signal) => process.on(signal, () => shutdown(signal)));
    process.on('unhandledRejection', (reason) => Logger.error('unhandled rejection', String(reason)));
    process.on('uncaughtException', (err) => {
      Logger.error('uncaught exception', err.stack || err.message);
      setTimeout(() => process.exit(1), 100);
    });
  }
}

module.exports = { Portal };
