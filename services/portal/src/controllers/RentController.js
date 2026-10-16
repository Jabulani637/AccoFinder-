'use strict';
const { Controller } = require('./Controller');
const { Http } = require('../core/Http');
const { RentLedger } = require('../services/RentLedger');

/**
 * RentController — the host's rent page, and the one money action the portal takes.
 *
 * The page is read-only where the numbers are concerned, and that is the rule it exists to enforce:
 * a rent lives on the lease the acceptance opened, an extra lives as a standing charge on the stay,
 * and what has been paid is the sum of the allocations the gateway's own webhooks wrote. Portal can
 * show all of it and change none of it — a landlord editing an "outstanding" figure in a text box is
 * a landlord creating a second version of a debt.
 *
 * `openLedger` is the one write, and it is a retry rather than an edit: an acceptance that could not
 * reach the billing service left a guest living in a unit with no stay and no bills (the decision and
 * its letter had already committed, so the acceptance was never failed for them). Pressing it asks
 * for the stay again; `POST /internal/leases` is idempotent per unit and guest, so pressing it twice
 * cannot produce two leases or two bills for the same month.
 */
class RentController extends Controller {
  /** GET /rent — every stay, its periods, and what has landed on each of them. */
  async index(req, res) {
    const me = this.user(req);
    const ledger = await this.#read(me, req);
    res.render('rent', {
      title: 'Rent',
      active: 'rent',
      ledger,
      status: RentController.statusFilter(req),
      statuses: ['all', ...RentLedger.STATUSES],
    });
  }

  /**
   * GET /api/rent — the same figures as JSON. The mobile app and the staff desk read money through
   * this shape rather than parsing a page, and both get the same `available: false` when the billing
   * service is unreachable: an empty list would look like a host nobody owes.
   */
  async api(req, res) {
    const me = this.user(req);
    const ledger = await this.#read(me, req);
    return Http.ok(res, {
      ok: ledger.available,
      problem: ledger.problem,
      status: RentController.statusFilter(req),
      today: ledger.today,
      totals: ledger.totals,
      stays: ledger.stays,
    });
  }

  /**
   * POST /applications/:id/lease — open the stay behind an application that is already accepted.
   * Ownership and the accepted state are checked by ApplicationService, which reads the same row the
   * decision page reads; a landlord cannot name someone else's application into a lease.
   */
  async openLedger(req, res) {
    const me = this.user(req);
    const applicationId = Controller.requireId(req.params.id);
    const redirect = `/applications/${applicationId}`;
    try {
      // A portal that was never given a money peer, an application that is not accepted, and a billing
      // service that refuses the shape all arrive as either a thrown HttpError or a `{ok: false}` —
      // both are handled here, and neither is a reason to leave the landlord on a page that says
      // nothing about which half is missing.
      const ledger = await this.applicationService.openLedgerFor(me.id, applicationId);
      return this.done(req, res, {
        json: { ok: ledger.ok, rent_ledger: ledger },
        // A JSON client must not read 200 as "there is a stay now": a retry-needed answer is a
        // gateway answer, and the browser path never sees this number — it gets the flash.
        status: ledger.ok ? 201 : 502,
        message: ledger.ok
          ? `Rent ledger open${ledger.existing ? ' (the stay was already open)' : ''}: lease ${ledger.lease_id}, first period billed.`
          : `The stay could not be opened yet — ${RentLedger.problemWords(ledger.problem)}.`,
        redirect,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect });
    }
  }

  /** The read both surfaces share, so the page and the API cannot drift into two different figures. */
  async #read(me, req) {
    const status = RentController.statusFilter(req);
    const asked = Number(req.query.limit);
    const limit = Number.isFinite(asked) ? Math.min(Math.max(Math.trunc(asked), 1), 100) : 40;
    return this.rentLedger.forHost(me.id, { status: status === 'all' ? null : status, limit });
  }

  /**
   * A status the service will not recognise is treated as "all" rather than an error: this is a filter
   * row of links, and a stale bookmark or a hand-typed `?status=` should still show the host their
   * money instead of a 400 page.
   */
  static statusFilter(req) {
    const raw = String(((req || {}).query || {}).status || '').trim();
    return RentLedger.STATUSES.includes(raw) ? raw : 'all';
  }
}

module.exports = { RentController };
