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
 *   POST /internal/provider-profiles/:user_id/verification {state, by_staff, note}   (the /providers board, §8 added)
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

  /**
   * POST /internal/provider-profiles/:user_id/verification {state, by_staff, note} — the board's own decision
   * (CONTRACTS §8.2, the route staff's desk drove until §8 moved that surface onto this console).
   *
   * This is a different call from `publishProfile()`, and the difference is the whole point of the /providers
   * board: the publication route carries the four searchable fields a desk approval owes the directory and fills
   * only empty columns (roles brief §6, requirement 5 — the provider's own edits win), while this one moves the
   * `verification` flag on a profile the platform has already read. A reviewer on the board is checking a trade
   * profile, not granting a desk, so the desk's fields must not be overwritten as a side effect.
   *
   * Result-object style, like every other method here: the board has to write its own
   * `staff.user_admin_log` line for both the yes and the no, so it needs the outcome as a value rather than as a
   * throw it has to remember to catch. `outage` is the distinction the reviewer is told — transport failure or an
   * open breaker means *nobody knows* whether the profile changed and the board must refuse to present an empty
   * read as "no applicants", whereas a 4xx is the peer's answer and its own words are kept.
   *
   * @param {number|string} userId
   * @param {{state:string, byStaff:number|string, note?:string}} input
   * @returns {Promise<{ok:boolean, status:number, outage:boolean, provider:object|null, previous:string|null, verification:string, problem:string|null}>}
   */
  async setVerification(userId, { state = '', byStaff = 0, note = '' } = {}) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) {
      return { ok: false, status: 0, outage: false, provider: null, previous: null, verification: '', problem: 'no provider user id' };
    }
    const reviewer = Number(byStaff);
    if (!Number.isInteger(reviewer) || reviewer <= 0) {
      // provider's own guard (`MaintenanceService.setVerification` → bad_staff_id) refuses this too; asking first
      // is what keeps an unattributable decision out of the audit line as well as out of the peer.
      return {
        ok: false, status: 0, outage: false, provider: null, previous: null, verification: '',
        problem: 'a verification decision must name the reviewer who made it',
      };
    }

    let response;
    try {
      response = await this.http.post(
        `/internal/provider-profiles/${id}/verification`,
        { state: String(state), by_staff: reviewer, note: String(note || '').slice(0, 500) },
        this.headers(reviewer),
      );
    } catch (err) {
      this.logger.warn(`provider verification for user ${id} failed: ${err.message}`);
      return {
        ok: false, status: 0, outage: true, provider: null, previous: null, verification: '',
        problem: err.message || 'provider is not reachable',
      };
    }

    const { status, data } = response;
    if (status >= 400 || !data) {
      const fields = data && data.errors ? Object.entries(data.errors).map(([k, v]) => `${k}: ${v}`).join('; ') : '';
      const problem = [
        data && data.message ? String(data.message) : '',
        fields,
        status === 404 ? 'the provider desk has no profile row for this account' : '',
      ].filter(Boolean).join(' · ') || `provider replied ${status}`;
      this.logger.warn(`provider verification for user ${id} refused: ${status} ${problem}`);
      return {
        ok: false, status, outage: status >= 500, provider: null, previous: null, verification: '', problem,
      };
    }

    const provider = data.provider || null;
    return {
      ok: true,
      status,
      outage: false,
      provider,
      previous: data.previous === undefined || data.previous === null ? null : String(data.previous),
      verification: String(data.verification || (provider && provider.verification) || state || ''),
      problem: null,
    };
  }

  /**
   * GET /internal/provider-profiles/:user_id — the same read `profile()` makes, classified for a reviewer.
   *
   * Added for the `/admin/providers` board rather than reusing `profile()`, because the board has to answer two
   * questions `profile()` collapses into one `problem` string: *did the desk refuse, or did it not answer?* —
   * a "no profile row" belongs on a not-found page, an outage belongs on the queue with the decision blocked — and
   * it names the reviewer opening the profile, which `profile()` cannot do since it takes no actor.
   * `profile()` is left exactly as `DeskSyncService` and the desk-sync tests depend on it.
   *
   * @returns {Promise<{ok:boolean, status:number, outage:boolean, profile:object|null, problem:string|null}>}
   */
  async verificationProfile(userId, actor = null) {
    const id = Number(userId);
    if (!Number.isInteger(id) || id <= 0) {
      return { ok: false, status: 0, outage: false, profile: null, problem: 'no provider user id' };
    }
    let response;
    try {
      response = await this.http.get(`/internal/provider-profiles/${id}`, this.headers(actor));
    } catch (err) {
      this.logger.warn(`provider profile ${id} read failed: ${err.message}`);
      return { ok: false, status: 0, outage: true, profile: null, problem: 'provider is not answering' };
    }
    const { status, data } = response;
    if (status >= 400 || !data) {
      const peer = data && data.error && data.error.message;
      return {
        ok: false,
        status,
        outage: status >= 500,
        profile: null,
        problem: peer || (status === 404 ? 'the provider desk has no profile row for this account' : `provider replied ${status}`),
      };
    }
    return { ok: true, status, outage: false, profile: data.provider || null, problem: null };
  }

  /** The peer's breaker/call counters, for the same `/healthz`-style diagnostics PaymentsClient feeds. */
  snapshot() {
    return this.http.snapshot ? this.http.snapshot() : { peer: 'provider' };
  }
}

module.exports = { ProviderClient };
