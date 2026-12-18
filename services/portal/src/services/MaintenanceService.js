'use strict';
const { HttpError } = require('../core/HttpError');
const { Logger } = require('../core/Logger');

/**
 * MaintenanceService — what a landlord sees and does about problems in their own properties.
 *
 * portal owns no maintenance SQL. Every read and every move here is an HTTP call to
 * services/provider's §8.2 internal API (CONTRACTS §8.6: portal → provider for the
 * requests list, the provider picker and the transitions), carrying the shared service
 * token and `X-Acting-User`. The §5 state machine — which edge, which actor, which
 * required field — is enforced in provider against the row itself, so a bug in this file
 * cannot approve a stranger's property or skip a state.
 *
 * When provider is unreachable the page degrades to "not reachable right now" instead of
 * a 500, because the landlord's listings and applications are still on screen.
 *
 * The one thing this class does outside provider is money, and it does it through `pay`
 * (PayClient → services/payments): confirming a job raises the invoice the host pays and the
 * platform settles with the provider out of it. The amount is never invented here — it is
 * `service_request.quote_zar`, the number the provider recorded when they started the work.
 */
class MaintenanceService {
  /**
   * The four moves a landlord is allowed to make, keyed by the button that asks for them.
   * `tell` is the notice the move owes somebody (§6): `kind` is the engine's catalog slug
   * and `to` is which party on the row receives it in the in-app bell. `raises` names the
   * money that move puts into motion, so the invoice is attached by the same table that
   * says which transition is legal — not by a status string typed twice.
   */
  static DECISIONS = {
    approve: { to: 'approved', message: 'Approved — now pick a provider to send.', tell: { kind: 'request.approved', to: 'tenant' } },
    decline: { to: 'declined', requires: ['note'], message: 'Request declined.', tell: { kind: 'job.status', to: 'tenant', status: 'declined' } },
    assign: { to: 'assigned', requires: ['provider_id'], message: 'Provider assigned.', tell: { kind: 'job.assigned', to: 'provider' } },
    confirm: { to: 'confirmed', message: 'Work confirmed and closed.', raises: 'invoice', tell: { kind: 'job.status', to: 'provider', status: 'confirmed' } },
  };

  /**
   * PayClient's local refusals, in the words a host can act on. They are listed here rather than
   * written at the call site because the same four states are what the "raise the invoice" button has
   * to explain when it is pressed on a job that still cannot be billed.
   */
  static BILLING_WORDS = {
    'the job has no agreed price yet': 'The provider has not put a price on this job, so there is nothing to bill yet.',
    'no provider to pay': 'No provider was assigned to this job, so the platform has nobody to pay.',
    'no host to bill': 'This job has no host on it, so there is nobody to bill.',
    'no job id': 'The job this bill belongs to could not be identified.',
  };

  constructor({ config, http, notify = null, pay = null }) {
    this.config = config;
    this.http = http;
    this.notify = notify;
    /** The payments rail. Null in a portal built without money; the desk then says so rather than lying. */
    this.pay = pay;
    this.billingUrl = String((config && config.urls && config.urls.payWeb) || '').replace(/\/+$/, '');
  }

  /** @returns {Promise<object>} parsed JSON, or a thrown HttpError carrying provider's own message */
  async #call(method, route, { body, actor } = {}) {
    const headers = { 'X-Internal-Token': this.config.internalSecret };
    if (actor) headers['X-Acting-User'] = String(actor);
    let out;
    try {
      out = await this.http.request(route, { method, body, headers });
    } catch (err) {
      if (err instanceof HttpError) throw HttpError.upstream(`Maintenance service: ${err.message}`);
      throw err;
    }
    if (!out.ok) {
      const message = (out.data && out.data.error && out.data.error.message) || `maintenance service replied ${out.status}`;
      Logger.warn(`provider ${method} ${route} → ${out.status}: ${message}`);
      throw new HttpError(out.status >= 500 ? 502 : out.status, 'maintenance_service', message);
    }
    return out.data || {};
  }

  /**
   * `#call` for a request whose body is still arriving: the same two headers, the same envelope-to-HttpError
   * translation, and no reading of the body. Refusals keep provider's sentence — "six photographs is the
   * most one post holds" is the only advice that helps a host holding a phone full of pictures, and a
   * generic "upload failed" would hide it.
   */
  async #pipe(route, { req, actor }) {
    const headers = {
      'X-Internal-Token': this.config.internalSecret,
    };
    if (actor) headers['X-Acting-User'] = String(actor);
    if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
    if (req.headers['content-length']) headers['Content-Length'] = req.headers['content-length'];
    let out;
    try {
      out = await this.http.request(route, { method: 'POST', headers, stream: req });
    } catch (err) {
      if (err instanceof HttpError) throw HttpError.upstream(`Maintenance service: ${err.message}`);
      throw err;
    }
    if (!out.ok) {
      const message = (out.data && out.data.error && out.data.error.message) || `maintenance service replied ${out.status}`;
      Logger.warn(`provider POST ${route} → ${out.status}: ${message}`);
      throw new HttpError(out.status >= 500 ? 502 : out.status, 'maintenance_service', message);
    }
    return out.data || {};
  }

  /**
   * GET /internal/requests?landlord_id= — this landlord's work orders, newest first.
   * Each row that has a job invoice gets one under `invoice`, read from payments in a single
   * call for the whole desk (§see PayClient.hostInvoices).
   * @returns {Promise<{requests: Array<object>, total: number, unavailable: boolean}>}
   */
  async forLandlord(landlordId, { status = null } = {}) {
    const params = new URLSearchParams({ landlord_id: String(landlordId), limit: '100' });
    if (status) params.set('status', status);
    try {
      const data = await this.#call('GET', `/internal/requests?${params}`, { actor: landlordId });
      const requests = data.requests || [];
      await this.#readInvoices(landlordId, requests);
      return { requests, total: Number(data.total || 0), unavailable: false };
    } catch (err) {
      if (err instanceof HttpError && err.status === 502) {
        Logger.warn(`requests list unavailable for landlord ${landlordId}`);
        return { requests: [], total: 0, unavailable: true };
      }
      throw err;
    }
  }

  /**
   * GET /internal/providers — the picker the landlord assigns from. Sorted by provider's
   * own rank (verified first, then rating), so the page needs no sorting of its own.
   * @returns {Promise<Array<object>>}
   */
  async providers({ trade = null, area = null } = {}) {
    const params = new URLSearchParams({ limit: '60' });
    if (trade) params.set('trade', trade);
    if (area) params.set('area', area);
    try {
      const data = await this.#call('GET', `/internal/providers?${params}`);
      return data.providers || [];
    } catch (err) {
      if (err instanceof HttpError && err.status === 502) return [];
      throw err;
    }
  }

  /**
   * GET /internal/request-categories — the trade list an invitation is narrowed to (§7).
   *
   * portal has no `service_category` table, so it has no authority to render a trade picker out of
   * memory: the list comes from provider, and when provider is not answering the invite form loses the
   * optional field rather than offering the host a list this service invented.
   */
  async categories() {
    try {
      const data = await this.#call('GET', '/internal/request-categories');
      return data.categories || [];
    } catch (err) {
      if (err instanceof HttpError && err.status === 502) return [];
      throw err;
    }
  }

  // ------------------------------------------------------- §7: the host's own providers

  /**
   * GET /internal/contracts?landlord_id= — this host's roster of service professionals.
   *
   * Read from provider and never from a portal table: `maintenance.contract` is that service's schema,
   * and the identical endpoint answers the provider's invitations lane, so "who works for me" and "who
   * invited me" cannot disagree about a count.
   *
   * Degrades the way the desk list does. A host whose roster cannot be read still gets their work
   * orders on screen; what is withheld is the agreement state, and the page says so rather than showing
   * every provider as un-invited.
   * @returns {Promise<{contracts: Array<object>, total: number, counts: object|null, unavailable: boolean}>}
   */
  async roster(hostId, { status = null, propertyId = null } = {}) {
    const params = new URLSearchParams({ landlord_id: String(hostId), limit: '100' });
    if (status) params.set('status', status);
    if (propertyId) params.set('property_id', String(propertyId));
    try {
      const data = await this.#call('GET', `/internal/contracts?${params}`, { actor: hostId });
      return { contracts: data.contracts || [], total: Number(data.total || 0), counts: data.counts || null, unavailable: false };
    } catch (err) {
      if (err instanceof HttpError && err.status === 502) {
        Logger.warn(`contract roster unavailable for host ${hostId}`);
        return { contracts: [], total: 0, counts: null, unavailable: true };
      }
      throw err;
    }
  }

  /**
   * Puts the host's live agreement on each directory card in the pass that renders it.
   *
   * One roster read per page, not one per card: the alternative is a host being offered "Invite" beside
   * a plumber they already have terms with, which is precisely the state provider's `contract_one_active`
   * index refuses to write.
   *
   * Two rows can name the same provider — one covering the portfolio, one a single building — so the
   * one shown is the most meaningful: live before awaiting-an-answer, and the building the host is
   * looking at before the portfolio-wide agreement.
   * @returns {Array<object>} the same provider rows, each with `agreement` set
   */
  attachAgreements(providers, contracts, { propertyId = null } = {}) {
    const best = new Map();
    for (const row of contracts || []) {
      const key = String(row.provider_user_id);
      const held = best.get(key);
      if (!held || MaintenanceService.ranks(row, propertyId) < MaintenanceService.ranks(held, propertyId)) {
        best.set(key, row);
      }
    }
    for (const provider of providers || []) {
      provider.agreement = best.get(String(provider.user_id)) || null;
    }
    return providers || [];
  }

  /** Lower sorts first: an agreement in place, then one waiting, then the named building's own, then the rest. */
  static ranks(row, propertyId = null) {
    const status = row.status === 'active' ? 0 : (row.status === 'proposed' ? 1 : 2);
    const namesThisPlace = propertyId && String(row.property_id) === String(propertyId) ? 0 : 1;
    return status * 10 + namesThisPlace;
  }

  /**
   * POST /internal/contracts — the "Invite" button on a directory card (§7).
   *
   * Two things are decided here and nothing else. `landlord_id` and `by_user` are the session's host,
   * never body fields, so a crafted form cannot invite a provider onto somebody else's building; and an
   * empty property select becomes `null`, which is a portfolio-wide agreement rather than a missing one.
   *
   * Every rule with a decision in it — is that a real provider, is that building yours, do the dates run
   * forwards, is an invitation already open — belongs to provider's ContractService, and the sentence it
   * answers with is what the host reads back in the flash. Duplicating the check here would only let the
   * two desks disagree about it.
   *
   * @returns {Promise<{contract: object, reused: boolean, verified: object}>}
   */
  async invite(hostId, values = {}) {
    const providerId = MaintenanceService.positive(values.provider_user_id ?? values.provider_id);
    if (!providerId) throw HttpError.badRequest('Pick the service professional you want to invite.');
    if (String(providerId) === String(hostId)) {
      throw HttpError.badRequest('You cannot invite yourself — a contract is between two people.');
    }
    const body = {
      landlord_id: Number(hostId),
      by_user: Number(hostId),
      provider_user_id: providerId,
      property_id: MaintenanceService.positive(values.property_id),
      trades: MaintenanceService.idList(values.trades ?? values.trade_ids ?? values.trade),
      rate_note: MaintenanceService.words(values.rate_note),
      valid_from: MaintenanceService.words(values.valid_from) || null,
      valid_to: MaintenanceService.words(values.valid_to) || null,
    };
    const data = await this.#call('POST', '/internal/contracts', { body, actor: hostId });
    return {
      contract: data.contract || {},
      reused: data.reused === true,
      verified: data.verified || {},
    };
  }

  /**
   * POST /internal/contracts/:id/decide — a host ends an agreement.
   *
   * `revoke` is the only move portal offers a host: accepting and declining answer an invitation, and the
   * host sent this one, so the desk that answers it is the provider's. Provider still checks the row names
   * this host, so an id typed into the URL is refused rather than honoured.
   *
   * The reason is required on both sides of the call because the provider is the one who reads it, and a
   * blank "ended" leaves a tradesperson guessing whether they did something wrong.
   */
  async endContract(hostId, contractId, note = '') {
    const id = MaintenanceService.positive(contractId);
    if (!id) throw HttpError.badRequest('No agreement selected.');
    const reason = MaintenanceService.words(note);
    if (!reason) throw HttpError.badRequest('Say why the agreement is ending — the provider gets the reason.');
    const data = await this.#call('POST', `/internal/contracts/${id}/decide`, {
      body: { action: 'revoke', by_user: Number(hostId), note: reason },
      actor: hostId,
    });
    return data.contract || {};
  }

  /**
   * GET /internal/contracts/:id/jobs?landlord_id= — how much work hangs off an agreement.
   *
   * The sentence a host needs before ending one ("3 job(s), 1 still running"), and the read is scoped by
   * the same host id the roster was filtered on, so this page cannot be used to count another host's jobs.
   */
  async contractJobs(hostId, contractId) {
    const id = MaintenanceService.positive(contractId);
    if (!id) throw HttpError.badRequest('No agreement selected.');
    try {
      const data = await this.#call('GET',
        `/internal/contracts/${id}/jobs?landlord_id=${Number(hostId)}`, { actor: hostId });
      return { total: Number(data.total || 0), live: Number(data.live || 0), unavailable: false };
    } catch (err) {
      if (err instanceof HttpError && err.status === 502) {
        return { total: 0, live: 0, unavailable: true };
      }
      throw err;
    }
  }

  /**
   * POST /internal/requests — a host raising work on their own building (§7).
   *
   * This is the path that does not need a tenant: an empty unit between lettings has no occupant to
   * report the boiler, so `property_id` carries the whole claim and provider proves it by asking portal
   * who owns the building (§8.1) rather than taking the form's word. `source` is fixed to
   * `host_request` here rather than read from the body, because who raised a job is a fact about the
   * session, not a field to choose.
   *
   * The row opens `pending`, and the host approves their own job on the desk below — the brief's point
   * that no new edge is needed, since `pending → approved` already has `actor: 'landlord'`.
   */
  async raiseJob(hostId, values = {}) {
    const propertyId = MaintenanceService.positive(values.property_id);
    if (!propertyId) throw HttpError.badRequest('Choose the building the work is needed at.');
    const title = MaintenanceService.words(values.title);
    if (title.length < 3) throw HttpError.badRequest('Describe the fault in a few words — it is what the provider reads first.');
    const body = {
      property_id: propertyId,
      landlord_id: Number(hostId),
      by_user: Number(hostId),
      source: 'host_request',
      title,
      description: MaintenanceService.words(values.description),
      urgency: MaintenanceService.words(values.urgency) || 'standard',
      category_id: MaintenanceService.positive(values.category_id),
    };
    const data = await this.#call('POST', '/internal/requests', { body, actor: hostId });
    return data.request || {};
  }

  /**
   * GET /internal/requests/:id/messages — one job, its report and its conversation, in the host's own
   * reading. provider answers the thread and the `service_request` row together so a page cannot show a
   * status beside a reply that the machine has already closed, and it refuses anyone who is not a party on
   * the row before it answers — so this call being allowed at all is the authorisation check, not a
   * courtesy. The invoice is portal's own read (payments, not provider), and only a closed job has one.
   *
   * @returns {Promise<object>} the thread payload with `request` shaped and `request.invoice` on it
   */
  async job(landlordId, requestId) {
    const id = MaintenanceService.positive(requestId);
    if (!id) throw HttpError.badRequest('A job id is required');
    const params = new URLSearchParams({ by_user: String(landlordId) });
    const data = await this.#call('GET', `/internal/requests/${id}/messages?${params}`, { actor: landlordId });
    if (data.request && data.request.status === 'confirmed') await this.#readInvoices(landlordId, [data.request]);
    return data;
  }

  /**
   * The host's reply, with the browser's files still in the stream.
   *
   * portal parses no multipart body and stores no bytes of a tenant's report: the request that arrived from
   * the tab is handed to provider untouched, which is the service that owns the size rules, the caps, and
   * the disk (§8.1's "no other service reads your schema", applied to files as much as to SQL). `next`
   * therefore rides the query string, because the body cannot be edited on the way through.
   */
  async reply(hostId, requestId, req) {
    const id = MaintenanceService.positive(requestId);
    if (!id) throw HttpError.badRequest('A job id is required');
    const route = `/internal/requests/${id}/messages`;
    const multipart = /multipart\/form-data/i.test(String(req.headers['content-type'] || ''));
    if (multipart) return this.#pipe(route, { req, actor: hostId });
    /*
     * A body portal's own parser already read cannot be piped — those bytes are in memory, not on the
     * socket, and a second read would wait forever. provider's route answers plain JSON for exactly this
     * case (its multer returns early when the request is not multipart), so the text goes as JSON and no
     * rule is invented here: only the transport differs. The field name is `body`, because that is what the
     * form posts and what provider reads.
     */
    const data = await this.#call('POST', route, {
      body: { body: MaintenanceService.words((req.body || {}).body) },
      actor: hostId,
    });
    return data || {};
  }

  /**
   * DELETE /internal/requests/:id/attachments/:attachment_id — take back a file the host posted (R6).
   * No `by_user` from the form: the actor is the session, and provider decides from the row whose file it is.
   */
  async removeFile(hostId, requestId, attachmentId) {
    const id = MaintenanceService.positive(requestId);
    const file = MaintenanceService.positive(attachmentId);
    if (!id || !file) throw HttpError.badRequest('A job id and a file id are required');
    const params = new URLSearchParams({ by_user: String(hostId) });
    return this.#call('DELETE',
      `/internal/requests/${id}/attachments/${file}?${params}`, { actor: hostId });
  }

  /** @returns {number|null} a positive integer id, or null for "not given" — empty selects included. */
  static positive(raw) {
    const n = Number(String(raw === undefined || raw === null ? '' : raw).trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  }

  /** @returns {string} a posted field, trimmed; a list arrives as an array from a multi-select. */
  static words(raw) {
    if (Array.isArray(raw)) return raw.map((v) => String(v ?? '').trim()).filter(Boolean).join(', ');
    return String(raw === undefined || raw === null ? '' : raw).trim();
  }

  /** A checkbox group posts `trades[]`; a comma field posts a string. Both mean the same list. */
  static idList(raw) {
    const list = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
    const ids = [];
    for (const value of list) {
      const id = MaintenanceService.positive(value);
      if (id && !ids.includes(id)) ids.push(id);
    }
    return ids;
  }

  /**
   * One landlord move. `landlordId` becomes `by_user`, which is the id provider checks
   * against `service_request.landlord_id` — sending it is not an assertion of rights.
   * `actorName` is only used for the copy of the notice the move sends.
   *
   * A move that `raises` money does that from the row provider answered with, so the invoice is
   * built from the stored quote and the stored payee rather than from anything the browser posted.
   * @returns {Promise<object>} the moved request row
   */
  async decide(landlordId, requestId, decision, fields = {}, actorName = '') {
    const edge = MaintenanceService.DECISIONS[decision];
    if (!edge) {
      throw HttpError.badRequest(`A landlord can ${Object.keys(MaintenanceService.DECISIONS).join(', ')} — not ${decision}`);
    }
    const body = { to: edge.to, by_user: landlordId };
    const required = edge.requires || [];
    for (const key of required) {
      const value = String(fields[key] === undefined || fields[key] === null ? '' : fields[key]).trim();
      if (!value) throw HttpError.badRequest(`${key === 'note' ? 'A reason' : 'A provider'} is required before this request can move`);
      body[key] = key === 'provider_id' ? Number(value) : value;
    }
    for (const key of ['note', 'quote_zar', 'scheduled_for', 'rating']) {
      const value = fields[key];
      if (value !== undefined && value !== null && String(value).trim() !== '' && !required.includes(key)) {
        body[key] = String(value).trim();
      }
    }
    const data = await this.#call('POST', `/internal/requests/${encodeURIComponent(requestId)}/transition`, { body, actor: landlordId });
    const request = data.request || {};
    // The job is closed and committed the moment provider answers. Everything after this line is
    // therefore allowed to fail out loud and still return the row — see #raiseInvoice.
    if (edge.raises === 'invoice') await this.#raiseInvoice(request, landlordId);
    if (edge.tell) await this.#tell(edge.tell, request, landlordId, actorName);
    return request;
  }

  /**
   * The retry door for a job that closed without an invoice: a confirm whose payments call timed out,
   * or a provider who recorded their quote only after the work was signed off.
   *
   * Re-reads the job from provider rather than trusting the caller's copy, because the fields that
   * decide the money (`quote_zar`, `provider_id`, `landlord_id`) are exactly the ones a stale page
   * would get wrong, and `landlord_id=` in the read is what makes billing a stranger's job impossible.
   *
   * @returns {Promise<object>} the request row, with `invoice` attached
   */
  async raiseInvoiceFor(landlordId, requestId) {
    const id = Number(requestId);
    if (!Number.isInteger(id) || id <= 0) throw HttpError.badRequest('A job id is required');
    const params = new URLSearchParams({ landlord_id: String(landlordId), request_id: String(id), limit: '1' });
    const data = await this.#call('GET', `/internal/requests?${params}`, { actor: landlordId });
    const request = (data.requests || [])[0];
    if (!request) throw new HttpError(404, 'maintenance_service', 'No such work order on your properties');
    if (request.status !== 'confirmed') {
      throw HttpError.badRequest('The invoice for a job is raised when you confirm the work, not before');
    }
    await this.#raiseInvoice(request, landlordId);
    return request;
  }

  /**
   * Payments' charge (or the summary of one just raised) → the one shape the desk renders.
   *
   * Both spellings arrive here: the desk list reads full charge shapes, and a confirm returns what
   * `PayClient.invoice()` made of the row payments created. Rendering them as two shapes is how a
   * paid invoice ends up looking unpaid on the second page view.
   */
  invoiceOf(source) {
    const rawId = source.chargeId !== undefined && source.chargeId !== null ? source.chargeId : source.id;
    const chargeId = Number(rawId);
    if (!Number.isInteger(chargeId) || chargeId <= 0) {
      return { raised: false, unknown: false, problem: 'The billing service did not give this invoice an id.' };
    }
    const status = String(source.status || '');
    const raw = String(source.checkoutUrl || source.checkout_url || '');
    // Paystack hands back its own absolute authorisation URL; the dev stub hands back a path on the
    // billing site, which only becomes a link if this service was told that site's origin. A bare path
    // would send a host to portal's own 404 and read as "the checkout is broken".
    let checkout = '';
    if (raw) {
      if (/^https?:\/\//i.test(raw)) checkout = raw;
      else if (this.billingUrl) checkout = `${this.billingUrl}${raw}`;
    }
    const amount = source.amountZar !== undefined && source.amountZar !== null
      ? source.amountZar
      : (source.amount_zar === undefined || source.amount_zar === null ? null : source.amount_zar);
    return {
      raised: true,
      unknown: false,
      charge_id: chargeId,
      status,
      amount_zar: amount,
      paid: source.paid === true || status === 'paid',
      payable: !!checkout && (status === 'pending' || status === 'auth'),
      checkout_url: checkout,
      // Payments' own printable receipt (GET /invoices/:id there). Only when the origin is known —
      // a link to a page this service cannot name is worse than no link.
      receipt_url: this.billingUrl ? `${this.billingUrl}/invoices/${chargeId}` : '',
      fee: source.fee || null,
      reused: source.reused === true,
      problem: null,
    };
  }

  /** @returns {object} the "there is no invoice on this job" shape, in the same fields. */
  static noInvoice(problem, { unknown = false } = {}) {
    return {
      raised: false,
      unknown,
      charge_id: null,
      status: '',
      amount_zar: null,
      paid: false,
      payable: false,
      checkout_url: '',
      receipt_url: '',
      fee: null,
      reused: false,
      problem: String(problem || 'No invoice has been raised for this job yet.'),
    };
  }

  static billingWords(problem) {
    const key = String(problem || '').trim();
    return MaintenanceService.BILLING_WORDS[key] || key || 'The billing service did not answer.';
  }

  /**
   * Attach the money state to every row on the desk, in one payments read for the page.
   *
   * A read that fails leaves the jobs on screen with their payment state withheld — not marked unpaid.
   * "Unpaid" is a statement about somebody's money, and this service does not get to make one on the
   * strength of a timeout.
   */
  async #readInvoices(hostUserId, requests) {
    if (!requests.length) return;
    if (!this.pay) {
      requests.forEach((row) => {
        if (row.status === 'confirmed') {
          row.invoice = MaintenanceService.noInvoice('This portal is not connected to the billing service.');
        }
      });
      return;
    }
    const out = await this.pay.hostInvoices(hostUserId);
    if (!out.ok) {
      Logger.warn(`job invoices unread for host ${hostUserId}: ${out.problem}`);
      requests.forEach((row) => {
        if (row.status === 'confirmed') row.invoice = MaintenanceService.noInvoice('Payment status not reachable right now.', { unknown: true });
      });
      return;
    }
    const byJob = new Map();
    for (const charge of out.charges) {
      const jobId = Number(charge.request_id);
      if (Number.isInteger(jobId) && jobId > 0 && !byJob.has(jobId)) byJob.set(jobId, charge);
    }
    requests.forEach((row) => {
      const charge = byJob.get(Number(row.id));
      if (charge) row.invoice = this.invoiceOf(charge);
    });
  }

  /**
   * Raise the invoice a confirmed job owes its provider, and put the answer on the row.
   *
   * Cannot throw. The job is already `confirmed` in provider, and a 502 on a close-out would read as
   * "the confirm failed" to a host who then presses it again — while `PayClient.invoice()` is
   * idempotent by reading first, so the honest outcome here is a job page that says no invoice was
   * raised and shows the button to raise it.
   */
  async #raiseInvoice(request, hostUserId) {
    if (!this.pay) {
      request.invoice = MaintenanceService.noInvoice('This portal is not connected to the billing service.');
      return;
    }
    let result;
    try {
      result = await this.pay.invoice({
        hostUserId: request.landlord_id,
        providerUserId: request.provider_id,
        amountZar: request.quote_zar,
        requestId: Number(request.id),
        listingId: request.listing_id,
        note: request.title,
      });
    } catch (err) {
      Logger.error(`job ${request.id} invoice raise threw: ${err.message}`);
      request.invoice = MaintenanceService.noInvoice('The billing service did not answer.', { unknown: true });
      return;
    }
    if (!result || !result.ok) {
      const problem = (result && result.problem) || 'The billing service did not answer.';
      Logger.warn(`job ${request.id} not invoiced for host ${hostUserId}: ${problem}`);
      request.invoice = MaintenanceService.noInvoice(MaintenanceService.billingWords(problem));
      return;
    }
    request.invoice = this.invoiceOf(result);
  }

  /**
   * §6: the notice a landlord move owes. Recipient and copy come from the moved row, so
   * a stale id in the caller's hands can never address the notice to someone else.
   */
  async #tell(tell, request, landlordId, actorName = '') {
    if (!this.notify) return;
    const recipient = tell.to === 'provider' ? request.provider_id : request.tenant_id;
    const link = tell.to === 'provider'
      ? `${this.config.urls.providerWeb}/jobs/${request.id}`
      : `${this.config.urls.web}/issues`;
    await this.notify.send({
      recipient,
      kind: tell.kind,
      vars: {
        request_title: request.title || '',
        status: tell.status || request.status,
        scheduled_for: request.scheduled_for || '',
        landlord_name: actorName || `Landlord #${landlordId}`,
      },
      link,
    });
  }
}

module.exports = { MaintenanceService };
