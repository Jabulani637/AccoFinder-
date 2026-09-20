'use strict';
const { Controller } = require('./Controller');
const { Http } = require('../core/Http');
const { MaintenanceService } = require('../services/MaintenanceService');

/**
 * MaintenanceController — the landlord's maintenance desk.
 *
 * One action, two spellings, exactly like the rest of portal: `decide` answers a JSON
 * call with the moved row and a form post with a flash + redirect. The moves themselves
 * are validated by provider's §5 machine, so this class only fills in who is acting.
 */
class MaintenanceController extends Controller {
  /** GET /maintenance — every work order raised against this landlord's properties. */
  async index(req, res) {
    const me = this.user(req);
    const status = String(req.query.status || '').trim();
    const out = await this.maintenance.forLandlord(me.id, { status: status || null });
    const needsProvider = out.requests.some((row) => row.status === 'approved');
    res.render('maintenance', {
      title: 'Maintenance',
      requests: out.requests,
      total: out.total,
      unavailable: out.unavailable,
      status: status || 'all',
      statuses: ['all', 'pending', 'approved', 'assigned', 'in_progress', 'completed', 'confirmed', 'declined', 'cancelled'],
      providers: needsProvider ? await this.maintenance.providers() : [],
      active: 'maintenance',
    });
  }

  /** GET /api/maintenance — the same list as JSON, for the navbar badge and future clients. */
  async api(req, res) {
    const me = this.user(req);
    const status = String(req.query.status || '').trim();
    const out = await this.maintenance.forLandlord(me.id, { status: status || null });
    return Http.ok(res, { ok: true, total: out.total, unavailable: out.unavailable, requests: out.requests });
  }

  /** GET /providers — the directory behind the navbar link (also what /maintenance assigns from). */
  async directory(req, res) {
    const trade = String(req.query.trade || '').trim();
    res.render('providers', {
      title: 'Providers',
      providers: await this.maintenance.providers({ trade: trade || null }),
      trade: trade || 'all',
      active: 'providers',
    });
  }

  /** POST /maintenance/:id/decide {decision, note?} — approve, decline or confirm. */
  async decide(req, res) {
    const me = this.user(req);
    const requestId = Controller.requireId(req.params.id);
    const decision = String(req.body.decision || '').trim();
    try {
      const request = await this.maintenance.decide(me.id, requestId, decision, req.body || {}, me.full_name);
      const label = MaintenanceService.DECISIONS[decision] ? MaintenanceService.DECISIONS[decision].message : 'Request updated.';
      return this.done(req, res, {
        json: { ok: true, request },
        message: `${label} (now ${request.status})`,
        redirect: '/maintenance',
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: '/maintenance' });
    }
  }

  /** POST /maintenance/:id/assign {provider_id, note?, quote_zar?, scheduled_for?} */
  async assign(req, res) {
    const me = this.user(req);
    const requestId = Controller.requireId(req.params.id);
    try {
      const request = await this.maintenance.decide(me.id, requestId, 'assign', req.body || {}, me.full_name);
      return this.done(req, res, {
        json: { ok: true, request },
        message: `Provider #${request.provider_id} assigned (status ${request.status}).`,
        redirect: '/maintenance',
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: '/maintenance' });
    }
  }
}

module.exports = { MaintenanceController };
