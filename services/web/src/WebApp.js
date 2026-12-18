'use strict';

const express = require('express');
const path = require('path');
const cookieParser = require('cookie-parser');

const SessionAuth = require('./core/SessionAuth');
const CanonicalHost = require('./middleware/CanonicalHost');
const ErrorHandler = require('./middleware/ErrorHandler');
const ApiGuard = require('./middleware/ApiGuard');
const RoleGate = require('./middleware/RoleGate');
const RequestLocals = require('./middleware/RequestLocals');
const SecurityHeaders = require('./middleware/SecurityHeaders');
const SigninHandoff = require('./middleware/SigninHandoff');

/**
 * WebApp — the HTTP framework of services/web: Express, the middleware stack, and
 * the route table (the task's "no App in src/core" rule, so this lives at src/).
 *
 * Stack order matters and is the whole design:
 *   canonical host (apex → www) → security headers → static passthrough (/static, /assets — no session work)
 *   → cookie parser → body parsers → SigninHandoff (?signin= → a session of our own) → SessionAuth (req.user) → ApiGuard
 *   → RequestLocals (views + req.flash) → routes → 404 → ErrorHandler
 */
class WebApp {
  /** @param {object} deps resolved container (config, logger, template, services, controllers) */
  constructor(deps) {
    Object.assign(this, deps);
    this.logger = deps.logger;
    this.config = deps.config;
    this.express = null;
    this.server = null;

    this.gate = new RoleGate({ config: deps.config, logger: deps.logger });
    this.apiGuard = new ApiGuard({ logger: deps.logger });
    this.canonicalHost = new CanonicalHost({ config: deps.config });
    this.security = new SecurityHeaders({ config: deps.config });
    this.locals = new RequestLocals({
      config: deps.config,
      urls: deps.urls,
      flashes: deps.flashes,
      sessionAuth: deps.sessionAuth,
    });
    this.errors = new ErrorHandler({ template: deps.template, logger: deps.logger });
    this.handoff = new SigninHandoff({
      config: deps.config,
      logger: deps.logger,
      identity: deps.identity || (deps.sessionAuth && deps.sessionAuth.identity),
    });
  }

  /**
   * Bound handler bag for a controller: `{index, show, …}` of plain functions,
   * so `this` inside the controller keeps working when Express calls them.
   *
   * The functions are read off the *prototype*, never off the instance: a
   * controller may well hold a dependency under the same name as one of its
   * actions (`this.taxonomy = taxonomyService` beside `taxonomy(req, res)`), and
   * an instance property must not be able to shadow a route handler.
   * @param {object} controller
   */
  bound(controller) {
    const out = {};
    let proto = Object.getPrototypeOf(controller);
    while (proto && proto !== Object.prototype) {
      for (const key of Object.getOwnPropertyNames(proto)) {
        if (key === 'constructor') continue;
        const fn = proto[key];
        if (typeof fn !== 'function') continue;
        out[key] = (req, res, next) => fn.call(controller, req, res, next);
      }
      proto = Object.getPrototypeOf(proto);
    }
    return out;
  }

  /** Wraps an async handler so a rejection reaches ErrorHandler (Express 4-safe). */
  h(fn) {
    return (req, res, next) => {
      try {
        const result = fn(req, res, next);
        if (result && typeof result.catch === 'function') return result.catch((err) => next(err));
      } catch (err) {
        return next(err);
      }
      return undefined;
    };
  }

  build() {
    const app = express();
    this.express = app;
    app.disable('x-powered-by');
    app.set('etag', 'strong');
    app.set('view cache', this.config.isProduction);
    /**
     * The gateway is the only hop in front of this service and it overwrites
     * `x-forwarded-for` with the address of its own peer, so trusting exactly one hop
     * makes `req.ip` the caller the gateway saw — not a header the caller wrote.
     */
    app.set('trust proxy', 1);

    app.use(this.canonicalHost.middleware());
    app.use(this.security.middleware());

    // Design-system files (navbar.js / accofinder.css) and our own assets are
    // served without touching the session or the DB. The gateway also serves
    // /static itself; this mount keeps :3020 usable directly.
    app.use('/static', express.static(this.config.sharedUiDir, { fallthrough: true, maxAge: 0, index: false }));
    app.use('/assets', express.static(this.config.publicDir, { fallthrough: true, maxAge: this.config.isProduction ? '1h' : 0, index: false }));

    app.use(cookieParser());
    app.use(express.json({ limit: '64kb' }));
    app.use(express.urlencoded({ extended: false, limit: '64kb' }));

    // Liveness probe BEFORE the session middleware: CONTRACTS §4 requires
    // /api/health to need neither auth nor the database.
    app.get('/api/health', this.h(this.controllers.pages.health.bind(this.controllers.pages)));

    // PWA layer, also BEFORE the session: a manifest and a worker describe the app, not a
    // member, so a phone can install it before anybody signs in. /sw.js has to be served from
    // the root — a worker only ever controls its own directory and below, so the file that
    // lives in shared/ui next to the CSS is copied to / by this route. `no-cache` on all three
    // because a stale worker is the one thing a phone never forgives.
    app.get('/manifest.webmanifest', (req, res) => res
      .type('application/manifest+json').set('Cache-Control', 'no-cache')
      .sendFile(path.join(this.config.sharedUiDir, 'manifest.webmanifest')));
    app.get('/sw.js', (req, res) => res
      .type('application/javascript').set('Cache-Control', 'no-cache')
      .sendFile(path.join(this.config.sharedUiDir, 'sw.js')));
    app.get('/offline', (req, res) => res
      .type('html').set('Cache-Control', 'no-cache')
      .sendFile(path.join(this.config.sharedUiDir, 'offline.html')));

    app.use(this.handoff.middleware());
    app.use(this.sessionAuth.middleware());
    app.use('/api', this.apiGuard.middleware());
    app.use(this.locals.middleware());
    // Reads the flashes RequestLocals' req.flash() wrote on the previous request.
    // Without this the store fills and nothing ever renders them.
    app.use(this.flashes.middleware({ cookieName: this.config.cookie.name }));

    this.routes(app);

    app.use(this.errors.notFound());
    app.use(this.errors.middleware());
    return app;
  }

  /** @param {express.Application} app */
  routes(app) {
    const c = this.controllers = this.controllers || {};
    const home = this.bound(c.home);
    const search = this.bound(c.search);
    const listing = this.bound(c.listing);
    const property = this.bound(c.property);
    const application = this.bound(c.application);
    const api = this.bound(c.api);
    const auth = this.bound(c.auth);
    const issues = this.bound(c.issues);
    const notifications = this.bound(c.notifications);
    const profile = this.bound(c.profile);
    const roles = this.bound(c.roles);
    const offers = this.bound(c.offers);
    const pages = this.bound(c.pages);
    const maps = this.bound(c.maps);
    const compare = this.bound(c.compare);

    const verified = this.gate.requireVerifiedMember();
    const loggedIn = this.gate.requireUser();
    /**
     * Every map route spends the platform's vendor quota, so a caller gets a fixed
     * allowance per minute before a socket to the map service is opened.
     */
    const mapBudget = this.mapBudget ? this.mapBudget.middleware() : (req, res, next) => next();
    /** The report stub writes an operator log line, so it is a member-only, budgeted action. */
    const reportBudget = this.reportBudget ? this.reportBudget.middleware() : (req, res, next) => next();
    /** Questions are words published under a listing: a member gets a handful a minute. */
    const qaBudget = this.qaBudget ? this.qaBudget.middleware() : (req, res, next) => next();
    /**
     * A desk application is `multipart/form-data`, because a person standing in a hallway photographs the
     * document that proves they may let the place and the file has to reach the service that keeps it. So the
     * body is taken as one Buffer (`express.raw`) and forwarded byte-for-byte by RoleApplicationService:
     * nothing is parsed, nothing is written, and the deed does not pass through a host that has no file
     * store, no retention rule and no business holding a member's title deed (brief §5, POPIA §14).
     * The limit is the document ceiling plus room for the field text; the two global parsers above never
     * touch a multipart body, so no other reader has consumed the stream by the time this runs.
     */
    const upload = express.raw({
      type: (req) => String(req.headers['content-type'] || '').toLowerCase().includes('multipart/form-data'),
      limit: this.config.applicationMaxBytes,
    });

    // ---- identity / infrastructure -----------------------------------------
    app.get('/api/me', this.h(auth.me));
    app.post('/api/logout', this.h(auth.logoutApi));
    app.post('/logout', this.h(auth.logoutForm));
    app.get('/healthz', this.h(pages.readiness));
    app.get('/api/ready', this.h(pages.ready));
    app.get('/favicon.ico', (req, res) => res.status(204).end());

    // ---- public JSON API (CONTRACTS §4) ------------------------------------
    app.get('/api/taxonomy', this.h(api.taxonomy));
    app.get('/api/listings', this.h(api.index));
    app.get('/api/listings/:id', this.h(api.show));
    app.post('/api/listings/:id/apply', verified, this.h(listing.applyApi));
    // Brief §6's demand, in the same two faces as every other write here: the heart as a `<form>` for a
    // browser without JavaScript, and the JSON call `public/js/cards.js` makes from the same button.
    // A seeker does not have to be *verified* to bookmark a place — only to apply for one — so the route
    // gate is `loggedIn` and the role rule lives in DemandService, which the read of a seeker's own
    // saves uses as well. That is what keeps a heart from filling and then, on the next page, denying
    // that it ever did.
    app.post('/api/listings/:id/save', loggedIn, this.h(listing.saveApi));
    // Hybrid pricing (brief §2): the same write the page form below makes, for the phone and for
    // `public/js/forms.js`. `/api/listings/:id/offer` opens a thread, `/api/offers/:id/respond`
    // answers one — accept, counter or withdraw — and both are the seeker's half of portal's machine.
    app.post('/api/listings/:id/offer', verified, this.h(offers.offerApi));
    app.post('/api/offers/:id/respond', loggedIn, this.h(offers.respondApi));
    app.post('/api/listings/bulk-apply', verified, this.h(listing.bulkApplyApi));
    app.post('/api/listings/:id/report', loggedIn, reportBudget, this.h(api.report));
    app.get('/api/applications', loggedIn, this.h(application.listApi));
    app.post('/api/applications/:id/withdraw', loggedIn, this.h(application.withdrawApi));
    // The member's half of the acceptance. `/applications/:id/confirm` below is the no-JS face of this same
    // write, registered against the same controller method so the two cannot drift.
    app.post('/api/applications/:id/confirm', loggedIn, this.h(application.confirmApi));
    app.post('/api/issues', loggedIn, this.h(issues.createApi));
    app.get('/api/notifications', this.h(notifications.bell));
    app.post('/api/notifications/read', this.h(notifications.read));
    app.get('/api/profile', loggedIn, this.h(profile.showApi));
    app.post('/api/profile', loggedIn, this.h(profile.updateApi));
    app.get('/api/tenant-profile', loggedIn, this.h(profile.showTenantApi));
    app.post('/api/tenant-profile', loggedIn, this.h(profile.updateTenantApi));
    // Applying for a desk, as JSON. The multipart face of the same write is below, and both go to the same
    // controller method so the two cannot drift.
    app.post('/api/desk-applications/:kind', upload, this.h(roles.submitApi));
    app.post('/api/desk-applications/:kind/withdraw', loggedIn, this.h(roles.withdraw));

    // ---- map proxy (CONTRACTS §7) ------------------------------------------
    // The browser asks www, www asks the map service: no internal secret ever reaches a
    // page (only the public `pk.` map key does), and the listing's pin comes from the
    // database rather than from coordinates a caller could type into a URL.
    app.get('/api/maps/places', mapBudget, this.h(maps.places));
    app.get('/api/maps/places/nearby', mapBudget, this.h(maps.aroundPin));
    app.get('/api/maps/listings/:id/nearby', mapBudget, this.h(maps.nearby));
    app.get('/api/maps/listings/:id/route', mapBudget, this.h(maps.route));

    // ---- pages --------------------------------------------------------------
    app.get('/', this.h(home.index));
    app.get('/search', this.h(search.index));
    app.get('/search/latest', this.h(search.latest));
    app.get('/listing/:id', this.h(listing.index));
    // The building's front door: every room it has on the market, each with its own photo and
    // availability, so a seeker who liked one door can see the rest without searching again.
    app.get('/property/:id', this.h(property.show));
    app.post('/listing/:id/apply', verified, this.h(listing.applyForm));
    app.post('/listing/:id/save', loggedIn, this.h(listing.saveForm));
    // Public questions and comments: asking is the verified-seeker gate applying already uses;
    // answering additionally allows the listing's landlord, which ListingQaService decides.
    app.post('/listing/:id/questions', verified, qaBudget, this.h(listing.askQuestionForm));
    app.post('/listing/:id/questions/:postId/reply', loggedIn, qaBudget, this.h(listing.replyQuestionForm));
    app.get('/listing/:id/apply', verified, this.h(listing.applyPage));
    // The offer flow, in the same two faces: a page and an API that call one service method, so the
    // no-JavaScript path and the phone cannot fall out of step with the thread portal holds.
    app.get('/listing/:id/offer', verified, this.h(offers.page));
    app.post('/listing/:id/offer', verified, this.h(offers.offerForm));
    app.get('/offers', loggedIn, this.h(offers.index));
    app.get('/offers/:id', loggedIn, this.h(offers.show));
    app.post('/offers/:id/respond', loggedIn, this.h(offers.respondForm));
    app.post('/bulk-apply', verified, this.h(listing.bulkApplyForm));
    app.post('/issues', loggedIn, this.h(issues.createForm));
    /*
     * The report's own page and the conversation on it (db/migrations/2026-12-18-issue-thread.sql).
     * No `upload` middleware here, unlike the desk-application routes above: a report carries photographs and
     * clips, and buffering 80 MB per upload on the same core that renders the feed is how a busy evening turns
     * into a restart. The controller sees the still-unread stream and pipes it to provider, which owns the file
     * rules, the caps and the storage. `next` therefore travels in the query string, because this service never
     * looks at the body it is forwarding.
     *
     * Plain `:id`, like every other route on this app: Express 5's path-to-regexp refuses a `(\d+)` parameter
     * pattern outright, and the id is validated in the controller (`Controller.idParam` → 404) anyway, which is
     * one rule for `/issues/:id` and `/applications/:id` rather than a syntax only one of them happens to use.
     */
    app.get('/issues', loggedIn, this.h(issues.index));
    app.get('/issues/:id', loggedIn, this.h(issues.show));
    app.post('/issues/:id/reply', loggedIn, this.h(issues.replyForm));
    app.post('/issues/:id/files/:attachment/delete', loggedIn, this.h(issues.deleteFileForm));
    app.get('/listing/:id/report', loggedIn, this.h(listing.report));
    app.get('/listing/:id/message', verified, this.h(listing.message));
    app.get('/applications', loggedIn, this.h(application.index));
    app.get('/applications/:id/conversation', loggedIn, this.h(application.conversation));
    app.get('/applications/:id', loggedIn, this.h(application.show));
    app.post('/applications/:id/withdraw', loggedIn, this.h(application.withdrawForm));
    /**
     * "Yes, I am moving in", as a form post. This is the write that turns an approved application into a
     * resident, so it is also the moment the building's community room is opened — see
     * ApplicationService.confirm for why the status itself is left alone.
     */
    app.post('/applications/:id/confirm', loggedIn, this.h(application.confirmForm));
    // §5's comparison of the seeker's own saved places. Logged-in rather than verified: a bookmark list
    // belongs to whoever made it, and the page writes nothing.
    app.get('/compare', loggedIn, this.h(compare.index));
    // Screen 14. The bell can only show twelve rows, so the seeker needs a page to read the rest
    // of them on — and the write is a `<form>`, not only the bell's fetch, because read state is
    // the one thing on this page that changes anything.
    app.get('/notifications', loggedIn, this.h(notifications.page));
    app.post('/notifications/read', loggedIn, this.h(notifications.readForm));
    // A member's own record. The data is account's; www only ever renders and forwards it.
    app.get('/profile', loggedIn, this.h(profile.index));
    app.post('/profile', loggedIn, this.h(profile.updateForm));
    app.post('/tenant-profile', loggedIn, this.h(profile.updateTenantForm));
    // Applying to hold a desk (roles-applications-contracts-brief §5/§6). The gate is `loggedIn` rather than
    // `verified` on purpose: a member who has not confirmed their address should still be able to read what an
    // application asks for, and account's own refusal — "we only review an application from a member who
    // proved their address" — is the sentence that sends them to do it. One rule, stated once, by the service
    // that owns it.
    app.get('/become-host', loggedIn, this.h(roles.hostPage));
    app.get('/become-provider', loggedIn, this.h(roles.providerPage));
    app.post('/become-host', loggedIn, upload, this.h(roles.submitForm));
    app.post('/become-provider', loggedIn, upload, this.h(roles.submitForm));
    app.get('/desk-applications', loggedIn, this.h(roles.statusPage));
    app.get('/desk-applications/:kind/document', loggedIn, this.h(roles.document));
    app.post('/desk-applications/:kind/withdraw', loggedIn, this.h(roles.withdraw));
    app.get('/location', this.h(pages.location));
    app.get('/community', this.h(pages.community));
    app.get('/messages', (req, res) => res.redirect(302, this.config.chatPublicUrl));
    app.get('/messages/:conversationId', (req, res) => {
      const id = req.params.conversationId.replace(/[^0-9]/g, '');
      return res.redirect(302, id ? `${this.config.chatPublicUrl}/conversation/${id}` : this.config.chatPublicUrl);
    });
  }

  listen(port = this.config.port, host = this.config.host) {
    if (!this.express) this.build();
    return new Promise((resolve, reject) => {
      const server = this.express.listen(port, host, () => {
        this.server = server;
        resolve(server);
      });
      server.once('error', reject);
    });
  }

  async close() {
    if (!this.server) return;
    await new Promise((resolve) => this.server.close(resolve));
    this.server = null;
  }

  get handler() {
    if (!this.express) this.build();
    return this.express;
  }

  static SHARED_UI_FALLBACK = path.join(__dirname, '..', '..', 'shared', 'ui');
}

module.exports = WebApp;
