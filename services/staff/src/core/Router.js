'use strict';

/**
 * Router — the single place that maps URLs → controller methods and states the
 * access rule for each line.
 *
 * Gates (docs/CONTRACTS.md §2, docs/CONVENTIONS.md "CSRF"):
 *   public      /healthz, /api/ready, /api/me, /api/logout, /static, /assets
 *   pageGuard   staff/admin session — anonymous 302 to account login, wrong role 403 page
 *   apiReadGuard staff/admin session → 401/403 JSON, no CSRF header needed for a read
 *   machine     /api/events carries no session gate: EventsController.outbox compares the request's
 *               X-Internal-Token against CF_INTERNAL_SECRET itself, because a consumer has no cookie to send
 *   moved       the six pages and thirteen API lines listed at the bottom of register() answer 301/410
 *
 * Every page has a JSON twin under /api/ because the brief's proofs and the browser
 * client both speak JSON.
 *
 * Two tiers of line were removed on the day the admin surfaces moved to Operations (roles brief §8): the
 * `apiGuard` writes (suspend, verify, set-role, a listing decision, a provider approval) and the `adminGuard`
 * role change. They are not dead code wearing new names — each one is answered where it was, by a permanent
 * redirect for a read and a 410 for a write, so the desk cannot take an action whose authority now lives
 * somewhere else. `requireAdminApi` was deleted with the `adminGuard` line: after the move nothing mounted it, and
 * it held this desk's last raw `user.role !== 'admin'` comparison — a second answer to a question ops now asks of
 * the `admin` capability (services/ops/src/core/SessionAuth.js:251).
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

  register() {
    const {
      auth, dashboard, listings, maintenance, accommodation, events, moved,
    } = this.c;
    const h = Router.wrap;

    // --- ops + navbar endpoints every AccoFinder service exposes -------------
    this.http.get('/healthz', h(auth.health));
    this.http.get('/api/health', h(auth.health));
    this.http.get('/api/ready', h(auth.ready));
    this.http.get('/api/me', h(auth.me));
    this.http.post('/api/logout', h(auth.logout));

    // --- what this desk still is: the review portal's own work ---------------
    // `/` (dashboard), `/listings`, `/maintenance` and the §8.1 intake forms stayed here; the moderation,
    // member, provider and audit surfaces moved to Operations and are answered by redirects instead (brief §8).
    this.http.get('/', this.pageGuard(), h(dashboard.index));
    this.http.get('/listings', this.pageGuard(), h(listings.index));
    this.http.get('/maintenance', this.pageGuard(), h(maintenance.index));

    // --- add an accommodation on a member's behalf (§8.1 + §8.3 writes) -----
    this.http.get('/accommodations/new', this.pageGuard(), h(accommodation.page));
    this.http.post('/accommodations', this.pageWriteGuard(), h(accommodation.create));
    this.http.get('/accommodations/:id(\\d+)/photos', this.pageGuard(), h(accommodation.photos));
    this.http.post('/accommodations/:id(\\d+)/photos', this.pageWriteGuard(), h(accommodation.upload));
    this.http.post('/accommodations/:id(\\d+)/submit', this.pageWriteGuard(), h(accommodation.submit));

    // --- oversight reads ----------------------------------------------------
    this.http.get('/api/dashboard', this.apiReadGuard(), h(dashboard.api));
    this.http.get('/api/listings', this.apiReadGuard(), h(listings.api));
    this.http.get('/api/maintenance', this.apiReadGuard(), h(maintenance.api));

    // --- staff outbox (§3.4), machine-to-machine ---------------------------
    // Not moved: notify and any exporter tail this table over an internal token, and a consumer's URL is not
    // ours to change. The audit *feed* that used to render next to it is now Operations'.
    this.http.get('/api/events', h(events.outbox));

    // --- moved to Operations: /users, /providers, /review, /audit (brief §8) -
    // Reads answer 301 with the query string preserved, so an old bookmark lands on the same work list it always
    // showed; writes answer 410 naming the Operations endpoint, because a silent re-point of a decision would
    // apply this desk's rules to a console that no longer takes it. See MovedController.
    this.http.get('/review', h(moved.reviewQueue));
    this.http.get('/review/:id(\\d+)', h(moved.reviewDetail));
    this.http.get('/users', h(moved.users));
    this.http.get('/users/:id(\\d+)', h(moved.user));
    this.http.get('/providers', h(moved.providers));
    this.http.get('/audit', h(moved.audit));

    this.http.get('/api/review-queue', h(moved.apiReviewQueue));
    this.http.get('/api/review/:id(\\d+)', h(moved.apiReview));
    this.http.get('/api/audit', h(moved.apiAudit));
    this.http.get('/api/users', h(moved.apiUsers));
    this.http.get('/api/users/:id(\\d+)', h(moved.apiUser));
    this.http.get('/api/provider-queue', h(moved.apiProviderQueue));
    this.http.get('/api/providers/:user_id(\\d+)', h(moved.apiProvider));

    this.http.post('/api/review/:listing_id(\\d+)', h(moved.apiDecide));
    this.http.post('/api/users/:id(\\d+)/suspend', h(moved.apiSuspend));
    this.http.post('/api/users/:id(\\d+)/unsuspend', h(moved.apiUnsuspend));
    this.http.post('/api/users/:id(\\d+)/verify', h(moved.apiVerify));
    this.http.post('/api/users/:id(\\d+)/unverify', h(moved.apiUnverify));
    this.http.post('/api/users/:id(\\d+)/set-role', h(moved.apiSetRole));
    this.http.post('/api/providers/:user_id(\\d+)/verify', h(moved.apiVerifyProvider));

    this.http.use(this.app.notFound());
    this.http.use(this.app.errorHandler());
    return this;
  }
}

module.exports = { Router };
