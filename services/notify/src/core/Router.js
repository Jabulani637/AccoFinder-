'use strict';

/**
 * Router — the single place that maps URLs → controller methods and states the access
 * rule for each line (docs/CONTRACTS.md §4 "services/notify").
 *
 *   public:     /api/health, /healthz, /api/ready
 *   identity:   /api/me, /api/logout                      (any signed-in user)
 *   pages:      /, /settings, /usage                      → 302 login / 403 page
 *   browser API:/api/mine/inbox, /api/mine/read,
 *               /api/mine/preferences,                    → 401/403 JSON + X-Requested-With
 *               /api/mine/entitlements (landlord+admin)
 *   machines:   /api/notify, /api/events, /internal/…     → X-Internal-Token (§8)
 *
 * The four extra `/api/notifications…`, `/api/entitlement` and `/api/healthz` lines are
 * aliases for the paths named in the build brief; they hit the same handlers and are
 * documented in README.md rather than replacing the contract names.
 */
class Router {
  constructor({ app, auth, internal, config, controllers }) {
    this.app = app;
    this.auth = auth;
    this.internal = internal;
    this.config = config;
    this.c = controllers;
    this.http = app.expressApp;
  }

  /** Express 4 does not await handlers: turn a rejected promise into next(err). */
  static wrap(fn) {
    return (req, res, next) => {
      try {
        const out = fn(req, res, next);
        if (out && typeof out.catch === 'function') out.catch(next);
      } catch (err) {
        next(err);
      }
    };
  }

  pageGuard() {
    return [Router.wrap(this.auth.requireUserPage())];
  }

  ownerPageGuard() {
    return [Router.wrap(this.auth.requireOwnerPage())];
  }

  apiGuard() {
    return [Router.wrap(this.auth.requireUserApi())];
  }

  ownerApiGuard() {
    return [Router.wrap(this.auth.requireOwnerApi())];
  }

  writeGuard() {
    return [this.app.xhrOnly(), ...this.apiGuard()];
  }

  ownerWriteGuard() {
    return [this.app.xhrOnly(), ...this.ownerApiGuard()];
  }

  /** CONTRACTS §8: service-to-service routes — shared secret, no cookie, no CSRF header. */
  internalGuard() {
    return [Router.wrap(this.internal.requireToken())];
  }

  register() {
    const { session, inbox, notify, entitlement, billing, events } = this.c;
    const h = Router.wrap;
    const i = () => this.internalGuard();

    // --- liveness + the shared navbar ----------------------------------------
    this.http.get('/api/health', h(session.health));
    this.http.get('/healthz', h(session.health));
    this.http.get('/api/ready', h(session.ready));
    this.http.get('/api/me', this.auth.optionalIdentity(), h(session.me));
    this.http.post('/api/logout', h(session.logout));
    this.http.get('/favicon.ico', (req, res) => res.status(204).end());

    // --- HTML pages -----------------------------------------------------------
    this.http.get('/', this.pageGuard(), h(inbox.page));
    this.http.get('/inbox', this.pageGuard(), (req, res) => res.redirect(302, '/'));
    this.http.get('/settings', this.ownerPageGuard(), h(entitlement.settingsPage));
    this.http.get('/usage', this.ownerPageGuard(), h(entitlement.usagePage));

    // --- browser JSON API (CONTRACTS §4 "mine" routes) ------------------------
    this.http.get('/api/mine/inbox', this.apiGuard(), h(inbox.api));
    this.http.get('/api/notifications', this.apiGuard(), h(inbox.api));
    this.http.get('/api/notifications/:id(\\d+)', this.apiGuard(), h(inbox.detail));
    this.http.post('/api/mine/read', this.writeGuard(), h(inbox.read));
    this.http.post('/api/mine/read-all', this.writeGuard(), h(inbox.readAll));
    this.http.post('/api/notifications/:id(\\d+)/read', this.writeGuard(), h(inbox.readOne));

    // Recipient-side consent: the row NotifyService reads before it spends on email/SMS.
    this.http.get('/api/mine/preferences', this.apiGuard(), h(inbox.preferences));
    this.http.get('/api/mine/notification-preferences', this.apiGuard(), h(inbox.preferences));
    this.http.put('/api/mine/preferences', this.writeGuard(), h(inbox.savePreferences));

    this.http.get('/api/mine/entitlements', this.ownerApiGuard(), h(entitlement.apiShow));
    this.http.get('/api/entitlement', this.ownerApiGuard(), h(entitlement.apiShow));
    this.http.put('/api/mine/entitlements', this.ownerWriteGuard(), h(entitlement.apiUpdate));
    this.http.put('/api/entitlement', this.ownerWriteGuard(), h(entitlement.apiUpdate));

    // --- machine API: any service may trigger, payments may bill --------------
    this.http.post('/api/notify', i(), h(notify.create));
    this.http.get('/api/notify/kinds', i(), h(notify.kinds));
    this.http.get('/api/events', i(), h(events.list));
    this.http.get('/internal/usage', i(), h(billing.usage));
    this.http.post('/internal/billing/mark-billed', i(), h(billing.markBilled));
    this.http.get('/internal/engine', i(), h(notify.engine));
    // §9 one bell: a peer surface's navbar reads the same feed through here, never its own SQL.
    this.http.get('/internal/inbox', i(), h(inbox.internalInbox));
    this.http.post('/internal/read', i(), h(inbox.internalRead));

    this.http.use(this.app.notFound());
    this.http.use(this.app.errorHandler());
    return this;
  }
}

module.exports = { Router };
