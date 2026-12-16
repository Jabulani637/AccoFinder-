'use strict';
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');
const { ContractRepo } = require('../repositories/ContractRepo');

/**
 * ContractService — the rules behind a host↔provider agreement
 * (docs/roles-applications-contracts-brief.md §7), and the only writer of
 * `maintenance.contract`.
 *
 * Why an agreement is a row rather than a choice made at assignment time: the platform already lets a
 * landlord send any provider any job, and the money loop (quote → invoice → payout) works without a
 * contract. What did not exist was the thing a tradesperson actually relies on — "this host's buildings
 * are mine to work on, at these terms, from this date". `service_request.contract_id` points at that, so
 * a quote can be read back against the rate that was agreed for it instead of being invented per fault.
 *
 * The lifecycle is `ops.mandate`'s, on purpose: proposed → active, or proposed → declined, and
 * active → revoked. The verbs match because two consent records in one product that describe the same
 * transition differently is how a reviewer ends up trusting neither.
 *
 * WHO may move a row is resolved against the row itself — `landlord_user_id` / `provider_user_id` — in
 * exactly the way `RequestTransition.resolve` does it for jobs (§5). No role, no `account` read, no
 * assumption about which desk called: an accept is only an accept when the provider named on the
 * invitation is the person pressing the button, and the same method answers for portal's §8.2 call and
 * for the provider's own desk.
 *
 * The people's names and the property's name arrive over HTTP (IdentityClient §1, MarketClient §8.1),
 * after the transaction closes, so no network hop holds a row lock.
 */
class ContractService {
  /**
   * action → the state it writes, and whose column must equal `by_user` for it to be believed.
   *
   * `revoke` opens from `proposed` as well as `active`, and only for the host: an invitation sent to the
   * wrong person is otherwise stuck on their desk until they answer it, and §7's state set has no
   * "withdrawn". Ending a proposal and ending an agreement are the same thing to the row — no terms in
   * force — and the provider's lane lists `proposed,active`, so it disappears from theirs the moment it
   * is withdrawn. The provider keeps `revoke` on `active` only; their answer to an invitation is decline.
   */
  static MOVES = {
    accept: { to: 'active', from: ['proposed'], by: ['provider'], note: false },
    decline: { to: 'declined', from: ['proposed'], by: ['provider'], note: true },
    revoke: { to: 'revoked', from: ['active', 'proposed'], by: ['landlord', 'provider'], note: true },
  };

  /** What the bell says per move, and who it is said to. The other party — never the actor. */
  static TELL = {
    propose: { kind: 'contract.invited', to: 'provider' },
    accept: { kind: 'contract.accepted', to: 'landlord' },
    decline: { kind: 'contract.declined', to: 'landlord' },
    revoke: { kind: 'contract.revoked', to: 'both' },
  };

  constructor({ db, contracts, profiles, identity, market, notify = null, events = null, config = null, logger }) {
    this.db = db;
    this.contracts = contracts;
    this.profiles = profiles;
    this.identity = identity;
    this.market = market || null;
    this.notify = notify;
    this.events = events;
    this.config = config;
    this.logger = logger;
  }

  static id(raw) {
    const id = Validators.positiveId(raw);
    if (!id) throw HttpError.notFound('No such contract');
    return id;
  }

  static userId(raw, name) {
    const id = Validators.positiveId(raw);
    if (!id) throw HttpError.badRequest('bad_user_id', `${name} must be the positive id of an AccoFinder member`);
    return id;
  }

  // -------------------------------------------------------------------- reads

  /**
   * GET /internal/contracts — one side's roster. `landlord_id` and `provider_id` are both accepted
   * because the same endpoint answers the host's "my providers" list and the desk's invitations lane.
   * @returns {Promise<{contracts: Array<object>, total: number, filters: object}>}
   */
  async list(query = {}) {
    const statuses = Validators.statusList(
      Array.isArray(query.status) ? query.status : [query.status, query.statuses].filter(Boolean).join(','),
      ContractRepo.STATUSES
    );
    const filters = {
      landlordId: Validators.positiveId(query.landlord_id),
      providerId: Validators.positiveId(query.provider_id),
      propertyId: Validators.positiveId(query.property_id),
      contractId: Validators.positiveId(query.contract_id),
      statuses: statuses.length ? statuses : null,
    };
    const limit = Math.min(Validators.positiveId(query.limit) || 100, 200);
    const page = Math.max(Validators.positiveId(query.page) || 1, 1);

    const [rawRows, total, counts] = await Promise.all([
      this.contracts.list(filters, { limit, offset: (page - 1) * limit }),
      this.contracts.count(filters),
      this.sideCounts(filters),
    ]);
    const rows = await this.#decorate(rawRows);
    // The reader is whichever side the filter names, and it matters: `awaiting_me` decides whether an
    // Accept button appears, and a host reading their own roster must not be offered the provider's answer.
    const viewer = filters.providerId || filters.landlordId || null;
    return {
      contracts: rows.map((row) => ContractService.shape(row, viewer)),
      total,
      page,
      per_page: limit,
      counts,
      filters: {
        landlord_id: filters.landlordId,
        provider_id: filters.providerId,
        property_id: filters.propertyId,
        status: statuses,
      },
    };
  }

  /** One row, already named and labelled, for a detail page or an error message. */
  async one(rawId, viewerId = null) {
    const id = ContractService.id(rawId);
    const row = await this.contracts.find(id);
    if (!row) throw HttpError.notFound('No such contract');
    const [decorated] = await this.#decorate([row]);
    return ContractService.shape(decorated, viewerId);
  }

  /**
   * The badge numbers for whichever side is reading. Named separately from `list()` because the desk's
   * sidebar wants "3 invitations" without pulling 100 rows to count them.
   */
  async sideCounts(filters) {
    const side = filters.providerId ? { providerId: filters.providerId }
      : (filters.landlordId ? { landlordId: filters.landlordId } : null);
    if (!side) return { proposed: 0, active: 0, declined: 0, revoked: 0, all: 0 };
    return this.contracts.statusCounts(side);
  }

  /**
   * Rows leave here with names, not ids: a provider reading " invited by 41" cannot act on it, and this
   * service has no SELECT grant on `account`, so the names are an HTTP read (CONTRACTS §1) that degrades
   * to the id when account is not answering.
   */
  async #decorate(rows) {
    const list = Array.isArray(rows) ? rows : [rows].filter(Boolean);
    if (!list.length) return rows;
    const ids = [];
    for (const row of list) {
      ids.push(row.landlord_user_id, row.provider_user_id);
    }
    const [cards, categories] = await Promise.all([
      this.identity.users(ids),
      this.profiles.categories(),
      this.market ? this.market.decorateProperties(list) : Promise.resolve(list),
    ]);
    // The trading names are this service's own rows, but a failed read must not cost a host their roster:
    // the account name is a usable fallback, so the pass degrades to it and says so in the log.
    let businesses = new Map();
    try {
      businesses = await this.profiles.businessNames(ids);
    } catch (err) {
      if (this.logger) this.logger.warn(`contract decoration: business names unavailable (${err.message})`);
    }
    const tradeNames = new Map(categories.map((c) => [Number(c.id), c.name]));
    for (const row of list) {
      row.landlord_name = this.identity.displayName(cards.get(String(row.landlord_user_id)), row.landlord_user_id);
      row.provider_name = this.identity.displayName(cards.get(String(row.provider_user_id)), row.provider_user_id);
      // Both names travel: the host's roster leads with the business they invited, while a row that has to
      // be answered by a person is addressed to that person. Which one is on top is the template's call.
      row.provider_business = businesses.get(String(row.provider_user_id)) || null;
      // A trade list is the provider's own vocabulary (service_category), so it renders as words here — an
      // invitation that reads "2, 5" is a question the provider has no way to answer.
      row.trade_names = (row.trades || []).map((t) => tradeNames.get(Number(t)) || `#${t}`);
    }
    return list;
  }

  /** Derived flags the two desks branch on, so no template re-implements §7's wording. */
  static shape(row, viewerId = null) {
    const today = new Date().toISOString().slice(0, 10);
    const isProvider = viewerId !== null && String(viewerId) === String(row.provider_user_id);
    const isLandlord = viewerId !== null && String(viewerId) === String(row.landlord_user_id);
    return {
      ...row,
      is_portfolio: !row.property_id,
      // One phrase for "where this applies", because a host who reads "Whole portfolio" on their own
      // roster and "Every property" on the provider's desk has two things to reconcile for one fact.
      scope_words: row.property_id
        ? (row.property_name || `Property #${row.property_id}`)
        : 'Whole portfolio',
      // Only the side that has to answer sees an answer button. A host who sent the invitation is waiting,
      // not awaited.
      awaiting_me: row.status === 'proposed' && isProvider,
      can_accept: row.status === 'proposed' && isProvider,
      can_decline: row.status === 'proposed' && isProvider,
      // Ending is the host's move at any point before it is settled — an invitation sent to the wrong
      // person has to be takeable back. The provider's answer to a proposal is `decline`, never `revoke`.
      can_revoke: isLandlord ? ['proposed', 'active'].includes(row.status) : (isProvider && row.status === 'active'),
      i_am: isProvider ? 'provider' : (isLandlord ? 'landlord' : null),
      is_live: row.status === 'active',
      expired: Boolean(row.valid_to && row.valid_to < today),
      trade_count: (row.trades || []).length,
    };
  }

  // ------------------------------------------------------------------ writes

  /**
   * POST /internal/contracts — a host invites a provider.
   *
   * Three things are checked before anything is written, and each one is a different kind of "no":
   *  - the provider must be a service professional this service knows (a `provider_profile` row), and
   *    not a suspended one — the same two proofs the assign guard runs, so a host cannot build a roster
   *    out of ids that have no desk;
   *  - the property, when named, must belong to this host. Portal is asked over HTTP (§8.1); when the
   *    listings service cannot answer the invitation still goes out, flagged and logged, because a host
   *    who has the building on their own screen must not be stopped by an outage next door (§9.3);
   *  - an agreement that already exists is not created twice. A `proposed` row is returned as it stands
   *    (`reused`), and an `active` one is a conflict — inviting the same plumber again would put two
   *    live terms in front of the person who has to honour them.
   */
  async propose(input = {}) {
    const errors = {};
    const landlordId = Validators.positiveId(input.landlord_id ?? input.landlord_user_id);
    if (!landlordId) errors.landlord_id = 'landlord_id is required — the host offering the work';
    const providerId = Validators.positiveId(input.provider_user_id ?? input.provider_id);
    if (!providerId) errors.provider_user_id = 'provider_user_id is required — the service professional';
    const byUser = Validators.positiveId(input.by_user ?? input.landlord_id) || landlordId;

    const rateNote = Validators.text(input.rate_note, { max: 1000, name: 'rate_note' });
    if (rateNote.error) errors.rate_note = rateNote.error;
    const scopeNote = Validators.text(input.scope_note, { max: 1000, name: 'scope_note' });
    if (scopeNote.error) errors.scope_note = scopeNote.error;

    const from = Validators.isoDate(input.valid_from, { name: 'valid_from' });
    if (from.error) errors.valid_from = from.error;
    const to = Validators.isoDate(input.valid_to, { name: 'valid_to' });
    if (to.error) errors.valid_to = to.error;
    if (!errors.valid_from && !errors.valid_to && from.value && to.value && to.value < from.value) {
      errors.valid_to = 'valid_to cannot be before valid_from.';
    }

    const propertyId = input.property_id === undefined || input.property_id === null || input.property_id === ''
      ? null : Validators.positiveId(input.property_id);
    if (input.property_id && !propertyId) errors.property_id = 'property_id must be a positive id, or empty for every property';

    if (Object.keys(errors).length) throw HttpError.validation('Check the highlighted fields', errors);
    if (landlordId === providerId) {
      throw HttpError.badRequest('self_contract', 'A member cannot invite themselves — the host and the provider are two people');
    }

    // trades: this service's own vocabulary. Unknown ids are refused rather than stored, because a
    // trade number no category answers to would read as a blank lane on the provider's desk forever.
    const trades = Validators.idList(input.trades ?? input.trade ?? input.trade_ids);
    if (trades.length) {
      const categories = await this.profiles.categories();
      const known = new Set(categories.map((c) => Number(c.id)));
      const stranger = trades.find((t) => !known.has(t));
      if (stranger) throw HttpError.badRequest('unknown_trade', `service_category ${stranger} does not exist — pick a trade from the list`);
    }

    const profile = await this.profiles.find(providerId);
    if (!profile) {
      throw HttpError.badRequest('unknown_provider',
        `User ${providerId} has no provider profile, so they cannot be invited to a contract yet`);
    }
    if (profile.verification === 'suspended') {
      throw HttpError.forbidden(`Provider ${providerId} is suspended — contact AccoFinder support before working with them`);
    }

    // --- who owns the building: portal answers, we do not read its schema ----------------------
    let propertyVerified = false;
    if (propertyId) {
      const hit = this.market ? await this.market.property(propertyId) : { state: 'down', data: null };
      if (hit.state === 'missing') {
        throw HttpError.notFound(`Property ${propertyId} does not exist (per the listings service)`);
      }
      if (hit.state === 'ok') {
        const owner = Validators.positiveId(hit.data.landlord_id);
        if (owner !== landlordId) {
          throw HttpError.forbidden(
            `landlord_id ${landlordId} does not own property ${propertyId}${owner ? ` — its landlord is ${owner}` : ' (it has no landlord id)'}`
          );
        }
        propertyVerified = true;
      } else if (this.logger) {
        this.logger.warn(`contract ${landlordId}→${providerId} at property ${propertyId} accepted on the caller's `
          + 'assertion — the listings service is not answering (§9.3)');
      }
    }

    // --- an agreement that exists is not created twice -----------------------------------------
    const [proposed, active] = await Promise.all([
      this.contracts.list({ landlordId, providerId, propertyId, statuses: ['proposed'] }, { limit: 1 }),
      this.contracts.activeFor(landlordId, providerId, propertyId),
    ]);
    if (active) {
      throw HttpError.conflict(
        `An agreement between this host and provider ${providerId} is already active (#${active.id}${active.property_id ? `, property ${active.property_id}` : ', whole portfolio'})`
      );
    }
    if (proposed.length) {
      const row = await this.#decorateOne(proposed[0], byUser);
      this.logger.info(`contract #${row.id} re-used for ${landlordId}→${providerId} — an invitation was already open`);
      return { contract: row, reused: true, verified: { property: propertyVerified, provider: true } };
    }

    const created = await this.db.withTransaction(async (tx) => {
      const row = await this.contracts.insert(tx, {
        landlordUserId: landlordId,
        providerUserId: providerId,
        propertyId,
        trades,
        rateNote: rateNote.value,
        scopeNote: scopeNote.value,
        status: 'proposed',
        proposedBy: byUser,
        validFrom: from.value,
        validTo: to.value,
      });
      await this.#emit(tx, {
        type: 'provider.contract.changed',
        actor: String(byUser),
        payload: {
          contract_id: Number(row.id), from: null, to: 'proposed',
          landlord_user_id: Number(landlordId), provider_user_id: Number(providerId),
          property_id: propertyId ? Number(propertyId) : null, trades,
          property_verified: propertyVerified,
        },
      });
      return row;
    });

    const contract = await this.#decorateOne(created, byUser);
    this.logger.info(`contract #${contract.id} proposed ${landlordId}→${providerId}`
      + ` property=${propertyId || 'portfolio'} verified=${propertyVerified ? 'yes' : 'caller-asserted'}`);
    await this.#tell('propose', contract, byUser);
    return { contract, reused: false, verified: { property: propertyVerified, provider: true } };
  }

  /**
   * POST /internal/contracts/:id/decide — accept, decline or revoke.
   *
   * One method for three verbs because the rule is one rule: the move is only real when the person
   * making it is the person the row names. `revoke` is allowed from either side — an agreement is two
   * people's, and a provider who is done working for a host should not have to ask permission to say so.
   */
  async decide(rawId, input = {}) {
    const contractId = ContractService.id(rawId);
    const action = Validators.oneOf(input.action, Object.keys(ContractService.MOVES), { name: 'action', required: true });
    const byUser = Validators.positiveId(input.by_user ?? input.actor);
    const note = Validators.text(input.note ?? input.reason, { max: 1000, name: 'note' });
    const errors = {};
    if (action.error) errors.action = action.error;
    if (!byUser) errors.by_user = 'by_user must be the positive id of the member making the decision.';
    if (note.error) errors.note = note.error;
    if (Object.keys(errors).length) throw HttpError.validation('Check the highlighted fields', errors);

    const edge = ContractService.MOVES[action.value];
    if (edge.note && !note.value) {
      throw new HttpError(422, 'decision_note_required',
        `A ${action.value} needs a reason: the other side is entitled to know why`, { fields: ['note'] });
    }

    const result = await this.db.withTransaction(async (tx) => {
      const current = await this.contracts.find(contractId, tx);
      if (!current) throw HttpError.notFound('No such contract');

      const owners = { landlord: current.landlord_user_id, provider: current.provider_user_id };
      const allowed = edge.by.map((who) => Number(owners[who]));
      if (!allowed.includes(Number(byUser))) {
        throw HttpError.forbidden(
          `a ${action.value} on contract ${contractId} must come from the ${edge.by.join(' or ')}`
          + ` named on it — you are ${byUser}, the host is ${owners.landlord} and the provider is ${owners.provider}`
        );
      }
      // The one asymmetry §7 leaves in: an unanswered invitation is withdrawn by the person who sent it.
      // The provider's word for the same row is `declined`, which carries their reason to the host —
      // letting them `revoke` instead would quietly discard the answer they actually gave.
      if (action.value === 'revoke' && current.status === 'proposed'
        && String(byUser) === String(owners.provider)) {
        throw HttpError.forbidden(
          `contract ${contractId} is an invitation waiting for your answer, so decline it rather than revoking it `
          + '— a decline sends the host your reason'
        );
      }
      if (current.status !== edge.to && !edge.from.includes(current.status)) {
        throw HttpError.conflict(
          `contract ${contractId} is "${current.status}", so it cannot be ${action.value}d`
          + ` (allowed from: ${edge.from.join(', ')})`
        );
      }

      const moved = await this.contracts.decide(tx, {
        contractId, from: current.status, to: edge.to, byUserId: byUser, note: note.value,
      });
      if (!moved) {
        throw HttpError.conflict(`contract ${contractId} moved while this decision was being made — nothing was changed`);
      }
      await this.#emit(tx, {
        type: 'provider.contract.changed',
        actor: String(byUser),
        payload: {
          contract_id: Number(contractId), from: current.status, to: edge.to,
          landlord_user_id: Number(moved.landlord_user_id), provider_user_id: Number(moved.provider_user_id),
          property_id: moved.property_id ? Number(moved.property_id) : null,
          by: action.value, note: note.value || '',
        },
      });
      return { row: moved, from: current.status };
    });

    const contract = await this.#decorateOne(result.row, byUser);
    this.logger.info(`contract #${contractId} ${result.from}→${contract.status} (${action.value}) by=${byUser}`);
    // A decision that changed nothing is not a notice. §7's state gate lets a repeat of the same verb answer
    // idempotently — a double-pressed button, a resubmitted form — and a provider who is told twice about one
    // ending stops trusting the bell, so the tell follows the move rather than the request.
    if (result.from !== contract.status) await this.#tell(action.value, contract, byUser, result.from);
    return { contract, from: result.from };
  }

  /**
   * The agreement a job runs under, or the one this assignment quietly creates (§7).
   *
   * A host must never be told "sign a contract first" in order to report a burst pipe, so an assignment
   * to a provider with no live agreement opens one with `scope_note = 'single job'` instead of refusing.
   * One data shape, one query path: every job that names a provider can read its terms off a contract row.
   *
   * Runs inside the caller's transaction, because a job whose provider is set and whose contract is not
   * is the half-written state the whole table exists to avoid.
   * @returns {Promise<number|null>} the contract id to stamp on the request
   */
  async contractForJob(tx, { landlordId, providerId, propertyId, requestId }) {
    const existing = await this.contracts.activeFor(landlordId, providerId, propertyId || null, tx);
    if (existing) return existing.id;
    const row = await this.contracts.insert(tx, {
      landlordUserId: landlordId,
      providerUserId: providerId,
      propertyId: propertyId || null,
      trades: [],
      rateNote: '',
      scopeNote: 'single job',
      status: 'active',
      proposedBy: landlordId,
      decidedBy: providerId,
    });
    await this.#emit(tx, {
      type: 'provider.contract.changed',
      actor: String(landlordId),
      payload: {
        contract_id: Number(row.id), from: null, to: 'active',
        landlord_user_id: Number(landlordId), provider_user_id: Number(providerId),
        property_id: propertyId ? Number(propertyId) : null,
        opened_by: 'assignment', request_id: Number(requestId),
      },
    });
    if (this.logger) {
      this.logger.info(`contract #${row.id} opened silently for job ${requestId}: host=${landlordId} provider=${providerId} (single job)`);
    }
    return row.id;
  }

  /**
   * How much work already hangs off an agreement — the sentence a revoke screen has to show.
   *
   * The requester is named, not trusted: this is an internal endpoint, which means any peer holding the
   * service token could otherwise walk ids and count a stranger's jobs. `jobsOn` answers only when the
   * caller is one of the two parties the row names, so a host's roster page can show its own numbers and
   * nothing more.
   */
  async jobsOn(rawId, { landlordId = null, providerId = null } = {}) {
    const contractId = ContractService.id(rawId);
    const row = await this.contracts.find(contractId);
    if (!row) throw HttpError.notFound('No such contract');
    const asking = [landlordId, providerId].filter((v) => v !== null && v !== undefined && v !== '')
      .map((v) => String(v));
    if (asking.length) {
      const parties = [String(row.landlord_user_id), String(row.provider_user_id)];
      if (!asking.some((who) => parties.includes(who))) {
        throw HttpError.forbidden(
          `contract ${contractId} is between ${parties.join(' and ')}, so ${asking.join('/')} cannot read its job counts`
        );
      }
    }
    return this.contracts.jobCount(contractId);
  }

  async #decorateOne(row, viewerId = null) {
    const [one] = await this.#decorate([row]);
    return ContractService.shape(one, viewerId);
  }

  /** Outbox append (§3.4), inside the caller's transaction. Never blocks the write. */
  async #emit(target, { type, actor, payload }) {
    if (!this.events) return null;
    const row = await this.events.insert(target, { type, actor, payload });
    return row ? row.id : null;
  }

  /**
   * §6: the notice a decision owes. `link` points at the desk that can act on it — the provider's
   * invitations lane, or the host's provider roster. A null link is what a desk built without those
   * urls gets, and the engine's own generic copy is better than a broken one.
   *
   * `from` is the state before the move, and one case turns on it: a `revoke` that came from `proposed`
   * is a host taking an invitation back. Nothing was ever in force, so the notice would go to a provider
   * as a "your agreement was revoked" bell pointing at an invitations lane that is now empty for them —
   * alarming copy about a thing they never had. Withdrawing it silently is right: the host caused it, the
   * host saw it, and the row was never the provider's to rely on.
   */
  async #tell(action, contract, actorId, from = null) {
    if (!this.notify || !ContractService.TELL[action]) return;
    const rule = ContractService.TELL[action];
    const withdrawn = action === 'revoke' && from === 'proposed';
    const targets = rule.to === 'both'
      ? [contract.landlord_user_id, contract.provider_user_id]
      : [rule.to === 'provider' ? contract.provider_user_id : contract.landlord_user_id];
    for (const recipient of targets) {
      if (!recipient || String(recipient) === String(actorId)) continue;
      if (withdrawn && String(recipient) === String(contract.provider_user_id)) continue;
      const toProvider = String(recipient) === String(contract.provider_user_id);
      await this.notify.send({
        recipient,
        kind: rule.kind,
        vars: {
          host_name: contract.landlord_name,
          // The business first: a host reads "Demo Plumbing & Electrical accepted your invitation", which is
          // the sentence that matches the roster line they are looking at, not the personal name behind it.
          provider_name: contract.provider_business || contract.provider_name,
          property_label: contract.scope_words,
          // The terms are in the invitation notice because that is the message the provider answers: an
          // "invite accepted on these terms" that omits the terms sends them to another page to find out what
          // they are agreeing to.
          rate_note: contract.rate_note || '',
          decision_note: contract.decision_note || '',
          status: contract.status,
        },
        // Each notice points at the screen where the RECIPIENT can act on it, which is why the two
        // origins are different services: an invitation is answered on the provider desk, and its answer
        // is read on the host's roster.
        link: toProvider
          ? `${this.config ? this.config.selfUrl : ''}/jobs?state=invitations`
          : `${this.config ? this.config.portalUrl : ''}/contracts`,
      });
    }
  }
}

module.exports = { ContractService };
