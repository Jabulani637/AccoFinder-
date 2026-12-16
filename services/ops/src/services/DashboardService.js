'use strict';

/**
 * DashboardService — the landing numbers for the property the request works in.
 * A housekeeper sees the board's facts only; money and compliance stay with the
 * owner/manager, because the same portal serves both and the role is in the member row.
 */
class DashboardService {
  constructor({ dashboard, org, config, logger }) {
    this.dashboard = dashboard;
    this.org = org;
    this.config = config;
    this.logger = logger;
  }

  async summary(scope) {
    if (!scope.property) return { scope, front: null, house: null, docs: null, cash: null };
    const propertyId = scope.property.id;

    const [front, house, docs, cash, rooms] = await Promise.all([
      scope.isHousekeeper ? Promise.resolve(null) : this.dashboard.frontDesk(propertyId),
      this.dashboard.housekeeping(propertyId),
      scope.isHousekeeper ? Promise.resolve(null) : this.dashboard.documents(scope.landlordId, propertyId, scope.seesOwnerWideDocs !== false),
      scope.isHousekeeper ? Promise.resolve(null) : this.dashboard.cashToday(propertyId),
      this.org.roomsOf(propertyId),
    ]);

    const num = (v) => Number(v || 0);
    return {
      scope,
      rooms,
      front: front && {
        arrivals: num(front.arrivals_today),
        inHouse: num(front.in_house),
        departures: num(front.departures_today),
        upcoming: num(front.upcoming),
      },
      house: house && {
        rooms: num(house.rooms),
        ready: num(house.ready),
        inProgress: num(house.in_progress),
        toClean: Math.max(0, num(house.rooms) - num(house.ready) - num(house.in_progress)),
        suppliesLow: num(house.supplies_low),
        faultsOpen: num(house.faults_open),
      },
      docs: docs && {
        total: num(docs.total),
        expired: num(docs.expired),
        expiring: num(docs.expiring),
      },
      cash: cash && {
        takings: Number(cash.takings),
        banked: Number(cash.cash_banked),
        expenses: Number(cash.expenses),
      },
    };
  }

  health() {
    return {};
  }
}

module.exports = { DashboardService };
