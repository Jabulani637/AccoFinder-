'use strict';
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');
const { RequestTransition } = require('../models/RequestTransition');
const { EventRepo } = require('../repositories/EventRepo');
const { REQUEST_SOURCES } = require('../repositories/MaintenanceRepo');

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
  constructor({ db, requests, contracts = null, profiles, directory, events, identity, market, logger, thread = null }) {
    this.db = db;
    this.requests = requests;
    /** §7: assigning a job is the second way an agreement comes into existence, and it is the same row. */
    this.contracts = contracts;
    this.profiles = profiles;
    this.directory = directory;
    this.events = events;
    this.identity = identity;
    this.market = market || null;
    this.logger = logger;
    /**
     * The issue thread (db/migrations/2026-12-18-issue-thread.sql): a tenant's report may arrive with
     * photographs and a clip, and those rows live in `maintenance` like everything else written here. It is a
     * collaborator rather than more methods on this class because a reply moves no state — see
     * IssueThreadService's header. When no files are sent, `createRequest` never calls it, so a JSON caller
     * sees the behaviour that shipped before.
     */
    this.thread = thread;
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

  /**
   * A refused foreign key on the insert, said as the field the caller has to fix.
   *
   * Only reachable when the listings service was not answering (§9.3 lets an unverified id through on the
   * caller's word), so the database is the last component that knows whether the building exists. Its
   * constraint name is the only reliable signal of which reference failed, so this reads the constraint and
   * not the message text. Anything that is not a foreign-key violation is rethrown untouched — a dead
   * connection is not the caller's bad id, and saying so would send them chasing the wrong thing.
   */
  static referenceError(err, ids = {}) {
    if (!err || err.code !== '23503') return err;
    const constraint = String(err.constraint || err.message || '');
    if (constraint.includes('property_id')) {
      return HttpError.badRequest('unknown_property',
        `No building with id ${ids.propertyId ?? ids.listingId ?? '?'} exists on AccoFinder.`);
    }
    if (constraint.includes('listing_id')) {
      return HttpError.badRequest('unknown_listing', `No listing with id ${ids.listingId ?? '?'} exists on AccoFinder.`);
    }
    if (constraint.includes('tenant_id')) {
      return HttpError.badRequest('unknown_tenant', `No member with id ${ids.tenantId ?? '?'} exists on AccoFinder.`);
    }
    if (constraint.includes('landlord_id')) {
      return HttpError.badRequest('unknown_landlord', `No member with id ${ids.landlordId ?? '?'} exists on AccoFinder.`);
    }
    if (constraint.includes('raised_by') || constraint.includes('created_by')) {
      return HttpError.badRequest('unknown_user', 'The member named as the raiser of this job does not exist.');
    }
    return HttpError.badRequest('unknown_reference', 'This job names something that does not exist on AccoFinder.');
  }

  /** A request row as consumers see it, plus what §5 allows next from its state. */
  static shape(row) {
    if (!row) return null;
    return {
      ...row,
      next_states: RequestTransition.nextStates(row.status),
      is_terminal: RequestTransition.nextStates(row.status).length === 0,
      listing_label: row.listing_title || (row.listing_id ? `Listing #${row.listing_id}` : ''),
      // §7: a host-raised job has no listing at all — the building is the whole claim. Consumers that
      // printed `listing_label` would show a blank card, so "where is it" is one word for both kinds.
      place_label: row.listing_title
        || (row.listing_id ? `Listing #${row.listing_id}`
          : (row.property_name || (row.property_id ? `Property #${row.property_id}` : ''))),
      is_host_raised: row.source === 'host_request',
      has_contract: Boolean(row.contract_id),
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
   * Place context for §8.2 consumers, over HTTP (CONTRACTS §8.1): the listing for an occupant's report,
   * the building for a host-raised job, and both for a row that somehow has each. A response to another
   * service must not fail because the listings service is down, so any problem leaves the rows as they are
   * with `listing_context`/`property_context:'unavailable'` and the consumer still gets ids + statuses it
   * can act on.
   */
  async #withPlaceContext(rows) {
    const list = Array.isArray(rows) ? rows : [rows].filter(Boolean);
    if (!this.market || !list.length) {
      for (const row of list) if (row) row.listing_context = row.listing_context || 'unavailable';
      return rows;
    }
    try {
      const decorated = await this.market.decorate(list);
      await this.market.decorateProperties(list);
      return decorated;
    } catch (err) {
      if (this.logger) this.logger.warn(`place context decoration failed: ${err.message}`);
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
      // §7: a host's jobs list spans two origins — units a tenant reported and buildings the host raised
      // work on — so the read needs the property and the source, not only the listing.
      propertyId: Validators.positiveId(query.property_id),
      contractId: Validators.positiveId(query.contract_id),
      source: Validators.oneOf(query.source, REQUEST_SOURCES, { name: 'source' }).value,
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
    const rows = await this.#withPlaceContext(rawRows);
    const shaped = rows.map((r) => MaintenanceService.shape(r));
    /**
     * What each row's thread holds, for the whole page in one statement. A host's queue wants to be sorted by
     * "is anybody waiting on me", which `created_at` cannot answer: a job raised three weeks ago and answered
     * an hour ago is not the stale one it looks like. A composition without a thread (or a caller that only
     * wants ids) keeps the payload exactly as it was.
     */
    if (this.thread && shaped.length) {
      const sums = await this.thread.summaries(shaped.map((r) => r.id));
      for (const row of shaped) {
        row.thread = sums.get(String(row.id))
          || { photos: 0, videos: 0, posts: 0, last_activity_at: null, last_activity_label: '' };
      }
    }
    return {
      requests: shaped,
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
   * Two ways a job enters the table, and they differ in who is speaking
   * (docs/roles-applications-contracts-brief.md §7):
   *
   *  - a TENANT reports a fault (web raises this): `listing_id` + `tenant_id` are both required, because the
   *    listing is what proves the reporter lives there. The two ownership facts are resolved OVER HTTP against
   *    portal (§8.1), never with SQL against `listings`/`applications`: landlord_id comes from the LISTING
   *    (and a caller that passes one anyway is refused when it disagrees), and the §5 tenancy rule (tenant =
   *    holder of an accepted application) is re-checked here, so a bad caller cannot invent a work order on
   *    someone's house;
   *  - a HOST raises work on their own building (portal's host desk): the flat may be empty between lettings,
   *    so there is no listing and no occupant to prove anything — `property_id` is the whole claim, and the
   *    check that replaces the tenancy proof is "portal says this building is yours".
   *
   * When portal cannot answer at all (breaker open / §8.1 not shipped), the response says so — `context.*`
   * flags false, the caller's ids accepted, one WARN in the log — instead of either blocking the job or
   * pretending it was verified (ARCHITECTURE §9.3).
   */
  async createRequest(input = {}) {
    const errors = {};
    const listingId = Validators.positiveId(input.listing_id);
    const propertyId = Validators.positiveId(input.property_id);
    const namedTenant = Validators.positiveId(input.tenant_id);
    const byUser = Validators.positiveId(input.by_user !== undefined ? input.by_user : input.created_by);

    if (!listingId && !propertyId) {
      errors.listing_id = 'listing_id (the occupied home) or property_id (a building you own) is required';
    }
    /*
     * A report from inside a unit names its occupant — and the occupant is whoever the calling service says is
     * acting, not whatever the form happens to carry. web pipes the member's raw multipart stream straight to
     * this route without ever reading the body (that is how an 80 MB clip stays off the rendering core), so the
     * field cannot come from the form. Deriving it from the actor is also the stronger of the two rules: a
     * hidden `tenant_id` input would let one member file a report in another member's name and the §5 tenancy
     * check below would pass it, because that other member does hold the accepted application. A body that
     * names somebody else is therefore refused rather than obeyed.
     */
    const tenantId = namedTenant || byUser;
    if (listingId && !tenantId) {
      errors.tenant_id = 'a report on a listing names its occupant — send tenant_id, or act as the member who lives there';
    }
    if (listingId && namedTenant && byUser && namedTenant !== byUser) {
      errors.tenant_id = `tenant_id ${namedTenant} is not the acting user ${byUser}: a member reports only their own home`;
    }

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

    // The caller may name the source; what it may not do is claim a tenant's report for a row that has no
    // tenant. `source` is a statement about who raised the job, and the row's own shape outranks the body.
    const source = Validators.oneOf(input.source, REQUEST_SOURCES, {
      name: 'source', fallback: listingId ? 'tenant_report' : 'host_request',
    });
    if (source.error) throw HttpError.badRequest('bad_source', source.error);
    if (!listingId && source.value === 'tenant_report') source.value = 'host_request';

    const context = {
      listing_verified: false, tenancy_verified: false, property_verified: false, listing_source: null,
    };
    let landlordId = claimedLandlord;

    if (listingId) {
      // --- who owns the property: portal answers, we do not read its schema ------------
      const listingHit = this.market
        ? await this.market.listing(listingId)
        : { state: 'down', data: null };
      if (listingHit.state === 'missing') {
        throw HttpError.notFound(`Listing ${listingId} does not exist (per the listings service)`);
      }
      if (listingHit.state === 'ok') {
        const owner = Validators.positiveId(listingHit.data.landlord_id);
        if (!owner) {
          throw HttpError.badRequest('listing_without_landlord', `Listing ${listingId} has no landlord id — it cannot take maintenance work`);
        }
        if (landlordId && landlordId !== owner) {
          throw HttpError.forbidden(`landlord_id ${landlordId} does not own listing ${listingId} — its landlord is ${owner}`);
        }
        landlordId = owner;
        context.listing_verified = true;
        context.listing_source = listingHit.data.source;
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
      context.tenancy_verified = tenancyHit.state === 'ok';
    } else {
      // --- a building, not a unit: the host's claim, checked against portal's own roll-up -------
      const hit = this.market
        ? await this.market.property(propertyId)
        : { state: 'down', data: null };
      if (hit.state === 'missing') {
        throw HttpError.notFound(`Property ${propertyId} does not exist (per the listings service)`);
      }
      if (hit.state === 'ok') {
        const owner = Validators.positiveId(hit.data.landlord_id);
        if (!owner) {
          throw HttpError.badRequest('property_without_landlord', `Property ${propertyId} has no landlord id — it cannot take maintenance work`);
        }
        if (landlordId && landlordId !== owner) {
          throw HttpError.forbidden(`landlord_id ${landlordId} does not own property ${propertyId} — its landlord is ${owner}`);
        }
        landlordId = owner;
        context.property_verified = true;
      } else if (!landlordId) {
        throw HttpError.validation('Check the highlighted fields', {
          landlord_id: `The listings service (${this.market ? this.market.baseUrl : 'not wired'}) is not answering, `
            + `so an internal caller must state landlord_id explicitly for property ${propertyId}.`,
        });
      }
      // A host raises this as themselves on their own portal, so the raiser and the owner are one account.
      // `scheduled` is the only source that legitimately arrives from somebody else — a planned inspection —
      // which is why the check is skipped for it rather than widened into a rule nothing asked for.
      if (source.value === 'host_request' && byUser && landlordId && byUser !== landlordId) {
        throw HttpError.forbidden(
          `property ${propertyId} belongs to landlord ${landlordId}, so only that account can raise a job on it`
          + ` — you passed by_user ${byUser}`
        );
      }
    }

    const verified = context.listing_verified && context.tenancy_verified;
    const ownershipVerified = listingId ? verified : context.property_verified;
    if (!ownershipVerified && this.logger) {
      this.logger.warn(
        `request ${listingId ? `listing=${listingId} tenant=${tenantId}` : `property=${propertyId}`} `
        + `accepted on the caller's assertion — listings service states listing=${context.listing_verified ? 'ok' : 'down'}`
        + ` tenancy=${context.tenancy_verified ? 'ok' : 'down'} property=${context.property_verified ? 'ok' : 'down'} (§9.3)`
      );
    }

    if (categoryId) {
      const category = await this.requests.category(categoryId);
      if (!category) throw HttpError.badRequest('unknown_category', `service_category ${categoryId} does not exist`);
    }

    const raiser = byUser || (listingId && tenantId ? tenantId : landlordId);

    /**
     * A report's files are proved from their own headers and published BEFORE the row exists, so a member who
     * picked nine photos is told "six is the maximum" without a half-written job appearing in the host's
     * queue. `input.files` is multer's staging output, handed over by `InternalController` after it ran the
     * thread's uploader: web forwards a multipart body byte-for-byte (§8.1), so the file the member picked is
     * the file sniffed here. With no files this returns [] and the rest of the method is what it always was.
     */
    const staged = this.thread ? await this.thread.stageReportMedia(input.files || []) : [];
    let created;
    try {
      created = await this.db.withTransaction(async (tx) => {
        const row = await this.requests.insert(tx, {
          listingId: listingId || null,
          tenantId: tenantId || null,
          landlordId,
          categoryId,
          title: title.value,
          description: description.value,
          urgency: urgency.value,
          propertyId: propertyId || null,
          source: source.value,
          raisedBy: raiser,
        });
        // Same transaction as the job: an attachment row that survives without its request is a file no page
        // can list, and one written without its bytes is a broken image on a host's screen.
        if (staged.length) await this.thread.storeReportMedia(tx, row.id, raiser, staged);
        await this.requests.insertHistory(tx, {
          requestId: row.id, fromStatus: 'created', toStatus: 'pending',
          note: ownershipVerified
            ? (source.value === 'host_request' ? 'Job raised by the host' : 'Maintenance request raised')
            : 'Job raised on the calling service’s assertion of ownership',
          byUserId: raiser,
        });
        await this.#emit(tx, {
          type: 'service_request.status.changed',
          actor: String(raiser),
          payload: {
            request_id: Number(row.id), from: 'created', to: 'pending',
            listing_id: listingId ? Number(listingId) : null,
            property_id: propertyId ? Number(propertyId) : null,
            landlord_id: Number(landlordId),
            tenant_id: tenantId ? Number(tenantId) : null,
            urgency: urgency.value,
            source: source.value,
            ownership_verified: ownershipVerified,
            media: staged.length,
          },
        });
        return row;
      });
    } catch (err) {
      // The transaction wrote nothing, so the published bytes name no row. Take them back before the caller
      // sees the refusal: a job that fails twice would otherwise leave a file on disk for every attempt.
      if (staged.length) await this.thread.abandonReportMedia(staged);
      // The foreign keys are the last true statement about an id when the listings service was not answering
      // (§9.3 lets the caller's assertion through), so a database error here is a fact about the request, not
      // a fault in this service. Left as it is, it surfaces as a 500 and the host's desk says "Something went
      // wrong on our side. Try again." — which invites them to retry the impossible building.
      throw MaintenanceService.referenceError(err, { propertyId, listingId, tenantId, landlordId });
    }

    this.logger.info(`request #${created.id} ${source.value} `
      + `${listingId ? `listing=${listingId} tenant=${tenantId}` : `property=${propertyId}`} `
      + `landlord=${landlordId} verified=${ownershipVerified ? 'yes' : 'caller-asserted'} media=${staged.length}`);
    const full = await this.requests.find(created.id);
    const [decorated] = await this.#withPlaceContext([full || created]);
    const shaped = MaintenanceService.shape(decorated);
    shaped.context = { ...context, verified: ownershipVerified };
    shaped.media_count = staged.length;
    /** The host is told a job arrived and how much evidence came with it. Nothing here depends on the
     * notice going out: `NotifyClient.send` swallows its own failures, so a notify service that is down
     * costs the bell, never the report the member just filed. */
    if (this.thread) {
      shaped.told = await this.thread.announceReport(shaped, { authorId: raiser, media: staged });
    }
    return shaped;
  }

  // ------------------------------------- §8.2 GET /internal/request-categories

  /** The trades a tenant can raise a request against — this service's own table. */
  async requestCategories() {
    const rows = await this.profiles.categories();
    return {
      categories: rows.map((c) => ({ id: Number(c.id), slug: c.slug, name: c.name })),
      /*
       * The upload caps ride along with the trade list because that is the one call every composer already
       * makes. A form that guesses them says "25 MB each" on a desk configured for 100, and the member learns
       * the real number from a refusal — which is the worst place to read a limit. Additive, so the consumers
       * that only ever read `categories` (portal's picker) are unaffected.
       */
      uploads: this.thread ? this.thread.caps() : null,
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

      // §7: a job that names a provider always names an agreement too. When the host and that provider have
      // live terms, the job reads its rate off them; when they do not, one is opened with
      // `scope_note = 'single job'` rather than the assignment being refused — a burst pipe must never wait
      // on paperwork. Inside this transaction, so the pair is never half-written.
      if (values.to === 'assigned' && this.contracts) {
        columns.contract_id = await this.contracts.contractForJob(tx, {
          landlordId: current.landlord_id,
          providerId: values.provider_id,
          propertyId: current.property_id,
          requestId,
        });
      }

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
          listing_id: current.listing_id ? Number(current.listing_id) : null,
          property_id: current.property_id ? Number(current.property_id) : null,
          landlord_id: Number(current.landlord_id),
          tenant_id: current.tenant_id ? Number(current.tenant_id) : null,
          provider_id: updated.provider_id ? Number(updated.provider_id) : null,
          contract_id: updated.contract_id ? Number(updated.contract_id) : null,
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
            listing_id: current.listing_id ? Number(current.listing_id) : null,
            property_id: current.property_id ? Number(current.property_id) : null,
            contract_id: updated.contract_id ? Number(updated.contract_id) : null,
            landlord_id: Number(current.landlord_id),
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
    const [decorated] = await this.#withPlaceContext([result.row]);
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
    const ids = rows.map((r) => r.user_id);
    // Names and grants travel together: both are one identity read for the same page, and the row cannot be
    // listed until both are in.
    const [cards, permitted] = await Promise.all([
      this.identity.users(ids),
      this.identity.grants(ids),
    ]);

    /**
     * Requirement 4's second layer. `DirectoryRepo` already refuses `verification = 'suspended'`, which handles
     * every state this desk was told about; this one handles the state it was *not* told about — a grant taken
     * back on another screen, or an account suspended outright, while the profile still reads `verified`.
     *
     * A row account does not answer for is kept, not dropped: an id past the batch ceiling, and every id when the
     * identity service is down, are unknowns, and an unknown is not a denial (§9.1). The response says which of
     * the three happened so a host's picker can never quietly lose a provider over a peer outage.
     */
    const hidden = [];
    const listed = rows.filter((row) => {
      const key = String(row.user_id);
      if (!permitted.ok || !permitted.asked.has(key)) return true;
      const record = permitted.records.get(key);
      if (!record) return true;
      if (record.suspended || !record.provider) {
        hidden.push(`${key}:${record.suspended ? 'suspended account' : 'no provider grant'}`);
        return false;
      }
      return true;
    });
    if (hidden.length) {
      this.logger.warn(`directory hid ${hidden.length} profile(s) the grants disagree with: ${hidden.join(' ')}`);
    }

    return {
      totals: { ...totals, hidden_by_grant: hidden.length },
      filters: {
        trade: tradeId,
        trade_slug: tradeRaw ? String(tradeRaw).toLowerCase() : null,
        area,
        q,
        grants: !permitted.ok ? 'unavailable' : (permitted.asked.size < ids.length ? 'partial' : 'checked'),
      },
      providers: listed.map((row) => ({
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

  // -------- §8.2 POST /internal/provider-profiles/:user_id/publication (roles brief §6)

  /**
   * The approval sync: one call carries both halves of what a reviewer's "approve" means — the desk state on
   * this row, and the four fields a host searches on — written in one transaction.
   *
   * Why beside `setVerification()` rather than inside it: the two serve different peers asking for different
   * things. staff's queue moves a flag on a profile it can already see. An approval has to make somebody
   * *findable*, and a provider approved without ever opening their own desk is the normal case, not the edge —
   * setting only `verification` would leave the directory that brief §6 promises a host can filter empty of the
   * people it just cleared. The flag half is unchanged, so staff's surface keeps working exactly as it did.
   *
   * Three properties the shape of this method exists to hold:
   *   - **retryable** (requirement 6): `ensure()` is `ON CONFLICT DO NOTHING` and the write fills only empty
   *     columns, so a second call after a lost response lands on the same row and changes nothing it should not;
   *   - **the provider's own edits win** (requirement 5): see `ProviderRepo.seedProfile()`;
   *   - **nothing sensitive leaves** (requirement 7): the caller's `profile` block goes through
   *     `Validators.publication()`, which names the five keys it will read and ignores every other one.
   */
  async publishProfile(rawUserId, input = {}) {
    const userId = MaintenanceService.userId(rawUserId);
    const state = Validators.oneOf(input.verification || input.state, RequestTransition.VERIFICATION_STATES, {
      name: 'verification', required: true,
    });
    if (state.error || !state.value) {
      throw HttpError.validation('Check the highlighted fields', { verification: state.error || 'verification is required' });
    }
    const byStaff = Validators.positiveId(
      input.by_staff !== undefined ? input.by_staff : (input.staff_id !== undefined ? input.staff_id : input.by_user)
    );
    if (!byStaff) throw HttpError.badRequest('bad_staff_id', 'by_staff must be the positive id of the person who decided');
    const note = Validators.text(input.note, { max: 500, name: 'note' });
    if (note.error) throw HttpError.validation('Check the highlighted fields', { note: note.error });

    const categories = await this.profiles.categories();
    const { values, errors } = Validators.publication(input.profile || {}, categories);
    if (Object.keys(errors).length > 0) {
      throw HttpError.validation('Check the highlighted fields', errors);
    }
    const source = Validators.text(input.source, { max: 60, name: 'source' }).value || 'internal';
    const applicationId = Validators.positiveId(input.application_id) || null;

    const outcome = await this.db.withTransaction(async (tx) => {
      // Read before creating: `created` is what makes publishing the applicant's availability tick legal at all,
      // and it can only be answered by the snapshot this transaction writes against.
      const previous = await this.profiles.find(userId, tx);
      await this.profiles.ensure(userId, tx);
      const updated = await this.profiles.seedProfile(userId, {
        business_name: values.business_name,
        trades: values.trades,
        service_areas: values.service_areas,
        bio: values.bio,
        available: previous ? null : values.available,
        verification: state.value,
      }, tx);
      const before = previous || { business_name: '', trades: [], service_areas: [], bio: '', available: true, verification: null };
      const seeded = [
        ['business_name', () => before.business_name === '' && (updated.business_name || '') !== ''],
        ['trades', () => (before.trades || []).length === 0 && (updated.trades || []).length > 0],
        ['service_areas', () => (before.service_areas || []).length === 0 && (updated.service_areas || []).length > 0],
        ['bio', () => before.bio === '' && (updated.bio || '') !== ''],
        ['available', () => !previous && values.available !== null],
      ].filter(([, filled]) => filled()).map(([column]) => column);

      await this.#emit(tx, {
        type: 'provider.profile.published',
        actor: `staff:${byStaff}`,
        payload: {
          provider_user_id: Number(userId),
          from: before.verification,
          to: state.value,
          by_staff: byStaff,
          created: !previous,
          seeded,
          trades_dropped: values.trades_dropped || 0,
          source,
          application_id: applicationId,
          note: note.value || '',
        },
      });
      return { updated, previous: before.verification, created: !previous, seeded };
    }).catch((err) => {
      // Same reasoning as setVerification(): the FK onto account.users is the only existence check this service
      // is allowed, because it holds no SELECT grant on `account`.
      if (err && err.code === '23503') throw HttpError.notFound(`User ${userId} does not exist`);
      throw err;
    });

    this.logger.info(
      `publication user=${userId} ${outcome.previous || 'none'}→${state.value}`
      + ` created=${outcome.created} seeded=${outcome.seeded.join(',') || 'nothing'}`
      + ` by staff=${byStaff} source=${source}`
    );
    const tradeNames = new Map(categories.map((c) => [Number(c.id), c.name]));
    const profile = MaintenanceService.numbers(outcome.updated || {});
    return {
      ok: true,
      profile: {
        ...profile,
        trade_names: (profile.trades || []).map((t) => tradeNames.get(Number(t)) || `#${t}`),
      },
      created: outcome.created,
      seeded: outcome.seeded,
      trades_dropped: values.trades_dropped || 0,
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
