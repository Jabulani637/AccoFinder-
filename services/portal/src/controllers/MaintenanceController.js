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
 *
 * The row a move returns can carry `invoice` — the job's bill, raised by the service when the
 * work was confirmed. This class puts that in the flash sentence and the JSON body and renders
 * nothing of it itself; the money numbers belong to payments and are shown as it gave them.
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
      return this.done(req, res, {
        json: { ok: true, request },
        message: MaintenanceController.movedLabel(decision, request),
        redirect: '/maintenance',
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: '/maintenance' });
    }
  }

  /**
   * POST /maintenance/:id/invoice — raise the invoice a confirmed job still owes.
   *
   * The repair door for a close-out whose payments call failed. It is idempotent in payments (a job
   * that already has an invoice reports that one), so a host pressing it twice cannot bill a repair
   * twice, and the redirect message says which of the two happened.
   */
  async invoice(req, res) {
    const me = this.user(req);
    const requestId = Controller.requireId(req.params.id);
    try {
      const request = await this.maintenance.raiseInvoiceFor(me.id, requestId);
      const billed = request.invoice && request.invoice.raised;
      return this.done(req, res, {
        json: { ok: true, request },
        message: billed
          ? `Invoice ${request.invoice.reused ? 'already on this job' : 'raised'} — pay it from the job below.`
          : `The invoice could not be raised: ${(request.invoice && request.invoice.problem) || 'the billing service did not answer'}`,
        redirect: '/maintenance',
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: '/maintenance' });
    }
  }

  /**
   * The sentence a move leaves behind. A confirm that raised its invoice says so, because the host is
   * about to look for the button that pays it and a flat "Work confirmed" would send them reloading.
   */
  static movedLabel(decision, request) {
    const edge = MaintenanceService.DECISIONS[decision];
    const base = `${edge ? edge.message : 'Request updated.'} (now ${request.status})`;
    const invoice = request.invoice;
    if (!invoice) return base;
    if (invoice.raised) {
      return invoice.paid ? `${base} Invoice already paid.` : `${base} An invoice was raised — pay it from this job.`;
    }
    return `${base} No invoice yet: ${invoice.problem || 'the billing service did not answer'}`;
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
