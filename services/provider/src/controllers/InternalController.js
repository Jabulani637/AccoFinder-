'use strict';

/**
 * InternalController — the thin HTTP adapters for docs/CONTRACTS.md §8.2 (+ the §3.4
 * outbox pull). Every route here is behind InternalAuth (X-Internal-Token), answers
 * JSON in the platform shape, and takes no cookie: these are other services' calls,
 * made on behalf of a human whose id arrives in `X-Acting-User` for the audit line.
 *
 * No rules live in this class — it reads query/body, calls MaintenanceService, and
 * serialises. The state machine is in models/RequestTransition, the SQL is in
 * repositories/MaintenanceRepo.
 */
class InternalController {
  constructor({ maintenance, logger }) {
    this.maintenance = maintenance;
    this.logger = logger;
    for (const method of ['requests', 'createRequest', 'requestCategories', 'transition', 'providers', 'providerProfile', 'verification', 'events']) {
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
