'use strict';

/**
 * Dashboard aggregates: listings by status, application counters, the newest applications
 * across all own listings and a short outbox feed. `total views` is a deliberate stub — no
 * views table exists in db/schema.sql yet, so the portal reports it as not instrumented.
 */
class DashboardService {
  constructor({ listings, applications, events }) {
    this.listings = listings;
    this.applications = applications;
    this.events = events;
  }

  async summary(landlordId) {
    const [statuses, applicationStatuses, recent, feed] = await Promise.all([
      this.listings.statusCounts(landlordId),
      this.applications.pendingSummary(landlordId),
      this.applications.forLandlord(landlordId, { limit: 6 }),
      this.events.recentForLandlord(landlordId, 8),
    ]);
    return {
      statuses,
      applications: applicationStatuses,
      recentApplications: recent,
      activity: feed,
      views: { total: null, instrumented: false },
      cards: [
        { key: 'listings', label: 'Listings', value: statuses.total, hint: `${statuses.live} live · ${statuses.draft} draft`, href: '/listings' },
        { key: 'submitted', label: 'Awaiting review', value: statuses.submitted, hint: 'submitted to staff', href: '/listings?status=submitted' },
        { key: 'pending', label: 'Pending applications', value: applicationStatuses.pending, hint: 'need your decision', href: '/applications' },
        { key: 'views', label: 'Total views', value: '—', hint: 'not instrumented yet', href: '/listings' },
      ],
    };
  }
}

module.exports = { DashboardService };
