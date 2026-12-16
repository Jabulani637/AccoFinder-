'use strict';

/**
 * DashboardController — the role-aware landing page. A housekeeper lands on the
 * cleaning numbers; the owner/manager sees the desk, housekeeping, compliance and
 * today's cash side by side.
 */
class DashboardController {
  constructor({ dashboard }) {
    this.dashboard = dashboard;
  }

  index = async (req, res) => {
    const summary = await this.dashboard.summary(req.scope);
    res.render('dashboard', {
      title: 'Operations', user: req.user, summary, active: 'dashboard',
    });
  };

  api = async (req, res) => {
    const summary = await this.dashboard.summary(req.scope);
    res.json({
      property: summary.scope.property,
      rooms: summary.rooms.length,
      front: summary.front,
      housekeeping: summary.house,
      documents: summary.docs,
      cash: summary.cash,
    });
  };
}

module.exports = { DashboardController };
