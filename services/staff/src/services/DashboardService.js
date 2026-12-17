'use strict';
const { IdentityClient } = require('../core/IdentityClient');

/**
 * DashboardService — the platform-health panel behind GET /.
 *
 * Every number is read from its owner, never from a copy:
 *   listing counts        MarketGateway  (§8.1, transitional source while portal ships)
 *   queue age             MarketGateway.oldestSubmittedAt()
 *   provider approvals    ProviderGateway (§8.2)
 *   review + admin audit  staff.review_log / staff.user_admin_log (acco_staff)
 *   sign-ups              UserDirectory  (§4)
 *
 * §9.1 rule 2: one unhappy peer must not blank the whole page. Each panel is read
 * independently, a failure becomes an entry in `issues` (also shown in the UI) and
 * the rest of the dashboard still renders. `sources` records where each panel came
 * from so nothing on screen is presented as certain when it is not.
 */
class DashboardService {
  constructor({ market, providers, directory, reviews, adminLog, identity, logger }) {
    this.market = market;
    this.providers = providers;
    this.directory = directory;
    this.reviews = reviews;
    this.adminLog = adminLog;
    this.identity = identity;
    this.logger = logger;
  }

  /** Run one panel read; on failure record why and keep the dashboard alive. */
  async #panel(name, fallback, read) {
    try {
      return { value: await read(), error: null };
    } catch (err) {
      this.logger.warn(`dashboard panel "${name}" unavailable: ${err.message}`);
      return { value: fallback, error: err.message };
    }
  }

  async overview() {
    const emptyCounts = { draft: 0, submitted: 0, live: 0, rejected: 0, deactivated: 0, all: 0 };

    const [counts, today, decisions, adminToday, providerTotals, recent, queue] = await Promise.all([
      this.#panel('listings', emptyCounts, () => this.market.statusCounts()),
      this.#panel('reviews-today', { total: 0, approved: 0, rejected: 0 }, () => this.reviews.todaySplit()),
      this.#panel('decisions', 0, () => this.reviews.totalDecisions()),
      this.#panel('admin-today', { total: 0, suspensions: 0, reinstatements: 0, verification_changes: 0 },
        () => this.adminLog.todaySplit()),
      this.#panel('providers', { providers: 0, pending: 0, verified: 0, suspended: 0, unverified: 0 },
        () => this.providers.totals()),
      // "New hosts", not "rows that say landlord": the panel is a queue of people to look at, and since §3 the
      // two sets differ in both directions (#59).
      this.#panel('signups', [], () => this.directory.recent({ capability: 'host', limit: 5 })),
      this.#panel('queue', { listings: [], source: 'unavailable' }, async () => this.market.list({ status: 'submitted', page: 1, limit: 5 })),
    ]);

    const queueRows = (queue.value && queue.value.listings) || [];
    const cards = await this.identity.users(queueRows.map((row) => row.landlord_id));
    const preview = queueRows.map((row) => ({
      id: row.id,
      title: row.title,
      city: row.city,
      rent_zar: row.rent_zar,
      submitted_at: row.submitted_at || row.updated_at,
      landlord_id: row.landlord_id,
      landlord_name: IdentityClient.displayName(cards.get(String(row.landlord_id || '')), row.landlord_id),
    }));

    const issues = [];
    const note = (name, error) => { if (error) issues.push({ panel: name, error }); };
    note('listings', counts.error);
    note('review stats', today.error);
    note('provider stats', providerTotals.error);
    note('sign-ups', recent.error);
    note('queue preview', queue.error);

    const listing = counts.value || emptyCounts;
    const age = listing.submitted ? await this.oldestWait() : null;
    // One possible origin, and the panel says so plainly: people come from the account
    // service over HTTP, so there is no "which database did this row come from" to report.
    const userSource = recent.error ? 'unavailable' : 'account-api';

    return {
      listings: {
        total: Number(listing.all) || 0,
        submitted: Number(listing.submitted) || 0,
        live: Number(listing.live) || 0,
        rejected: Number(listing.rejected) || 0,
        draft: Number(listing.draft) || 0,
        deactivated: Number(listing.deactivated) || 0,
      },
      review: {
        today: Number(today.value.total) || 0,
        approved_today: Number(today.value.approved) || 0,
        rejected_today: Number(today.value.rejected) || 0,
        decisions_all_time: Number(decisions.value) || 0,
      },
      users: {
        actions_today: Number(adminToday.value.total) || 0,
        suspensions_today: Number(adminToday.value.suspensions) || 0,
        reinstatements_today: Number(adminToday.value.reinstatements) || 0,
        verification_changes_today: Number(adminToday.value.verification_changes) || 0,
        recent_landlords: recent.value || [],
      },
      providers: providerTotals.value || {},
      oldest_submitted: age,
      queue_preview: preview,
      sources: {
        listings: listing.source || 'unknown',
        queue: (queue.value && queue.value.source) || 'unavailable',
        staff: 'acco_staff',
        providers: providerTotals.error ? 'unavailable' : 'provider-api',
        users: userSource,
      },
      issues,
      healthy: issues.length === 0,
    };
  }

  /** How long the longest-waiting submission has been sitting, for the queue card. */
  async oldestWait() {
    try {
      const at = await this.market.oldestSubmittedAt();
      if (!at) return null;
      const then = new Date(at).getTime();
      const minutes = Math.max(0, Math.round((Date.now() - then) / 60000));
      const hours = Math.floor(minutes / 60);
      return {
        at,
        minutes,
        label: hours >= 24 ? `${Math.floor(hours / 24)}d ${hours % 24}h` : (hours >= 1 ? `${hours}h ${minutes % 60}m` : `${minutes}m`),
      };
    } catch (err) {
      this.logger.debug(`oldest-wait unavailable: ${err.message}`);
      return null;
    }
  }

  /** GET /api/health peer snapshot — what an operator needs when a panel is empty. */
  health() {
    return {
      service: 'staff',
      identity: this.identity.stats,
      market: this.market.snapshot(),
      providers: this.providers.snapshot(),
      users: this.directory.snapshot(),
    };
  }
}

module.exports = { DashboardService };
