'use strict';
const { IdentityClient } = require('../core/IdentityClient');

/**
 * MaintenanceService — read-only job oversight (docs/CONTRACTS.md §8.6: staff is a
 * consumer of the provider service's request view). Staff intervenes in a job only
 * by suspending a provider or a party, never by editing the job: writes belong to
 * maintenance.*, whose owner is services/provider.
 *
 *   GET <CF_MAINT>/internal/requests?status=&provider_id=&landlord_id=&limit=
 */
class MaintenanceService {
  constructor({ providers, identity, logger }) {
    this.providers = providers;
    this.identity = identity;
    this.logger = logger;
  }

  /**
   * The tabs are the real §5 states (§8.2 filters on them and ignores anything else).
   * `open` is the only grouped tab — a request nobody has decided on yet.
   */
  static TABS = ['all', 'open', 'assigned', 'in_progress', 'completed', 'confirmed', 'declined', 'cancelled'];
  static GROUPS = { open: ['pending', 'approved'] };

  normalise({ status, provider_id: providerId, landlord_id: landlordId, limit } = {}) {
    const clean = String(status || 'all').toLowerCase();
    const tab = MaintenanceService.TABS.includes(clean) ? clean : 'all';
    return {
      status: tab,
      statuses: MaintenanceService.GROUPS[tab] || (tab === 'all' ? [] : [tab]),
      providerId: /^\d+$/.test(String(providerId || '')) ? String(providerId) : '',
      landlordId: /^\d+$/.test(String(landlordId || '')) ? String(landlordId) : '',
      limit: Math.min(Math.max(parseInt(limit, 10) || 100, 1), 200),
    };
  }

  async list(params = {}) {
    const opts = this.normalise(params);
    const out = await this.providers.requests({
      status: opts.statuses.join(','),
      provider_id: opts.providerId,
      landlord_id: opts.landlordId,
      limit: opts.limit,
    });

    const ids = [];
    for (const row of out.requests) ids.push(row.provider_id, row.landlord_id, row.tenant_id);
    const cards = await this.identity.users(ids);
    const name = (id) => (id ? IdentityClient.displayName(cards.get(String(id)), id) : '—');

    const rows = out.requests.map((row) => ({
      ...row,
      provider_name: name(row.provider_id),
      landlord_name: name(row.landlord_id),
      tenant_name: name(row.tenant_id),
    }));

    const byStatus = {};
    for (const row of rows) byStatus[row.status] = (byStatus[row.status] || 0) + 1;

    return {
      ...opts,
      rows,
      total: out.total,
      by_status: byStatus,
      source: out.source,
    };
  }
}

module.exports = { MaintenanceService };
