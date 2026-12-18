'use strict';

/**
 * InternalController — the thin HTTP adapters for docs/CONTRACTS.md §8.2 (+ the §3.4
 * outbox pull). Every route here is behind InternalAuth (X-Internal-Token), answers
 * JSON in the platform shape, and takes no cookie: these are other services' calls,
 * made on behalf of a human whose id arrives in `X-Acting-User` for the audit line.
 *
 * No rules live in this class — it reads query/body, calls MaintenanceService or
 * ContractService, and serialises. The state machine is in models/RequestTransition,
 * the SQL is in repositories/MaintenanceRepo and repositories/ContractRepo.
 *
 * Three routes here also carry files (the issue thread, db/migrations/2026-12-18-issue-thread.sql).
 * They are the only multipart callers in this class, and each one runs `IssueThreadService.upload`
 * before anything else: multer stages the bytes outside the published tree and puts the form's text
 * fields on `req.body`, and a caller that sends JSON simply gets `[]` back — multer returns early on a
 * request that is not multipart, which is what lets one route answer a form with a clip and a service
 * posting plain JSON without a branch in the rules.
 */
class InternalController {
  constructor({ maintenance, contracts, thread = null, logger }) {
    this.maintenance = maintenance;
    this.contracts = contracts;
    this.thread = thread;
    this.logger = logger;
    for (const method of ['requests', 'createRequest', 'requestCategories', 'transition', 'providers', 'providerProfile', 'verification', 'publishProfile', 'events', 'contractsList', 'contractOne', 'createContract', 'decideContract', 'contractJobs', 'threadRead', 'threadPost', 'attachmentDelete']) {
      // A name in this list with no method under it is a typo, and it must say so: left to `undefined.bind`
      // the desk dies at boot with "Cannot read properties of undefined", which names the symptom and not
      // the missing route.
      if (typeof this[method] !== 'function') {
        throw new Error(`InternalController.${method} is routed but not defined`);
      }
      this[method] = this[method].bind(this);
    }
  }

  /** Who the calling service says is acting (audit only — §5 rights come from the row). */
  actorOf(req) {
    return req.actingUser ? ` acting_user=${req.actingUser}` : '';
  }

  /**
   * The actor a thread call is written as.
   *
   * The peer's `X-Acting-User` header comes first, not last. A `by_user` in the body or query is
   * data the peer forwarded, and two of this service's callers forward the browser's own
   * multipart body verbatim (services/web IssueService and services/portal MaintenanceService),
   * so a signed-in tenant could put a landlord's id in that field and the thread would be
   * written — and answered side-aware — as that person. The header is set from the session by
   * the calling desk and travels in a header a page script cannot add to a form, so where the
   * two disagree the header is the truth and the body is the untrusted echo.
   */
  static actorFor(req, body = {}) {
    return req.actingUser || body.by_user || body.actor || null;
  }

  /**
   * The reviewer a provider-profile decision is written as — the same rule as `actorFor`, named apart
   * because this one lands in a `by_staff` column and the directory's audit trail is what a revoked
   * provider is reinstated against.
   */
  static staffFor(req, body = {}) {
    return req.actingUser || body.by_staff || body.staff_id || null;
  }

  /**
   * Stage this call's files, or [] when the caller sent no multipart body.
   * A refusal mid-stream leaves partial staging copies behind, so they are dropped here rather than
   * left for a cleaner that does not exist.
   */
  async filesFor(req, res) {
    if (!this.thread) return [];
    try {
      return await this.thread.upload(req, res);
    } catch (err) {
      if (req.files && req.files.length) await this.thread.photos.discard(req.files).catch(() => {});
      throw err;
    }
  }

  /** GET /internal/requests?landlord_id=&tenant_id=&provider_id=&listing_id=&status=&request_id= */
  async requests(req, res, next) {
    try {
      const out = await this.maintenance.listRequests(req.query);
      this.logger.info(`GET /internal/requests ${JSON.stringify(out.filters)} → ${out.requests.length}/${out.total}${this.actorOf(req)}`);
      res.json(out);
    } catch (err) {
      next(err);
    }
  }

  /** POST /internal/requests {listing_id, tenant_id, category_id?, title, description?, urgency?} — multipart too (§ thread) */
  async createRequest(req, res, next) {
    try {
      const files = await this.filesFor(req, res);
      const request = await this.maintenance.createRequest({
        ...req.body,
        by_user: InternalController.actorFor(req, req.body),
        files,
      });
      res.status(201).json({ request });
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /internal/requests/:id/messages?by_user= — the whole thread, side-aware.
   * The viewer is a party or the answer is a 403; `can_reply`/`mine`/`can_delete` are computed for
   * that person, so web and portal render the same payload they are allowed to act on.
   */
  async threadRead(req, res, next) {
    try {
      const thread = await this.thread.read(req.params.id, InternalController.actorFor(req, req.query));
      /*
       * The thread payload is the conversation. A page also has to print the report itself — its headline, the
       * description the member typed, the urgency, which home it is — and those columns are `service_request`'s,
       * which only this service reads. Asking here, rather than making every consumer issue a second call, means
       * the two halves of one page cannot disagree about whether the caller is a party: `read()` has already
       * refused a stranger before this line runs.
       */
      const one = await this.maintenance.listRequests({ request_id: thread.request_id, limit: 1 });
      this.logger.info(`GET /internal/requests/${thread.request_id}/thread → posts=${thread.posts.length} media=${thread.media_count}${this.actorOf(req)}`);
      res.json({ ...thread, request: (one.requests && one.requests[0]) || null });
    } catch (err) {
      next(err);
    }
  }

  /** POST /internal/requests/:id/messages {body?, by_user} + optional `media` files — any party, job must be open */
  async threadPost(req, res, next) {
    try {
      const files = await this.filesFor(req, res);
      const out = await this.thread.post({
        requestId: req.params.id,
        actorId: InternalController.actorFor(req, req.body),
        body: req.body.body !== undefined ? req.body.body : req.body.message,
        files,
      });
      res.status(201).json({
        ok: true,
        role: out.role,
        message: out.message,
        attachments: out.attachments,
      });
    } catch (err) {
      next(err);
    }
  }

  /** DELETE /internal/requests/:id/attachments/:attachment_id?by_user= — the sender takes their own file back (R6) */
  async attachmentDelete(req, res, next) {
    try {
      const out = await this.thread.removeAttachment(req.params.attachment_id, InternalController.actorFor(req, req.query));
      this.logger.info(`DELETE /internal/requests/${req.params.id}/attachments/${req.params.attachment_id}${this.actorOf(req)}`);
      res.json({ ok: true, ...out });
    } catch (err) {
      next(err);
    }
  }

  /** GET /internal/request-categories — the trades a tenant may report against (services/web). */
  async requestCategories(req, res, next) {
    try {
      res.json(await this.maintenance.requestCategories());
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /internal/requests/:id/transition
   * {to, by_user, note?, quote_zar?, scheduled_for?, provider_id?, rating?, completion_notes?}
   * The single guarded §5 machine — web/portal/staff mutate requests ONLY through here.
   */
  async transition(req, res, next) {
    try {
      const request = await this.maintenance.transition(req.params.id, {
        ...req.body,
        by_user: InternalController.actorFor(req, req.body),
      });
      res.json({ ok: true, request });
    } catch (err) {
      next(err);
    }
  }

  /** GET /internal/providers?trade=&area=&q= — directory incl. ratings (§8.2). */
  async providers(req, res, next) {
    try {
      res.json(await this.maintenance.listProviders(req.query));
    } catch (err) {
      next(err);
    }
  }

  /** GET /internal/provider-profiles/:user_id — one provider + their aggregates. */
  async providerProfile(req, res, next) {
    try {
      res.json(await this.maintenance.providerProfile(req.params.user_id));
    } catch (err) {
      next(err);
    }
  }

  /** POST /internal/provider-profiles/:user_id/verification {state, by_staff, note?} */
  async verification(req, res, next) {
    try {
      const out = await this.maintenance.setVerification(req.params.user_id, {
        ...req.body, by_staff: InternalController.staffFor(req, req.body),
      });
      res.json(out);
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /internal/provider-profiles/:user_id/publication
   * {verification, profile:{business_name, trades, service_areas, bio, available}, by_staff, note?, source?, application_id?}
   *
   * roles brief §6, called by ops. The `profile` block is what a reviewer approved on the member's application
   * form; the service decides what may be published (`Validators.publication`) and what may be overwritten
   * (`ProviderRepo.seedProfile`). This route is not a general profile write and is not how a provider edits their
   * own desk — that is `PUT /api/mine/profile`, where the person is the one typing.
   */
  async publishProfile(req, res, next) {
    try {
      const out = await this.maintenance.publishProfile(req.params.user_id, {
        ...req.body, by_staff: InternalController.staffFor(req, req.body),
      });
      res.json(out);
    } catch (err) {
      next(err);
    }
  }

  /**
   * ---------------- host↔provider agreements (docs/roles-applications-contracts-brief.md §7) ----------
   *
   * These exist as HTTP rather than as portal SQL for the reason portal itself writes on its Config:
   * `maintenance.*` is this service's schema, and the desks that show the data are not the ones allowed to
   * write it. A landlord clicks "Invite" on portal; the agreement row lands here, and both desks read the
   * same endpoint, so the host's roster and the provider's invitations can never disagree about the count.
   */

  /** GET /internal/contracts?landlord_id=&provider_id=&property_id=&status= — one side's roster. */
  async contractsList(req, res, next) {
    try {
      const out = await this.contracts.list(req.query);
      this.logger.info(`GET /internal/contracts ${JSON.stringify(out.filters)} → ${out.contracts.length}/${out.total}${this.actorOf(req)}`);
      res.json(out);
    } catch (err) {
      next(err);
    }
  }

  /** GET /internal/contracts/:id — one agreement, names and scope words included. */
  async contractOne(req, res, next) {
    try {
      // The acting user is the viewer: `can_revoke` and `i_am` are side-aware, and a detail read that
      // dropped them would hand a host the provider's Accept button.
      res.json({ contract: await this.contracts.one(req.params.id, req.actingUser || null) });
    } catch (err) {
      next(err);
    }
  }

  /** POST /internal/contracts {landlord_id, provider_user_id, property_id?, trades?, rate_note?, scope_note?, valid_from?, valid_to?} */
  async createContract(req, res, next) {
    try {
      const out = await this.contracts.propose({ ...req.body, by_user: InternalController.actorFor(req, req.body) });
      res.status(out.reused ? 200 : 201).json(out);
    } catch (err) {
      next(err);
    }
  }

  /** POST /internal/contracts/:id/decide {action: accept|decline|revoke, by_user, note?} */
  async decideContract(req, res, next) {
    try {
      const out = await this.contracts.decide(req.params.id, {
        ...req.body, by_user: InternalController.actorFor(req, req.body),
      });
      res.json({ ok: true, ...out });
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /internal/contracts/:id/jobs — how much work hangs off it, for the sentence a revoke screen needs.
   *
   * Scoped by whichever party the caller names, because the service token proves a peer, not a person:
   * without it any internal caller could walk ids and count a host's jobs.
   */
  async contractJobs(req, res, next) {
    try {
      res.json(await this.contracts.jobsOn(req.params.id, {
        landlordId: req.query.landlord_id, providerId: req.query.provider_id,
      }));
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/events?after_id=&type=&limit= — the outbox pull (§3.4). */
  async events(req, res, next) {
    try {
      res.json(await this.maintenance.feed(req.query));
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { InternalController };
