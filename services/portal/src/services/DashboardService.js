'use strict';

/**
 * L1's aggregate read: the four stat tiles, the attention band, the newest applications across all
 * own listings and a short outbox feed.
 *
 * The portfolio numbers come from PropertyService, which reads `listings.property_rollup` — this
 * class does not count units or buildings itself, so the dashboard and /properties cannot disagree.
 * There is no "Total views" tile: nothing in db/schema.sql counts a view, and a permanent dash is
 * worse than no tile (2-screens/02 §L1 "Drops from today's dashboard").
 */
class DashboardService {
  constructor({ listings, applications, events, propertyService = null }) {
    this.listings = listings;
    this.applications = applications;
    this.events = events;
    this.propertyService = propertyService;
  }

  async summary(landlordId) {
    const [statuses, applicationStatuses, recent, feed, staleApplications] = await Promise.all([
      this.listings.statusCounts(landlordId),
      this.applications.pendingSummary(landlordId),
      this.applications.forLandlord(landlordId, { limit: 6 }),
      this.events.recentForLandlord(landlordId, 8),
      this.applications.stalePending(landlordId),
    ]);
    // A landlord with no building yet still gets a dashboard: the tiles read zero and the property
    // list becomes L1's empty state rather than an error.
    const portfolio = this.propertyService ? await this.propertyService.overview(landlordId) : null;
    const totals = portfolio ? portfolio.totals : { properties: 0, units: 0, live: 0, grouped: 0 };

    return {
      statuses,
      applications: applicationStatuses,
      recentApplications: recent,
      activity: feed,
      portfolio,
      attention: {
        stale_applications: staleApplications,
        past_dates: portfolio ? portfolio.past_advertised : 0,
        unassigned: portfolio ? portfolio.unassigned.length : 0,
      },
      cards: [
        { key: 'properties', label: 'Properties', value: totals.properties, hint: `${totals.grouped} of ${totals.units} unit(s) grouped`, href: '/properties' },
        { key: 'units', label: 'Units live / total', value: `${totals.live} / ${totals.units}`, hint: `${statuses.draft} draft · ${statuses.submitted} with staff`, href: '/listings' },
        { key: 'waiting', label: 'Applicants waiting', value: applicationStatuses.pending, hint: 'pending on your units', href: '/applications?status=pending' },
        { key: 'submitted', label: 'Awaiting review', value: statuses.submitted, hint: 'submitted to staff', href: '/listings?status=submitted' },
      ],
    };
  }
}

module.exports = { DashboardService };
