'use strict';
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');
const { RequestTransition } = require('../models/RequestTransition');
const { EventRepo } = require('../repositories/EventRepo');

/**
 * MaintenanceService — the business rules behind the internal domain API
 * (docs/CONTRACTS.md §8.2). This is the ONLY writer of `maintenance.service_request`
 * for other people's actions: web raises requests for tenants, portal approves /
 * assigns / confirms for landlords, staff flips verification, and every one of them
 * goes through here rather than running SQL of their own.
 *
 * What the provider's own desk does (JobService) stays untouched — the difference is
 * ownership of the ACTOR: JobService only ever acts as "me, the signed-in provider"
 * and filters on provider_id; this service acts on behalf of a declared `by_user` and
 * enforces §5 structurally (RequestTransition resolves the actor against the row's
 * own landlord_id / tenant_id / provider_id columns).
 *
 * Nothing outside `maintenance` is queried with SQL any more. Two facts used to be read
 * that way and now arrive over HTTP through MarketClient (portal, §8.1):
 *   who owns the listing (landlord_id)  → GET /internal/listings/:id
 *   is this user really the tenant       → GET /internal/applications?…&status=accepted
 * Both answer tri-state (ok / missing / down): `missing` is an authority saying "no" and
 * is refused with 403/404, `down` degrades — the internal caller's assertion is accepted,
 * flagged `tenancy_verified:false` in the response and logged at WARN, because web/portal
 * validate the human's rights before calling §8.2 at all (CONTRACTS §4).
 *
 * Every state move is one transaction: row lock → guarded UPDATE → history → outbox.
 */
class MaintenanceService {
  constructor({ db, requests, profiles, directory, events, identity, market, logger }) {
    this.db = db;
    this.requests = requests;
    this.profiles = profiles;
    this.directory = directory;
    this.events = events;
    this.identity = identity;
    this.market = market || null;
    this.logger = logger;
  }

  static requestId(raw) {
    const id = Validators.positiveId(raw);
    if (!id) throw HttpError.notFound('No such maintenance request');
    return id;
  }

  static userId(raw) {
    const id = Validators.positiveId(raw);
    if (!id) throw HttpError.badRequest('bad_user_id', 'User ids are positive integers');
    return id;
  }

  /** A request row as consumers see it, plus what §5 allows next from its state. */
  static shape(row) {
    if (!row) return null;
    return {
      ...row,
      next_states: RequestTransition.nextStates(row.status),
      is_terminal: RequestTransition.nextStates(row.status).length === 0,
      listing_label: row.listing_title || (row.listing_id ? `Listing #${row.listing_id}` : ''),
    };
  }

  /**
   * pg hands BIGINT/NUMERIC back as strings (they can exceed 2^53). Ids stay strings —
   * they are opaque keys — but the small aggregates are what a picker sorts on, so
   * those become real JSON numbers here.
   */
  static AGGREGATE_NUMBERS = ['avg_rating', 'rated_jobs', 'confirmed_jobs', 'awaiting_confirm', 'active_jobs', 'all_jobs', 'position'];

  static numbers(row) {
    const out = { ...row };
    for (const key of MaintenanceService.AGGREGATE_NUMBERS) {
      if (out[key] === undefined || out[key] === null) continue;
      const n = Number(out[key]);
      out[key] = Number.isFinite(n) ? (key === 'avg_rating' ? Math.round(n * 100) / 100 : n) : 0;
    }
    return out;
  }

  /** Outbox append (§3.4) — one per state move, plus provider.job.assigned on assign. */
  async #emit(target, { type, actor, payload }) {
    const row = await this.events.insert(target, { type, actor, payload });
    return row ? row.id : null;
  }

  /**
   * Property context for §8.2 consumers, over HTTP (CONTRACTS §8.1). A response to
   * another service must not fail because the listings service is down, so any problem
   * leaves the rows as they are with `listing_context:'unavailable'` and the consumer
   * still gets ids + statuses it can act on.
   */
  async #withListingContext(rows) {
    const list = Array.isArray(rows) ? rows : [rows].filter(Boolean);
    if (!this.market || !list.length) {
      for (const row of list) if (row) row.listing_context = row.listing_context || 'unavailable';
      return rows;
    }
    try {
      return await this.market.decorate(list);
    } catch (err) {
      if (this.logger) this.logger.warn(`listing context decoration failed: ${err.message}`);
      for (const row of list) row.listing_context = 'unavailable';
      return rows;
    }
  }

  // ------------------------------------------------------- §8.2 GET /internal/requests

  /**
   * @param {object} query landlord_id | tenant_id | provider_id | listing_id |
   *                       request_id (one row) | status (repeatable/comma) |
   *                       after_id | limit | page
   */
  async listRequests(query = {}) {
    const statuses = Validators.statusList(
      Array.isArray(query.status) ? query.status : [query.status, query.statuses].filter(Boolean).join(','),
      RequestTransition.STATUSES
    );
    const filters = {
      landlordId: Validators.positiveId(query.landlord_id),
      tenantId: Validators.positiveId(query.tenant_id),
      providerId: Validators.positiveId(query.provider_id),
      listingId: Validators.positiveId(query.listing_id),
      requestId: Validators.positiveId(query.request_id),
      fromId: Validators.positiveId(query.after_id),
      statuses: statuses.length ? statuses : null,
    };
    const limit = Math.min(Validators.positiveId(query.limit) || 100, 500);
    const page = Math.max(Validators.positiveId(query.page) || 1, 1);
    const offset = (page - 1) * limit;

    const [rawRows, total] = await Promise.all([
      this.requests.list(filters, { limit, offset }),
      this.requests.count(filters),
    ]);
    const rows = await this.#withListingContext(rawRows);
    return {
      requests: rows.map((r) => MaintenanceService.shape(r)),
      total,
      page,
      per_page: limit,
      filters: {
        landlord_id: filters.landlordId,
        tenant_id: filters.tenantId,
        provider_id: filters.providerId,
        listing_id: filters.listingId,
        request_id: filters.requestId,
        status: statuses,
      },
    };
  }

  // ------------------------------------------------------- §8.2 POST /internal/requests

  /**
   * web calls this on the tenant's behalf (CONTRACTS §4 "services/web — maintenance
   * additions"). The row is always `pending`. The two ownership facts are resolved
   * OVER HTTP against portal (§8.1), never with SQL against `listings`/`applications`:
   *
   *  - landlord_id comes from the LISTING when the listings service can answer, and a
   *    caller that passes one anyway is refused when it disagrees;
   *  - the §5 tenancy rule (tenant = holder of an accepted application) is re-checked
   *    here, so a bad caller cannot invent a work order on someone's house.
   *
   * When the listings service cannot answer at all (breaker open / §8.1 not shipped),
   * the response says so — `context.listing_verified` / `context.tenancy_verified`
   * false, landlord_id taken from the internal caller, one WARN in the log — instead of
   * either blocking the tenant's request or pretending it was verified (ARCHITECTURE §9.3).
   */
  async createRequest(input = {}) {
    const errors = {};
    const listingId = Validators.positiveId(input.listing_id);
    if (!listingId) errors.listing_id = 'listing_id is required';
    const tenantId = Validators.positiveId(input.tenant_id);
    if (!tenantId) errors.tenant_id = 'tenant_id is required';

    const title = Validators.text(input.title, { min: 3, max: 200, required: true, name: 'title' });
    if (title.error) errors.title = title.error;
    const description = Validators.text(input.description, { max: 4000, name: 'description' });
    if (description.error) errors.description = description.error;
    const urgency = Validators.oneOf(input.urgency, RequestTransition.URGENCIES, { name: 'urgency', fallback: 'standard' });
    if (urgency.error) errors.urgency = urgency.error;
    const categoryId = input.category_id === undefined || input.category_id === null || input.category_id === ''
      ? null : Validators.positiveId(input.category_id);
    if (input.category_id && !categoryId) errors.category_id = 'category_id must be a known service_category id';
    const claimedLandlord = Validators.positiveId(input.landlord_id);

    if (Object.keys(errors).length) throw HttpError.validation('Check the highlighted fields', errors);

    // --- who owns the property: portal answers, we do not read its schema ------------
    const listingHit = this.market
      ? await this.market.listing(listingId)
      : { state: 'down', data: null };
    if (listingHit.state === 'missing') {
      throw HttpError.notFound(`Listing ${listingId} does not exist (per the listings service)`);
    }
    let landlordId = claimedLandlord;
    if (listingHit.state === 'ok') {
      const owner = Validators.positiveId(listingHit.data.landlord_id);
      if (!owner) {
        throw HttpError.badRequest('listing_without_landlord', `Listing ${listingId} has no landlord id — it cannot take maintenance work`);
      }
      if (landlordId && landlordId !== owner) {
        throw HttpError.forbidden(`landlord_id ${landlordId} does not own listing ${listingId} — its landlord is ${owner}`);
      }
      landlordId = owner;
    } else if (!landlordId) {
      throw HttpError.validation('Check the highlighted fields', {
        landlord_id: `The listings service (${this.market ? this.market.baseUrl : 'not wired'}) is not answering, `
          + 'so an internal caller must state landlord_id explicitly.',
      });
    }

    // --- is this user actually the occupant? (§5, again portal's data over HTTP) -----
    const tenancyHit = this.market
      ? await this.market.tenancy({ listingId, tenantId })
      : { state: 'down', data: null };
    if (tenancyHit.state === 'missing') {
      throw HttpError.forbidden(
        `User ${tenantId} has no accepted application on listing ${listingId}, so they are not its tenant (§5)`
      );
    }
    const verified = listingHit.state === 'ok' && tenancyHit.state === 'ok';
    if (!verified && this.logger) {
      this.logger.warn(
        `request for listing=${listingId} tenant=${tenantId} accepted on the caller's assertion — `
        + `listings service state listing=${listingHit.state} tenancy=${tenancyHit.state} (§9.3)`
      );
    }

    if (categoryId) {
      const category = await this.requests.category(categoryId);
      if (!category) throw HttpError.badRequest('unknown_category', `service_category ${categoryId} does not exist`);
    }

    const byUser = Number(input.by_user || input.created_by || tenantId);
    const created = await this.db.withTransaction(async (tx) => {
      const row = await this.requests.insert(tx, {
        listingId,
        tenantId,
        landlordId,
        categoryId,
        title: title.value,
        description: description.value,
        urgency: urgency.value,
      });
      await this.requests.insertHistory(tx, {
        requestId: row.id, fromStatus: 'created', toStatus: 'pending',
        note: verified ? 'Maintenance request raised' : 'Maintenance request raised (ownership asserted by the calling service)',
        byUserId: byUser,
      });
      await this.#emit(tx, {
        type: 'service_request.status.changed',
        actor: String(byUser),
        payload: {
          request_id: Number(row.id), from: 'created', to: 'pending',
          listing_id: Number(listingId), landlord_id: Number(landlordId),
          tenant_id: Number(tenantId), urgency: urgency.value,
          ownership_verified: verified,
        },
      });
      return row;
    });

    this.logger.info(`request #${created.id} created listing=${listingId} tenant=${tenantId} landlord=${landlordId} verified=${verified ? 'yes' : 'caller-asserted'}`);
    const full = await this.requests.find(created.id);
    const [decorated] = await this.#withListingContext([full || created]);
    const shaped = MaintenanceService.shape(decorated);
    shaped.context = {
      listing_verified: listingHit.state === 'ok',
      tenancy_verified: tenancyHit.state === 'ok',
      listing_source: listingHit.state === 'ok' ? listingHit.data.source : null,
    };
    return shaped;
  }

  // ------------------------------------- §8.2 GET /internal/request-categories

  /** The trades a tenant can raise a request against — this service's own table. */
  async requestCategories() {
    const rows = await this.profiles.categories();
    return {
      categories: rows.map((c) => ({ id: Number(c.id), slug: c.slug, name: c.name })),
    };
  }

  // ------------------------------------- §8.2 POST /internal/requests/:id/transition

  /**
   * The single guarded state machine everyone outside this service mutates through.
   * @param {number} requestId
   * @param {object} body {to, by_user, note?, quote_zar?, scheduled_for?, provider_id?, rating?, completion_notes?}
   */
  async transition(rawId, input = {}) {
    const requestId = MaintenanceService.requestId(rawId);
    const { values, errors } = RequestTransition.validate(input);

    const result = await this.db.withTransaction(async (tx) => {
      const locked = await this.requests.lockForUpdate(requestId, tx);
      if (!locked) throw HttpError.notFound('No such maintenance request');

      const current = await this.requests.find(requestId, tx);
      const edge = RequestTransition.resolve(current, values, errors);

      if (values.to === 'assigned') {
        const assignee = await this.requests.assigneeFor(values.provider_id, tx);
        if (!assignee) {
          throw HttpError.badRequest('unknown_provider', `User ${values.provider_id} has no provider profile — they cannot be assigned work`);
        }
        if (assignee.verification === 'suspended') {
          throw HttpError.forbidden(`Provider ${values.provider_id} is suspended`);
        }
        // R3: the desk's availability switch is a one-column write, and this is the column's
        // consequence. Without it "Available for work" is a decoration a landlord overrides.
        if (!assignee.available) {
          throw new HttpError(409, 'provider_unavailable',
            `Provider ${values.provider_id} is not taking new jobs right now — pick someone available, or ask them to switch back on.`);
        }
      }

      // §5: the provider half is only ever applied to the row assigned to that provider.
      const expectProviderId = edge.by.length === 1 && edge.by[0] === 'provider' ? current.provider_id : null;
      const columns = RequestTransition.columnsFor(edge, values);

      const updated = await this.requests.applyTransition(tx, {
        requestId,
        from: current.status,
        to: values.to,
        set: columns,
        expectProviderId,
      });
      if (!updated) {
        throw HttpError.conflict(`service_request ${requestId} moved while this request was being handled — nothing was changed`);
      }

      const note = values.completion_notes && !values.note ? values.completion_notes : values.note;
      await this.requests.insertHistory(tx, {
        requestId, fromStatus: current.status, toStatus: values.to, note, byUserId: values.by_user,
      });
      const eventId = await this.#emit(tx, {
        type: 'service_request.status.changed',
        actor: String(values.by_user),
        payload: {
          request_id: Number(requestId), from: current.status, to: values.to,
          listing_id: Number(current.listing_id), landlord_id: Number(current.landlord_id),
          tenant_id: Number(current.tenant_id), provider_id: updated.provider_id ? Number(updated.provider_id) : null,
          rating: updated.rating ? Number(updated.rating) : null,
        },
      });
      // §4 portal: assigning a provider announces the job on top of the status change.
      let assignedEventId = null;
      if (values.to === 'assigned') {
        assignedEventId = await this.#emit(tx, {
          type: 'provider.job.assigned',
          actor: String(values.by_user),
          payload: {
            request_id: Number(requestId), provider_id: Number(updated.provider_id),
            listing_id: Number(current.listing_id), landlord_id: Number(current.landlord_id),
            quote_zar: updated.quote_zar === null || updated.quote_zar === undefined ? null : Number(updated.quote_zar),
            scheduled_for: updated.scheduled_for || null,
          },
        });
      }
      return { row: await this.requests.find(requestId, tx), eventId, assignedEventId, edge };
    });

    this.logger.info(`request #${requestId} ${result.edge.actor} move → ${values.to} by=${values.by_user}`);
    // Listing context is NOT part of the transaction — a slow listings service must not
    // hold the row lock (§9.2). Decoration happens after commit and can only degrade.
    const [decorated] = await this.#withListingContext([result.row]);
    const shaped = MaintenanceService.shape(decorated);
    shaped.context = { listing_verified: shaped.listing_context === 'live' };
    return shaped;
  }

  // ------------------------------------------------ §8.2 GET /internal/providers

  /**
   * The directory portal's provider picker reads (profile + rating aggregates).
   * Named `listProviders`, not `directory`, because `this.directory` is the injected
   * DirectoryRepo — a same-named method would be shadowed by the property.
   * `trade` accepts a service_category id or its slug (`plumbing`), `area` is a
   * substring of service_areas, `q` searches business name / bio / areas.
   */
  async listProviders(query = {}) {
    const tradeRaw = String(query.trade === undefined ? '' : query.trade).trim();
    let tradeId = Validators.positiveId(tradeRaw);
    if (tradeRaw && !tradeId) {
      const category = await this.profiles.categoryBySlug(tradeRaw.toLowerCase());
      if (!category) throw HttpError.badRequest('unknown_trade', `No service category "${tradeRaw}"`);
      tradeId = Number(category.id);
    }
    const area = String(query.area || '').trim().slice(0, 60) || null;
    const q = String(query.q || '').trim().slice(0, 60) || null;
    const limit = Math.min(Validators.positiveId(query.limit) || 60, 200);

    const [rows, categories, totals] = await Promise.all([
      this.directory.search({ tradeId, area, q, limit }),
      this.profiles.categories(),
      this.directory.totals(),
    ]);
    const tradeNames = new Map(categories.map((c) => [Number(c.id), c.name]));
    const cards = await this.identity.users(rows.map((r) => r.user_id));

    return {
      totals,
      filters: { trade: tradeId, trade_slug: tradeRaw ? String(tradeRaw).toLowerCase() : null, area, q },
      providers: rows.map((row) => ({
        ...MaintenanceService.numbers(row),
        display_name: this.identity.displayName(cards.get(String(row.user_id)), row.user_id),
        trade_names: (row.trades || []).map((t) => tradeNames.get(Number(t)) || `#${t}`),
        service_areas: row.service_areas || [],
      })),
    };
  }

  // ---------------------------------- §8.2 GET /internal/provider-profiles/:user_id

  async providerProfile(rawUserId) {
    const userId = MaintenanceService.userId(rawUserId);
    const [row, categories] = await Promise.all([
      this.requests.providerWithStats(userId),
      this.profiles.categories(),
    ]);
    if (!row) throw HttpError.notFound(`User ${userId} has no provider profile`);
    const tradeNames = new Map(categories.map((c) => [Number(c.id), c.name]));
    const card = await this.identity.user(userId);
    return {
      provider: {
        ...MaintenanceService.numbers(row),
        display_name: this.identity.displayName(card, userId),
        trade_names: (row.trades || []).map((t) => tradeNames.get(Number(t)) || `#${t}`),
      },
    };
  }

  // ------------------ §8.2 POST /internal/provider-profiles/:user_id/verification

  /**
   * staff's verify queue (CONTRACTS §4 services/staff). A provider who has never
   * opened this portal still has no profile row, so one is created lazily here —
   * staff must be able to verify paperwork for a signup that predates the desk.
   */
  async setVerification(rawUserId, input = {}) {
    const userId = MaintenanceService.userId(rawUserId);
    const state = Validators.oneOf(input.state || input.verification, RequestTransition.VERIFICATION_STATES, { name: 'state', required: true });
    if (state.error || !state.value) {
      throw HttpError.validation('Check the highlighted fields', { state: state.error || 'state is required' });
    }
    const byStaff = Validators.positiveId(input.by_staff !== undefined ? input.by_staff : input.staff_id);
    if (!byStaff) throw HttpError.badRequest('bad_staff_id', 'by_staff must be the positive id of the staff user');
    const note = Validators.text(input.note, { max: 500, name: 'note' });
    if (note.error) throw HttpError.validation('Check the highlighted fields', { note: note.error });

    const outcome = await this.db.withTransaction(async (tx) => {
      await this.profiles.ensure(userId, tx);
      const assignee = await this.requests.assigneeFor(userId, tx);
      const previous = assignee ? assignee.verification : null;
      const updated = await this.requests.setVerification(tx, userId, state.value);
      await this.#emit(tx, {
        type: 'provider.verification.changed',
        actor: `staff:${byStaff}`,
        payload: { provider_user_id: Number(userId), from: previous, to: state.value, by_staff: byStaff, note: note.value || '' },
      });
      return { updated, previous };
    }).catch((err) => {
      // provider_profile.user_id is a FK onto account.users and this service holds no
      // SELECT grant on `account` — the insert itself is the existence check.
      if (err && err.code === '23503') throw HttpError.notFound(`User ${userId} does not exist`);
      throw err;
    });

    this.logger.info(`verification user=${userId} ${outcome.previous}→${state.value} by staff=${byStaff}`);
    const [full, categories] = await Promise.all([
      this.requests.providerWithStats(userId),
      this.profiles.categories(),
    ]);
    const tradeNames = new Map(categories.map((c) => [Number(c.id), c.name]));
    const provider = MaintenanceService.numbers(full || outcome.updated || {});
    return {
      ok: true,
      provider: {
        ...provider,
        trade_names: (provider.trades || []).map((t) => tradeNames.get(Number(t)) || `#${t}`),
      },
      previous: outcome.previous,
      verification: state.value,
    };
  }

  // ------------------------------------------------------ §3.4 GET /api/events

  /**
   * §3.4 pull feed. Only the types this service owns are publishable — in v1 the
   * `platform.events` TABLE is shared with web/portal/staff, so an unscoped tail from
   * this port would rebroadcast someone else's domain events (EventRepo.OWNED_TYPES).
   */
  async feed(query = {}) {
    const afterId = Validators.positiveId(query.after_id !== undefined ? query.after_id : query.after) || 0;
    const rawTypes = Array.isArray(query.type) ? query.type : String(query.type || '').split(',');
    const types = [];
    for (const item of rawTypes) {
      const s = String(item || '').trim().toLowerCase().replace(/\s+/g, '_');
      if (s && !types.includes(s)) types.push(s);
    }
    const stranger = types.find((t) => !EventRepo.owns(t));
    if (stranger) {
      throw HttpError.badRequest('unowned_event_type',
        `This service publishes only ${EventRepo.OWNED_TYPES.join(', ')} — "${stranger}" belongs to another service's outbox`);
    }
    const limit = Math.min(Validators.positiveId(query.limit) || 50, 200);
    const rows = await this.events.tail({ afterId, types, limit });
    const latest = await this.events.latestId(types);
    return {
      events: rows.map((e) => ({ ...e, payload: MaintenanceService.jsonPayload(e.payload) })),
      published_types: EventRepo.OWNED_TYPES,
      after_id: afterId,
      next_id: rows.length ? String(rows[rows.length - 1].id) : String(afterId),
      latest_id: latest,
    };
  }

  /** node-pg already gives an object for JSONB; a text column must not crash the feed. */
  static jsonPayload(value) {
    if (value && typeof value === 'object') return value;
    try {
      return JSON.parse(String(value || '{}'));
    } catch (err) {
      return {};
    }
  }
}

module.exports = { MaintenanceService };
