'use strict';

/**
 * Router — the single place that maps URLs → controller methods and states the
 * access rule for each line.
 *
 * Gates (docs/CONTRACTS.md §2, docs/CONVENTIONS.md "CSRF"):
 *   public      /healthz, /api/ready, /api/me, /api/logout, /static, /assets
 *   pageGuard   staff/admin session — anonymous 302 to account login, wrong role 403 page
 *   apiGuard    X-Requested-With: fetch on writes + staff/admin session → 401/403 JSON
 *   adminGuard  role 'admin' only (role changes)
 *   internalGuard  X-Internal-Token only (machine-to-machine outbox pull, §3.4)
 *
 * Every page has a JSON twin under /api/ because the brief's proofs and the browser
 * client both speak JSON.
 */
class Router {
  constructor({ app, auth, config, controllers }) {
    this.app = app;
    this.auth = auth;
    this.config = config;
    this.c = controllers;
    this.http = app.expressApp;
  }

  /** Express 4 does not await handlers: turn a rejected promise into next(err). */
  static wrap(fn) {
    return (req, res, next) => {
      try {
        const out = fn(req, res, next);
        if (out && typeof out.then === 'function') out.then(undefined, next);
        return out;
      } catch (err) {
        return next(err);
      }
    };
  }

  apiGuard() {
    return [this.app.xhrOnly(), Router.wrap(this.auth.requireStaffApi())];
  }

  /** Reads need a staff session but no CSRF header, so curl works with a cookie. */
  apiReadGuard() {
    return [Router.wrap(this.auth.requireStaffApi())];
  }

  pageGuard() {
    return [Router.wrap(this.auth.requireStaffPage())];
  }

  /** A state-changing HTML form: staff session plus the same-origin proof a browser sends. */
  pageWriteGuard() {
    return [this.app.formCsrf(), ...this.pageGuard()];
  }

  adminGuard() {
    return [this.app.xhrOnly(), Router.wrap(this.auth.requireAdminApi())];
  }

  register() {
    const { auth, dashboard, review, listings, users, providers, maintenance, audit, accommodation } = this.c;
    const h = Router.wrap;

    // --- ops + navbar endpoints every AccoFinder service exposes -------------
    this.http.get('/healthz', h(auth.health));
    this.http.get('/api/health', h(auth.health));
    this.http.get('/api/ready', h(auth.ready));
    this.http.get('/api/me', h(auth.me));
    this.http.post('/api/logout', h(auth.logout));

    // --- staff/admin HTML pages ---------------------------------------------
    this.http.get('/', this.pageGuard(), h(dashboard.index));
    this.http.get('/review', this.pageGuard(), h(review.queue));
    this.http.get('/review/:id(\\d+)', this.pageGuard(), h(review.detail));
    this.http.get('/listings', this.pageGuard(), h(listings.index));
    this.http.get('/users', this.pageGuard(), h(users.index));
    this.http.get('/users/:id(\\d+)', this.pageGuard(), h(users.show));
    this.http.get('/providers', this.pageGuard(), h(providers.index));
    this.http.get('/maintenance', this.pageGuard(), h(maintenance.index));
    this.http.get('/audit', this.pageGuard(), h(audit.index));

    // --- moderation (CONTRACTS §4 "review queue, approve/reject") -----------
    this.http.get('/api/review-queue', this.apiReadGuard(), h(review.apiQueue));
    this.http.get('/api/review/:id(\\d+)', this.apiReadGuard(), h(review.apiDetail));
    this.http.post('/api/review/:listing_id(\\d+)', this.apiGuard(), h(review.decide));

    // --- add an accommodation on a member's behalf (§8.1 + §8.3 writes) -----
    this.http.get('/accommodations/new', this.pageGuard(), h(accommodation.page));
    this.http.post('/accommodations', this.pageWriteGuard(), h(accommodation.create));
    this.http.get('/accommodations/:id(\\d+)/photos', this.pageGuard(), h(accommodation.photos));
    this.http.post('/accommodations/:id(\\d+)/photos', this.pageWriteGuard(), h(accommodation.upload));
    this.http.post('/accommodations/:id(\\d+)/submit', this.pageWriteGuard(), h(accommodation.submit));

    // --- oversight reads ----------------------------------------------------
    this.http.get('/api/dashboard', this.apiReadGuard(), h(dashboard.api));
    this.http.get('/api/listings', this.apiReadGuard(), h(listings.api));
    this.http.get('/api/audit', this.apiReadGuard(), h(audit.api));
    this.http.get('/api/maintenance', this.apiReadGuard(), h(maintenance.api));

    // --- user management (§4) ----------------------------------------------
    this.http.get('/api/users', this.apiReadGuard(), h(users.apiSearch));
    this.http.get('/api/users/:id(\\d+)', this.apiReadGuard(), h(users.apiShow));
    this.http.post('/api/users/:id(\\d+)/suspend', this.apiGuard(), h(users.suspend));
    this.http.post('/api/users/:id(\\d+)/unsuspend', this.apiGuard(), h(users.unsuspend));
    this.http.post('/api/users/:id(\\d+)/verify', this.apiGuard(), h(users.verify));
    this.http.post('/api/users/:id(\\d+)/unverify', this.apiGuard(), h(users.unverify));
    this.http.post('/api/users/:id(\\d+)/set-role', this.adminGuard(), h(users.setRole));

    // --- provider approvals (§8.2 through the owner) -----------------------
    this.http.get('/api/provider-queue', this.apiReadGuard(), h(providers.apiQueue));
    this.http.get('/api/providers/:user_id(\\d+)', this.apiReadGuard(), h(providers.apiDetail));
    this.http.post('/api/providers/:user_id(\\d+)/verify', this.apiGuard(), h(providers.decide));

    // --- staff outbox (§3.4), machine-to-machine ---------------------------
    this.http.get('/api/events', h(audit.events));

    this.http.use(this.app.notFound());
    this.http.use(this.app.errorHandler());
    return this;
  }
}

module.exports = { Router };
