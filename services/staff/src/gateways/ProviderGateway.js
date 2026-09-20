'use strict';
const { HttpClient } = require('../core/HttpClient');
const { HttpError } = require('../core/HttpError');

/**
 * ProviderGateway — the maintenance/provider domain over HTTP (CONTRACTS §8.2),
 * which is the fully-migrated case for this portal: services/provider already
 * serves these routes, so staff holds no SQL against `maintenance.*` at all.
 *
 *   GET  <CF_MAINT>/internal/providers?trade=&area=&q=            → {providers,totals}
 *   GET  <CF_MAINT>/internal/provider-profiles/:user_id           → {provider}
 *   POST <CF_MAINT>/internal/provider-profiles/:user_id/verification {state,by_staff,note}
 *   GET  <CF_MAINT>/internal/requests?status=&provider_id=…       → the oversight list
 *   X-Internal-Token + X-Acting-User (§8)
 */
class ProviderGateway {
  constructor({ config, logger, http = null }) {
    this.config = config;
    this.logger = logger;
    this.http = http || new HttpClient({
      baseUrl: config.maintApi,
      name: 'provider',
      timeoutMs: config.peerTimeoutMs,
      logger,
      threshold: config.breakerThreshold,
      openMs: config.breakerOpenMs,
    });
    this.counts = { calls: 0, failures: 0 };
  }

  headers(actorId = null) {
    const out = { 'X-Internal-Token': this.config.internalSecret };
    if (actorId) out['X-Acting-User'] = String(actorId);
    return out;
  }

  #unwrap({ status, data }, path) {
    this.counts.calls += 1;
    const peerCode = (data && data.error && data.error.code) || '';
    if (status === 404 || status === 405) {
      if (peerCode === 'not_found') throw HttpError.notFound('provider profile');
      const message = (data && data.error && data.error.message) || `provider service has no ${path}`;
      throw new HttpError(503, 'provider_api_missing', message, { path, status });
    }
    if (status >= 400) {
      this.counts.failures += 1;
      const code = peerCode || `http_${status}`;
      const message = (data && data.error && data.error.message) || `provider service replied ${status}`;
      if (status === 409) throw HttpError.conflict(code, message);
      if (code === 'not_found') throw HttpError.notFound('provider profile');
      if (status >= 500) throw HttpError.badGateway(message, { code, peer: 'provider' });
      throw new HttpError(status, code, message, { peer: 'provider' });
    }
    return data || {};
  }

  /**
   * The verification queue. §8.2 has no verification filter yet, so the states are
   * filtered here after one call and `totals` is recomputed from the same slice the
   * staff member is looking at.
   * @returns {Promise<{providers:Array,totals:object,source:string}>}
   */
  async providers({ verification = '', trade = '', area = '', q = '' } = {}) {
    const data = this.#unwrap(await this.http.get('/internal/providers', this.headers(), {
      query: { trade, area, q },
    }), '/internal/providers');
    const all = (data.providers || []).map((row) => this.normalise(row));
    const rows = verification && verification !== 'all'
      ? all.filter((row) => row.verification === verification)
      : all;
    const byState = (state) => all.filter((row) => row.verification === state).length;
    return {
      providers: rows,
      totals: {
        providers: all.length,
        pending: byState('pending'),
        verified: byState('verified'),
        suspended: byState('suspended'),
        unverified: byState('unverified'),
        available_now: all.filter((row) => row.available).length,
        reported: data.totals || null,
      },
      source: 'provider-api',
    };
  }

  /**
   * Dashboard shortcut: the verification totals only. §8.2 exposes no aggregate
   * endpoint, so this derives them from the same single list call.
   */
  async totals(filters = {}) {
    const { totals: t, providers } = await this.providers(filters);
    return { ...t, rows: providers.length };
  }

  async profile(userId) {
    const data = this.#unwrap(
      await this.http.get(`/internal/provider-profiles/${encodeURIComponent(String(userId))}`, this.headers()),
      '/internal/provider-profiles/:user_id'
    );
    const row = data.provider || data;
    return row ? this.normalise(row) : null;
  }

  /**
   * The staff decision on a provider: verified | suspended | unverified | pending.
   * Provider service owns the row (§8.2); staff only logs its side.
   */
  async setVerification(userId, { state, byStaff, note = '' }) {
    const data = this.#unwrap(await this.http.post(
      `/internal/provider-profiles/${encodeURIComponent(String(userId))}/verification`,
      { state, by_staff: Number(byStaff) || 0, note: String(note || '').slice(0, 500) },
      this.headers(byStaff)
    ), '/internal/provider-profiles/:user_id/verification');
    return {
      ok: true,
      provider: this.normalise(data.provider || data),
      history: data.history || null,
      source: 'provider-api',
    };
  }

  /** §8.6 "requests oversight": the maintenance queue, read through its owner. */
  async requests({ status = '', provider_id = '', landlord_id = '', limit = 100 } = {}) {
    const data = this.#unwrap(await this.http.get('/internal/requests', this.headers(), {
      query: { status, provider_id, landlord_id, limit },
    }), '/internal/requests');
    return {
      requests: (data.requests || []).map((row) => ({
        id: String(row.id),
        title: String(row.title || ''),
        status: String(row.status || ''),
        urgency: String(row.urgency || 'standard'),
        listing_id: row.listing_id === null || row.listing_id === undefined ? null : String(row.listing_id),
        tenant_id: row.tenant_id === null || row.tenant_id === undefined ? null : String(row.tenant_id),
        landlord_id: row.landlord_id === null || row.landlord_id === undefined ? null : String(row.landlord_id),
        provider_id: row.provider_id === null || row.provider_id === undefined ? null : String(row.provider_id),
        category_name: row.category_name || row.category || '',
        quote_zar: row.quote_zar === null || row.quote_zar === undefined ? null : Number(row.quote_zar),
        created_at: row.created_at || null,
        updated_at: row.updated_at || null,
      })),
      total: Number(data.total || 0) || (data.requests || []).length,
      source: 'provider-api',
    };
  }

  normalise(row) {
    const flag = (v) => v === true || v === 1 || v === 't';
    return {
      user_id: String(row.user_id ?? row.id ?? ''),
      business_name: String(row.business_name || ''),
      trades: Array.isArray(row.trades) ? row.trades : [],
      trade_names: Array.isArray(row.trade_names) ? row.trade_names : [],
      service_areas: Array.isArray(row.service_areas) ? row.service_areas : [],
      bio: String(row.bio || ''),
      phone_public: String(row.phone_public || ''),
      available: flag(row.available),
      verification: String(row.verification || 'unverified'),
      created_at: row.created_at || null,
      avg_rating: row.avg_rating === null || row.avg_rating === undefined ? null : Number(row.avg_rating),
      rated_jobs: Number(row.rated_jobs) || 0,
      confirmed_jobs: Number(row.confirmed_jobs) || 0,
      active_jobs: Number(row.active_jobs) || 0,
      display_name: row.display_name || '',
    };
  }

  snapshot() {
    return { base: this.config.maintApi, ...this.http.snapshot(), counts: { ...this.counts } };
  }
}

module.exports = { ProviderGateway };
