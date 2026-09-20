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
 */
class MaintenanceService {
  /**
   * The four moves a landlord is allowed to make, keyed by the button that asks for them.
   * `tell` is the notice the move owes somebody (§6): `kind` is the engine's catalog slug
   * and `to` is which party on the row receives it in the in-app bell.
   */
  static DECISIONS = {
    approve: { to: 'approved', message: 'Approved — now pick a provider to send.', tell: { kind: 'request.approved', to: 'tenant' } },
    decline: { to: 'declined', requires: ['note'], message: 'Request declined.', tell: { kind: 'job.status', to: 'tenant', status: 'declined' } },
    assign: { to: 'assigned', requires: ['provider_id'], message: 'Provider assigned.', tell: { kind: 'job.assigned', to: 'provider' } },
    confirm: { to: 'confirmed', message: 'Work confirmed and closed.', tell: { kind: 'job.status', to: 'provider', status: 'confirmed' } },
  };

  constructor({ config, http, notify = null }) {
    this.config = config;
    this.http = http;
    this.notify = notify;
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
   * @returns {Promise<{requests: Array<object>, total: number, unavailable: boolean}>}
   */
  async forLandlord(landlordId, { status = null } = {}) {
    const params = new URLSearchParams({ landlord_id: String(landlordId), limit: '100' });
    if (status) params.set('status', status);
    try {
      const data = await this.#call('GET', `/internal/requests?${params}`, { actor: landlordId });
      return { requests: data.requests || [], total: Number(data.total || 0), unavailable: false };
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
    if (edge.tell) await this.#tell(edge.tell, request, landlordId, actorName);
    return request;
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
