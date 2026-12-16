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
 */
class InternalController {
  constructor({ maintenance, contracts, logger }) {
    this.maintenance = maintenance;
    this.contracts = contracts;
    this.logger = logger;
    for (const method of ['requests', 'createRequest', 'requestCategories', 'transition', 'providers', 'providerProfile', 'verification', 'publishProfile', 'events', 'contractsList', 'contractOne', 'createContract', 'decideContract', 'contractJobs']) {
      this[method] = this[method].bind(this);
    }
  }

  /** Who the calling service says is acting (audit only — §5 rights come from the row). */
  actorOf(req) {
    return req.actingUser ? ` acting_user=${req.actingUser}` : '';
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

  /** POST /internal/requests {listing_id, tenant_id, category_id?, title, description?, urgency?} */
  async createRequest(req, res, next) {
    try {
      const request = await this.maintenance.createRequest({ ...req.body, by_user: req.body.by_user || req.actingUser });
      res.status(201).json({ request });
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
        by_user: req.body.by_user || req.body.actor || req.actingUser,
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
        ...req.body, by_staff: req.body.by_staff || req.actingUser,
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
        ...req.body, by_staff: req.body.by_staff || req.actingUser,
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
      const out = await this.contracts.propose({ ...req.body, by_user: req.body.by_user || req.actingUser });
      res.status(out.reused ? 200 : 201).json(out);
    } catch (err) {
      next(err);
    }
  }

  /** POST /internal/contracts/:id/decide {action: accept|decline|revoke, by_user, note?} */
  async decideContract(req, res, next) {
    try {
      const out = await this.contracts.decide(req.params.id, {
        ...req.body, by_user: req.body.by_user || req.body.actor || req.actingUser,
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
