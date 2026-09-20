'use strict';
const { MaintenanceService } = require('../services/MaintenanceService');

/**
 * MaintenanceController — job oversight (GET /maintenance, GET /api/maintenance).
 * Read-only by design: service requests belong to services/provider (§8.2 / §8.6),
 * and staff's intervention in a bad job is to suspend the provider or the party,
 * which is done from /users and /providers — never by editing the request row.
 */
class MaintenanceController {
  constructor({ maintenance }) {
    this.maintenance = maintenance;
  }

  index = async (req, res) => {
    const result = await this.maintenance.list(req.query);
    res.render('maintenance', { title: 'Maintenance oversight', states: MaintenanceService.TABS, result, user: req.user });
  };

  api = async (req, res) => {
    const result = await this.maintenance.list(req.query);
    res.json({ ok: true, count: result.rows.length, ...result });
  };
}

module.exports = { MaintenanceController };
