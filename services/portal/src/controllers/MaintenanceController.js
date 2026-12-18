'use strict';
const { Controller } = require('./Controller');
const { Http } = require('../core/Http');
const { Logger } = require('../core/Logger');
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
 *
 * The three §7 actions (`invite`, `contracts`, `raiseJob`) are the host's side of the same rule: this
 * desk names the people and the building, provider decides whether the pairing is real. Nothing here
 * writes an agreement state — accepting and declining belong to the tradesperson who receives them.
 */
class MaintenanceController extends Controller {
  /**
   * The words a host's flash uses for the provider on an agreement. The trading name first, because that is
   * the name the directory card invited and the roster lists — a sentence that answers with the account
   * holder's personal name instead reads like a reply about somebody else.
   */
  static providerLabel(contract) {
    return (contract && (contract.provider_business || contract.provider_name)) || 'that provider';
  }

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
      // §7: the host's own way in. A building between lettings has no occupant to report the boiler, so
      // the desk has to be able to open a job as well as approve one — and the picker is this service's
      // own `listings.property` rows, which is the only reason the form needs no identity read.
      properties: await this.buildings(me.id),
      categories: await this.maintenance.categories(),
      active: 'maintenance',
    });
  }

  /** The buildings a host may point a job or an invitation at, in the words a select shows. */
  async buildings(landlordId) {
    if (!this.propertyService) return [];
    try {
      return await this.propertyService.selectOptions(landlordId);
    } catch (err) {
      // This is portal's own table, so a failure here is a database problem rather than a peer's — and a
      // desk whose queue is on screen is still worth rendering without its optional picker.
      Logger.warn(`property picker failed for host ${landlordId}: ${err.message}`);
      return [];
    }
  }

  /**
   * The four things a host needs on one job's own page: what was reported, the photographs and clips that
   * came with it, the conversation, and the move they are allowed to make next — without making them hunt
   * the desk list for a card that has all of it.
   *
   * One read gets the first three: provider answers the thread and the `service_request` row together
   * (db/migrations/2026-12-18-issue-thread.sql), which is also the only reason the page cannot show a
   * status beside a reply the machine has already closed. That read is itself the authorisation: a host who
   * is not a party on the row is refused by the service that holds it, so no landlord id is taken from the
   * address bar here.
   */
  async show(req, res) {
    const me = this.user(req);
    const requestId = Controller.requireId(req.params.id);
    const thread = await this.maintenance.job(me.id, requestId);
    const job = thread.request || { id: String(requestId), title: `Job #${requestId}`, status: thread.status };
    res.render('maintenance-job', {
      title: job.title || `Job #${requestId}`,
      job,
      thread,
      requestId,
      providers: job.status === 'approved' ? await this.maintenance.providers() : [],
      active: 'maintenance',
    });
  }

  /**
   * POST /maintenance/:id/reply — the host's answer, text and any photographs or a clip they attach.
   *
   * No `next` and no JSON branch on the form: the job page is the only place a reply can be written from,
   * and it is where it should land either way. The bytes go through untouched (see the service), so the
   * caps the host hits are provider's and the sentence that explains one is provider's too.
   */
  async reply(req, res) {
    const me = this.user(req);
    const requestId = Controller.requireId(req.params.id);
    try {
      const out = await this.maintenance.reply(me.id, requestId, req);
      return this.done(req, res, {
        json: { ok: true, role: out.role, message: out.message },
        message: 'Answered. The tenant and anyone assigned to this job can see it.',
        redirect: `/maintenance/${requestId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/maintenance/${requestId}` });
    }
  }

  /**
   * POST /maintenance/:id/files/:attachment/delete — one file the host posted, taken back (R6).
   * Only the sender's own file and only while the job is open, and provider enforces both from the row, so
   * this action only has to say who is asking.
   */
  async deleteFile(req, res) {
    const me = this.user(req);
    const requestId = Controller.requireId(req.params.id);
    const attachmentId = Controller.requireId(req.params.attachment);
    try {
      const out = await this.maintenance.removeFile(me.id, requestId, attachmentId);
      return this.done(req, res, {
        json: { ok: true, removed: out.removed !== false },
        message: out.removed === false
          ? 'That file is already gone from the job.'
          : 'File removed from the job.',
        redirect: `/maintenance/${requestId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/maintenance/${requestId}` });
    }
  }

  /** GET /api/maintenance — the same list as JSON, for the navbar badge and future clients. */
  async api(req, res) {
    const me = this.user(req);
    const status = String(req.query.status || '').trim();
    const out = await this.maintenance.forLandlord(me.id, { status: status || null });
    return Http.ok(res, { ok: true, total: out.total, unavailable: out.unavailable, requests: out.requests });
  }

  /**
   * GET /providers — the directory a host invites from (§7).
   *
   * The list is provider's ranking and the agreements are provider's rows, read in two calls and joined
   * here, so a card says "you already have terms with this person" instead of offering a second
   * invitation the other service would refuse.
   */
  async directory(req, res) {
    const me = this.user(req);
    const trade = String(req.query.trade || '').trim();
    const property = Controller.id(req.query.property);
    const [providers, roster] = await Promise.all([
      this.maintenance.providers({ trade: trade || null }),
      this.maintenance.roster(me.id),
    ]);
    res.render('providers', {
      title: 'Providers',
      providers: this.maintenance.attachAgreements(providers, roster.contracts, { propertyId: property }),
      trade: trade || 'all',
      property,
      properties: await this.buildings(me.id),
      categories: await this.maintenance.categories(),
      roster_unavailable: roster.unavailable,
      active: 'providers',
    });
  }

  /** GET /contracts — the host's roster: who they invited, who said yes, what each covers (§7). */
  async contracts(req, res) {
    const me = this.user(req);
    const status = String(req.query.status || '').trim();
    const out = await this.maintenance.roster(me.id, { status: status || null });
    // The job counts are read per row only for the agreements that are still live, because that is the
    // one number a host needs before ending it — and a page of twenty ended contracts is not worth
    // twenty internal calls to say so.
    const live = (out.contracts || []).filter((row) => row.status === 'active').slice(0, 12);
    const jobs = new Map();
    for (const row of live) {
      jobs.set(String(row.id), await this.maintenance.contractJobs(me.id, row.id));
    }
    res.render('contracts', {
      title: 'My providers',
      contracts: out.contracts,
      jobs,
      total: out.total,
      counts: out.counts,
      unavailable: out.unavailable,
      status: status || 'all',
      statuses: ['all', 'proposed', 'active', 'declined', 'revoked'],
      active: 'contracts',
    });
  }

  /** POST /providers/invite {provider_user_id, property_id?, trades?, rate_note?, valid_from?, valid_to?} */
  async invite(req, res) {
    const me = this.user(req);
    try {
      const out = await this.maintenance.invite(me.id, req.body || {});
      const name = MaintenanceController.providerLabel(out.contract);
      return this.done(req, res, {
        json: { ok: true, contract: out.contract, reused: out.reused },
        message: out.reused
          ? `Your invitation to ${name} is already waiting for their answer.`
          : `Invitation sent to ${name}. It is on your roster until they answer.`,
        redirect: '/contracts',
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: '/providers' });
    }
  }

  /** POST /contracts/:id/revoke {note} — the host's side of ending an agreement. */
  async revoke(req, res) {
    const me = this.user(req);
    const contractId = Controller.requireId(req.params.id);
    try {
      const contract = await this.maintenance.endContract(me.id, contractId, req.body && req.body.note);
      return this.done(req, res, {
        json: { ok: true, contract },
        message: `Agreement with ${MaintenanceController.providerLabel(contract)} ended. Jobs already on it are not affected.`,
        redirect: '/contracts',
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: '/contracts' });
    }
  }

  /** POST /maintenance/new {property_id, title, description?, urgency?, category_id?} — §7's host-raised job. */
  async raiseJob(req, res) {
    const me = this.user(req);
    try {
      const request = await this.maintenance.raiseJob(me.id, req.body || {});
      return this.done(req, res, {
        json: { ok: true, request },
        message: `Job #${request.id} raised on ${request.place_label || 'your property'}. `
          + 'Approve it below when you are ready to send it out.',
        redirect: '/maintenance',
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: '/maintenance' });
    }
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
