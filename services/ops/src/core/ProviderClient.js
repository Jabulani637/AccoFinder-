'use strict';
const { HttpClient } = require('./HttpClient');

/**
 * ProviderClient — ops' only contact with services/provider (CONTRACTS §8.2).
 *
 * ops owns the reviewer's decision; the provider desk owns `maintenance.provider_profile`, which is the row that
 * decides whether a host can find this tradesperson at all (brief §6). Two services, two schemas, no shared
 * transaction — so the call below is made once inline, and `services/DeskSyncService.js` keeps a `ops.desk_sync`
 * row until it is known to have landed.
 *
 * Unlike PaymentsClient, whose reads return `null` so a page can still render without them, every method here
 * answers with a result object and never throws for a peer problem. That is deliberate: this class is called from
 * inside a decision that has already been committed on the account service, and a throw on the way back would
 * either lose the "approved" the reviewer just clicked or make it look like the decision failed. The caller is
 * required to record the outcome rather than react to an exception.
 *
 *   POST /internal/provider-profiles/:user_id/publication  {verification, profile, by_staff, note, source, application_id}
 *   GET  /internal/provider-profiles/:user_id              one profile, as the directory sees it
 *   GET  /internal/providers?trade=&area=&q=               the host-facing directory
 */
class ProviderClient {
  constructor({ config, logger, http = null }) {
    this.config = config;
    this.logger = logger;
    this.http = http || new HttpClient({
      baseUrl: config.providerApi,
      name: 'provider',
      // A publication writes a row and an outbox event in one transaction; it is allowed to take longer than a
      // plain read, and a sync that gives up at 2s would report failure on a call that then committed.
      timeoutMs: Math.max(config.peerTimeoutMs, 4000),
      logger,
      threshold: config.breakerThreshold,
      openMs: config.breakerOpenMs,
    });
  }

  headers(actor = null) {
    return {
      'X-Internal-Token': this.config.internalSecret,
      // The provider desk logs this on the audit line and into the outbox event's `by_staff`, so a directory
      // entry that appeared without a reviewer attached to it is impossible.
      ...(actor ? { 'x-acting-user': String(actor) } : {}),
    };
  }

  /**
   * Tell the provider desk what state a reviewer put this person in, and publish the searchable fields with it.
   *
   * @param {number|string} userId
   * @param {{verification:string, profile?:object, by_staff?:number, note?:string, source?:string, application_id?:number|null}} body
   * @returns {Promise<{ok:boolean, created:boolean, seeded:string[], verification:string, status:number, problem:string|null}>}
   */
  async publishProfile(userId, body = {}, actor = null) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) return { ok: false, status: 0, problem: 'no provider user id' };
    const byStaff = Number(body.by_staff) || Number(actor) || 0;
    if (!Number.isInteger(byStaff) || byStaff <= 0) {
      return { ok: false, status: 0, problem: 'a publication must name the reviewer who decided' };
    }
    const payload = {
      verification: body.verification,
      profile: body.profile || {},
      by_staff: byStaff,
      note: body.note || '',
      source: body.source || 'ops-approval',
      application_id: body.application_id || null,
    };

    let response;
    try {
      response = await this.http.post(`/internal/provider-profiles/${id}/publication`, payload, this.headers(byStaff));
    } catch (err) {
      // HttpClient raises this for a transport failure and for an open breaker, which are the same outcome here.
      this.logger.warn(`provider publication for user ${id} failed: ${err.message}`);
      return { ok: false, status: 0, problem: err.message || 'provider is not reachable' };
    }

    const { status, data } = response;
    if (status >= 400 || !data) {
      const fields = data && data.errors ? Object.entries(data.errors).map(([k, v]) => `${k}: ${v}`).join('; ') : '';
      const problem = [
        data && data.message ? String(data.message) : '',
        fields,
        status === 404 ? 'the provider desk has no row for this account' : '',
      ].filter(Boolean).join(' · ') || `provider replied ${status}`;
      this.logger.warn(`provider publication for user ${id} refused: ${status} ${problem}`);
      return { ok: false, status, problem };
    }

    return {
      ok: true,
      status,
      created: Boolean(data.created),
      seeded: Array.isArray(data.seeded) ? data.seeded : [],
      verification: String(data.verification || payload.verification || ''),
      problem: null,
    };
  }

  /**
   * GET /internal/provider-profiles/:user_id — the read-back. Used by the retry panel and by the desk-sync tests
   * to prove the directory really shows what the decision said it should, rather than trusting the POST's answer.
   *
   * @returns {Promise<{ok:boolean, profile:object|null, problem:string|null}>}
   */
  async profile(userId) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) return { ok: false, profile: null, problem: 'no provider user id' };
    try {
      const { status, data } = await this.http.get(`/internal/provider-profiles/${id}`, this.headers());
      if (status >= 400) return { ok: false, profile: null, problem: `provider replied ${status}` };
      return { ok: true, profile: (data && data.provider) || null, problem: null };
    } catch (err) {
      this.logger.warn(`provider profile ${id} read failed: ${err.message}`);
      return { ok: false, profile: null, problem: 'provider is not answering' };
    }
  }

  /**
   * GET /internal/providers — the same directory a host filters. ops reads it for one reason: a reviewer who
   * approved somebody should be able to see them listed, and "synced" that nobody can verify is a claim, not a
   * state. Degrades to `ok:false` so a page shows the sync record and says the directory is unreadable.
   *
   * @returns {Promise<{ok:boolean, providers:object[], totals:object|null, filters:object|null, problem:string|null}>}
   */
  async directory(query = {}) {
    try {
      const { status, data } = await this.http.get('/internal/providers', this.headers(), { query });
      if (status >= 400) {
        return { ok: false, providers: [], totals: null, filters: null, problem: `provider replied ${status}` };
      }
      return {
        ok: true,
        providers: (data && data.providers) || [],
        totals: (data && data.totals) || null,
        filters: (data && data.filters) || null,
        problem: null,
      };
    } catch (err) {
      this.logger.warn(`provider directory read failed: ${err.message}`);
      return { ok: false, providers: [], totals: null, filters: null, problem: 'provider is not answering' };
    }
  }

  /** The peer's breaker/call counters, for the same `/healthz`-style diagnostics PaymentsClient feeds. */
  snapshot() {
    return this.http.snapshot ? this.http.snapshot() : { peer: 'provider' };
  }
}

module.exports = { ProviderClient };
