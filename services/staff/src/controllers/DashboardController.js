'use strict';

/**
 * DashboardController — GET / : the platform-health panel.
 * Every card is read from its owning service (see DashboardService), and a peer that
 * is down shows as a named issue instead of a zero.
 */
class DashboardController {
  constructor({ dashboard }) {
    this.dashboard = dashboard;
  }

  index = async (req, res) => {
    const stats = await this.dashboard.overview();
    res.render('dashboard', { title: 'Staff dashboard', stats, user: req.user });
  };

  /** GET /api/dashboard — the same numbers as JSON, for scripts and the README proofs. */
  api = async (req, res) => {
    const stats = await this.dashboard.overview();
    res.json({ ok: true, ...stats, peers: this.dashboard.health() });
  };
}

module.exports = { DashboardController };
