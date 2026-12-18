'use strict';

/**
 * Router — the single place that maps URLs → controller methods and states the access
 * rule for each line (docs/CONTRACTS.md §4 "services/provider").
 *
 *   public:     /api/health, /healthz, /api/ready
 *   identity:   /api/me, /api/logout          (any signed-in AccoFinder user)
 *   pages:      /, /jobs, /jobs/:id, /profile, /directory, /ratings   → 302 / 403 page
 *   JSON API:   /api/jobs…, /api/mine/…, /api/directory, /api/notifications  → 401 / 403 JSON
 *   writes:     POST /api/jobs/:id/<transition>, POST /api/notifications/read,
 *               PUT /api/mine/…     → X-Requested-With
 *   evidence:   GET|POST /api/jobs/:id/photos, DELETE /api/jobs/:id/photos/:photoId
 *               → multipart writes, R5 window + R6 owner + R7 caps (services/JobPhotoService)
 *   thread file: GET /media/issue-media/:file → signed-in member who is a party to that job
 *               (every other /media path stays static, because a job photo is not private)
 *   machines:   /internal/requests…, /internal/provider-profiles…/, /internal/contracts…,
 *               /api/events                                 → X-Internal-Token (§8.2)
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
    return [Router.wrap(this.auth.requireProviderPage())];
  }

  apiGuard() {
    return [Router.wrap(this.auth.requireProviderApi())];
  }

  writeGuard() {
    return [this.app.xhrOnly(), ...this.apiGuard()];
  }

  /** CONTRACTS §8: service-to-service routes — shared secret, no cookie, no CSRF header. */
  internalGuard() {
    return [Router.wrap(this.internal.requireInternalToken())];
  }

  register() {
    const { session, dashboard, jobs, photos, profile, directory, ratings, notifications, internal, contracts, media } = this.c;
    const h = Router.wrap;
    const i = () => this.internalGuard();

    // --- navbar + ops endpoints every AccoFinder service exposes --------------
    this.http.get('/api/health', h(session.health));
    this.http.get('/healthz', h(session.health));
    this.http.get('/api/ready', h(session.ready));
    this.http.get('/api/me', this.auth.optionalIdentity(), h(session.me));
    this.http.post('/api/logout', h(session.logout));
    this.http.get('/favicon.ico', (req, res) => res.status(204).end());

    // --- provider HTML pages -------------------------------------------------
    this.http.get('/', this.pageGuard(), h(dashboard.index));
    this.http.get('/jobs', this.pageGuard(), h(jobs.page));
    this.http.get('/jobs/:id(\\d+)', this.pageGuard(), h(jobs.detail));
    this.http.get('/profile', this.pageGuard(), h(profile.page));
    this.http.get('/directory', this.pageGuard(), h(directory.page));
    this.http.get('/ratings', this.pageGuard(), h(ratings.page));

    // --- provider JSON API ---------------------------------------------------
    this.http.get('/api/jobs', this.apiGuard(), h(jobs.apiList));
    this.http.get('/api/jobs/:id(\\d+)', this.apiGuard(), h(jobs.apiDetail));
    this.http.get('/api/directory', this.apiGuard(), h(directory.api));

    this.http.get('/api/mine/profile', this.apiGuard(), h(profile.apiShow));
    this.http.put('/api/mine/profile', this.writeGuard(), h(profile.apiUpdate));
    this.http.put('/api/mine/availability', this.writeGuard(), h(profile.apiAvailability));

    // --- navbar bell, CONTRACTS §9 (the engine owns the rows and the read state) --
    this.http.get('/api/notifications', this.apiGuard(), h(notifications.bell));
    this.http.post('/api/notifications/read', this.writeGuard(), h(notifications.read));

    // --- the provider's three state-machine transitions ----------------------
    this.http.post('/api/jobs/:id(\\d+)/accept', this.writeGuard(), h(jobs.accept));
    this.http.post('/api/jobs/:id(\\d+)/complete', this.writeGuard(), h(jobs.complete));
    this.http.post('/api/jobs/:id(\\d+)/decline-assignment', this.writeGuard(), h(jobs.decline));

    // --- agreements (§7): the desk answers an invitation, it never writes one --
    this.http.get('/api/mine/contracts', this.apiGuard(), h(contracts.apiList));
    this.http.post('/api/contracts/:id(\\d+)/decide', this.writeGuard(), h(contracts.decide));

    // --- evidence on a job (design R5/R6/R7) — multipart, field `photos` ------
    this.http.get('/api/jobs/:id(\\d+)/photos', this.apiGuard(), h(photos.apiList));
    this.http.post('/api/jobs/:id(\\d+)/photos', this.writeGuard(), h(photos.apiAdd));
    this.http.delete('/api/jobs/:id(\\d+)/photos/:photoId(\\d+)', this.writeGuard(), h(photos.apiRemove));

    // --- internal domain API, CONTRACTS §8.2 (we own `acco_maintenance`) -----
    this.http.get('/internal/requests', i(), h(internal.requests));
    this.http.post('/internal/requests', i(), h(internal.createRequest));
    this.http.get('/internal/request-categories', i(), h(internal.requestCategories));
    this.http.post('/internal/requests/:id(\\d+)/transition', i(), h(internal.transition));
    this.http.get('/internal/providers', i(), h(internal.providers));
    this.http.get('/internal/provider-profiles/:user_id(\\d+)', i(), h(internal.providerProfile));
    this.http.post('/internal/provider-profiles/:user_id(\\d+)/verification', i(), h(internal.verification));
    // roles brief §6: an approval publishes the desk state and the directory profile in one call, so the
    // directory a host filters cannot be waiting on the provider to open their own desk first.
    this.http.post('/internal/provider-profiles/:user_id(\\d+)/publication', i(), h(internal.publishProfile));

    /**
     * --- the issue thread (db/migrations/2026-12-18-issue-thread.sql) -------------
     * Three calls, one per thing a person does at a fault: read the conversation, add to it, take a file
     * back. All three are multipart-capable as well as JSON (`core/Photos.uploader` returns early on a
     * request that is not multipart), and all three answer 403 with the party rule stated from the row —
     * web and portal forward their own caller's `X-Acting-User` and do not decide rights themselves.
     */
    this.http.get('/internal/requests/:id(\\d+)/messages', i(), h(internal.threadRead));
    this.http.post('/internal/requests/:id(\\d+)/messages', i(), h(internal.threadPost));
    this.http.delete('/internal/requests/:id(\\d+)/attachments/:attachment_id(\\d+)', i(), h(internal.attachmentDelete));

    /**
     * --- a thread's photographs and clips -------------------------------------------
     * `core/App` mounts `/media` as static so job photos stay cheap, and that mount deliberately
     * falls through for this one prefix. Reason: the bytes of a fault report belong to three named
     * people, not to whoever guesses a uuid. `MediaController.file` asks the thread who the parties
     * are and answers 404 to anybody else, which is the same party rule that guards the read above —
     * the file and the sentence about it cannot have different rights.
     *
     * `requireAnyUser`, not `apiGuard`: the tenant and the host have no provider profile, and the
     * mount runs before the cookie is read, so this is the one place that resolves identity itself.
     */
    this.http.get(
      `${this.config.uploads.publicPrefix}/${this.config.uploads.issuePrefix}/:file`,
      [Router.wrap(this.auth.requireAnyUser())],
      h(media.file)
    );

    // --- host↔provider agreements, roles brief §7 (portal's host desk is the caller) --
    this.http.get('/internal/contracts', i(), h(internal.contractsList));
    this.http.post('/internal/contracts', i(), h(internal.createContract));
    this.http.get('/internal/contracts/:id(\\d+)', i(), h(internal.contractOne));
    this.http.get('/internal/contracts/:id(\\d+)/jobs', i(), h(internal.contractJobs));
    this.http.post('/internal/contracts/:id(\\d+)/decide', i(), h(internal.decideContract));

    // --- outbox pull, CONTRACTS §3.4 (consumers keep their own after_id) ------
    this.http.get('/api/events', i(), h(internal.events));

    this.http.use(this.app.notFound());
    this.http.use(this.app.errorHandler());
    return this;
  }
}

module.exports = { Router };
