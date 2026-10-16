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
