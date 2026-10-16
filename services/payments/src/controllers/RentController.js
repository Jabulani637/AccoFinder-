'use strict';
const { HttpError } = require('../core/HttpError');
const { Money } = require('../core/Money');
const { Validators } = require('../core/Validators');
const { Lease } = require('../models/Lease');
const { Mandate } = require('../models/Mandate');

/**
 * RentController — the obligation rail's machine door (CONTRACTS §8.4, same rules as
 * InternalController: a peer service creates obligations, it never settles money).
 *
 *   POST /internal/leases                        open the stay the portal just agreed
 *   GET  /internal/leases/:id                    the lease, its lines, its bills, its mandate
 *   POST /internal/leases/:id/lines              a host's standing extra (water, wifi, security…)
 *   POST /internal/leases/:id/lines/:line_id/close
 *   POST /internal/leases/:id/status             ended / cancelled / … by the state machine
 *   POST /internal/leases/:id/collect            which rail pays it (refused while no provider exists)
 *   POST /internal/rent/pass                     the monthly bill pass (the cron's door)
 *   GET  /internal/rent/host/:user_id            what a host has billed and received
 *   GET  /internal/rent/guest/:user_id           what a guest still owes
 *   GET  /internal/bills/:id                     one statement
 *   POST /internal/bills/:id/pay                 raise a `rent` charge for the bill's own balance
 *   GET  /internal/bills/:id/payments            which money landed on which line
 *   POST /internal/mandates                      ask the guest to authorise a debit order
 *   POST /internal/mandates/:id/cancel           end one — the bank's, the provider's, or staff's reason
 *   POST /internal/rent/collections              the collection pass (schedule, do not debit)
 *   GET  /internal/rent/collections/batch        the rows the next SFTP file carries
 *   GET  /internal/rent/collections/awaiting     what we asked the bank for and have not heard about
 *   POST /internal/collections/:id/result        the bank's answer — stub rail only, simulated
 *
 * Two things no route here can do, which is the whole point of the file:
 *   • set an amount. A bill's total is read from `lease.base_rent_zar` and `lease_line`; a payment's
 *     amount is read from the bill's outstanding balance. `amount_zar` on a pay request can only ever
 *     ask for LESS than what is owed, never more.
 *   • move a status. A charge becomes `paid` only through WebhookService; a mandate becomes `active` only
 *     through a grant that carries the provider's reference. Ending one is the softer half of that rule — a
 *     peer may stop a debit order (it must name the reason), it can never start one.
 *
 * One route breaks the second rule on purpose, and only in dev: `POST /internal/collections/:id/result`
 * answers a debit order the way the bank would. It is mounted only while the debit-order rail is the stub, it
 * cannot name an amount (the collection row's own figure is what settles), and a deployment with a real
 * provider does not have it at all — there the answer arrives through the provider's authenticated webhook.
 */
class RentController {
  constructor({ config, logger, rent }) {
    this.config = config;
    this.logger = logger.child ? logger.child('rent') : logger;
    this.rent = rent;
    this.openLease = this.openLease.bind(this);
    this.showLease = this.showLease.bind(this);
    this.addLine = this.addLine.bind(this);
    this.closeLine = this.closeLine.bind(this);
    this.setStatus = this.setStatus.bind(this);
    this.setCollect = this.setCollect.bind(this);
    this.billPass = this.billPass.bind(this);
    this.hostLedger = this.hostLedger.bind(this);
    this.guestPayables = this.guestPayables.bind(this);
    this.showBill = this.showBill.bind(this);
    this.payBill = this.payBill.bind(this);
    this.billPayments = this.billPayments.bind(this);
    this.requestMandate = this.requestMandate.bind(this);
    this.collectionPass = this.collectionPass.bind(this);
    this.collectionBatch = this.collectionBatch.bind(this);
    this.awaitingCollections = this.awaitingCollections.bind(this);
    this.stubGrant = this.stubGrant.bind(this);
    this.collectionResult = this.collectionResult.bind(this);
    this.cancelMandate = this.cancelMandate.bind(this);
  }

  static actor(req) {
    return (req.internal && req.internal.actor) || 'service:peer';
  }

  static id(raw, name = 'id') {
    const id = Validators.id(raw, { required: true, name });
    if (id.error || !id.value) throw HttpError.notFound(`${name} must be a positive integer`);
    return id.value;
  }

  /** The body's `user_id` is whose consent/payment this is; identity is only best-effort for the log line. */
  static party(body, name = 'user_id') {
    const parsed = Validators.id(body && body[name], { required: true, name });
    if (parsed.error || !parsed.value) throw HttpError.validation(`${name} is required`, { [name]: 'Tell us whose money this is.' });
    return { id: parsed.value };
  }

  static limit(raw, fallback = 200, max = 500) {
    const n = Number.parseInt(String(raw === undefined || raw === null ? '' : raw), 10);
    return Number.isFinite(n) ? Math.min(Math.max(n, 1), max) : fallback;
  }

  static fail(errors) {
    if (Object.keys(errors || {}).length) throw HttpError.validation('Check the highlighted fields', errors);
  }

  // ---------------------------------------------------------------------- lease

  async openLease(req, res, next) {
    try {
      const { values, errors } = Validators.lease(req.body || {});
      RentController.fail(errors);
      const out = await this.rent.openLease(values, { actor: RentController.actor(req) });
      res.status(out.existing ? 200 : 201).json({
        lease: out.lease,
        bill: out.bill,
        existing: out.existing,
        ...(out.existing ? { message: 'This stay already has a lease; nothing was created twice.' } : {}),
      });
    } catch (err) { next(err); }
  }

  async showLease(req, res, next) {
    try {
      const leaseId = RentController.id(req.params.id, 'lease id');
      const viewer = req.query.as_user ? { id: Number(req.query.as_user) } : null;
      res.json(await this.rent.showLease(leaseId, { viewer }));
    } catch (err) { next(err); }
  }

  async addLine(req, res, next) {
    try {
      const leaseId = RentController.id(req.params.id, 'lease id');
      const { values, errors } = Validators.leaseLine(req.body || {});
      RentController.fail(errors);
      const out = await this.rent.addLine(leaseId, values, { actor: RentController.actor(req) });
      res.status(201).json({ line: out.line, lease: out.lease, message: 'It bills from the next period the pass raises — a bill already issued is not rewritten.' });
    } catch (err) { next(err); }
  }

  async closeLine(req, res, next) {
    try {
      const leaseId = RentController.id(req.params.id, 'lease id');
      const lineId = RentController.id(req.params.line_id, 'line id');
      const to = Validators.date((req.body || {}).to_date, { name: 'to_date' });
      RentController.fail(to.error ? { to_date: to.error } : {});
      const out = await this.rent.closeLine(leaseId, lineId, { toDate: to.value, actor: RentController.actor(req) });
      res.json({ line: out.line, message: 'Its last day is billed; the next period the pass raises drops it, and the bills already issued keep their copy of it.' });
    } catch (err) { next(err); }
  }

  async setStatus(req, res, next) {
    try {
      const leaseId = RentController.id(req.params.id, 'lease id');
      const to = String((req.body || {}).to || '').trim().toLowerCase();
      if (!Lease.STATUSES.includes(to)) {
        throw HttpError.validation('to must be a lease state', { to: `Unknown status. Known: ${Lease.STATUSES.join(', ')}.` });
      }
      const from = (req.body || {}).from ? String(req.body.from) : null;
      const out = await this.rent.setLeaseStatus(leaseId, to, { from, actor: RentController.actor(req) });
      res.json(out);
    } catch (err) { next(err); }
  }

  async setCollect(req, res, next) {
    try {
      const leaseId = RentController.id(req.params.id, 'lease id');
      const out = await this.rent.setCollect(leaseId, String((req.body || {}).collect || '').trim().toLowerCase(), { actor: RentController.actor(req) });
      res.json({ ...out, mandate_rail: this.rent.mandateGateway ? this.rent.mandateGateway.name : 'off' });
    } catch (err) { next(err); }
  }

  // ------------------------------------------------------------------ the passes

  /** The cron door: raise every period that has come due. Re-running it is safe, so is running it late. */
  async billPass(req, res, next) {
    try {
      const { values, errors } = Validators.rentPass(req.body || req.query || {});
      RentController.fail(errors);
      const leaseId = (req.body || {}).lease_id || req.query.lease_id;
      const out = await this.rent.issueBills({
        today: values.today,
        lead: values.lead,
        limit: values.limit,
        leaseId: leaseId ? RentController.id(leaseId, 'lease_id') : null,
      });
      res.json(out);
    } catch (err) { next(err); }
  }

  /** The other half of the cron: turn bills the guest authorised into dated collection attempts. */
  async collectionPass(req, res, next) {
    try {
      const { values, errors } = Validators.rentPass(req.body || req.query || {});
      RentController.fail(errors);
      const out = await this.rent.scheduleCollections({ today: values.today, limit: values.limit });
      if (out.disabled) res.status(200).json({ ...out, message: 'Direct debit is not switched on, so nothing was scheduled.' });
      else res.json(out);
    } catch (err) { next(err); }
  }

  async collectionBatch(req, res, next) {
    try {
      const { values, errors } = Validators.rentPass(req.query || {});
      RentController.fail(errors);
      const through = Validators.date((req.query || {}).through, { name: 'through' });
      RentController.fail(through.error ? { through: through.error } : {});
      const out = await this.rent.batchRows({
        today: values.today,
        through: through.value,
        limit: values.limit,
      });
      res.json({ ...out, file_columns: ['contract_ref', 'mandate_ref', 'action_date', 'amount_cents'], provider: this.rent.mandateGateway ? this.rent.mandateGateway.name : 'none' });
    } catch (err) { next(err); }
  }

  async awaitingCollections(req, res, next) {
    try {
      res.json({ collections: await this.rent.awaitingResults({ limit: RentController.limit(req.query.limit, 200, 500) }) });
    } catch (err) { next(err); }
  }

  // --------------------------------------------------------------------- reads

  async hostLedger(req, res, next) {
    try {
      const userId = RentController.id(req.params.user_id, 'user_id');
      const status = req.query.status ? String(req.query.status) : null;
      if (status && !Lease.STATUSES.includes(status)) throw HttpError.validation('status is not a lease state', { status: `Unknown status. Known: ${Lease.STATUSES.join(', ')}.` });
      res.json({
        user_id: userId,
        as: 'host',
        leases: await this.rent.hostLedger(userId, { status, limit: RentController.limit(req.query.limit, 40, 100) }),
      });
    } catch (err) { next(err); }
  }

  async guestPayables(req, res, next) {
    try {
      const userId = RentController.id(req.params.user_id, 'user_id');
      const listingId = req.query.listing_id ? RentController.id(req.query.listing_id, 'listing_id') : null;
      res.json({
        user_id: userId,
        as: 'resident',
        bills: await this.rent.guestBills(userId, { listingId, limit: RentController.limit(req.query.limit, 24, 100) }),
      });
    } catch (err) { next(err); }
  }

  async showBill(req, res, next) {
    try {
      const billId = RentController.id(req.params.id, 'bill id');
      const viewer = req.query.as_user ? { id: Number(req.query.as_user) } : null;
      res.json(await this.rent.statement(billId, { viewer }));
    } catch (err) { next(err); }
  }

  async billPayments(req, res, next) {
    try {
      const billId = RentController.id(req.params.id, 'bill id');
      res.json({ payments: await this.rent.paymentsFor(billId, { limit: RentController.limit(req.query.limit, 40, 200) }) });
    } catch (err) { next(err); }
  }

  // ----------------------------------------------------------------- money IN

  /**
   * "Pay this bill." The charge is created and handed to the gateway; whether it is PAID is answered by a
   * webhook and nothing else, so this route's 201 means "we asked for the money", not "the rent is in".
   */
  async payBill(req, res, next) {
    try {
      const billId = RentController.id(req.params.id, 'bill id');
      const payer = RentController.party(req.body || {});
      const body = req.body || {};
      // Optional, and only ever a request to pay LESS: payBill caps it at the bill's own balance.
      let amountCents = null;
      if (body.amount_cents !== undefined && body.amount_cents !== null && body.amount_cents !== '') {
        const cents = Number.parseInt(String(body.amount_cents), 10);
        if (!Number.isFinite(cents) || cents < 1) {
          throw HttpError.validation('amount_cents must be whole cents', { amount_cents: 'Whole cents, at least 100 (R 1,00).' });
        }
        amountCents = cents;
      } else if (body.amount_zar !== undefined && body.amount_zar !== null && body.amount_zar !== '') {
        const amount = Validators.amount(body.amount_zar, { name: 'amount_zar', required: false });
        RentController.fail(amount.error ? { amount_zar: amount.error } : {});
        amountCents = amount.value;
      }
      const out = await this.rent.payBill(payer, billId, {
        actor: RentController.actor(req),
        amountCents,
      });
      res.status(201).json({
        bill_id: out.bill_id,
        charge: out.charge,
        amount_cents: out.amount_cents,
        checkout_url: out.checkout_url || null,
        reference: out.reference || null,
        gateway: out.gateway || null,
        fee: out.charge && out.charge.fee ? out.charge.fee : null,
        statement: out.statement,
        message: 'Money has been asked for. The bill is settled when the gateway tells us it arrived.',
      });
    } catch (err) { next(err); }
  }

  // -------------------------------------------------------------- the debit rail

  async requestMandate(req, res, next) {
    try {
      const body = req.body || {};
      const { values, errors } = Validators.mandateRequest(body);
      const user = RentController.party(body);
      RentController.fail(errors);
      const out = await this.rent.requestMandate(user, values.lease_id, {
        bank: values.bank, account_type: values.account_type, account_last4: values.account_last4,
        account_holder_name: body.account_holder_name,
      }, { actor: RentController.actor(req) });
      res.status(out.existing ? 200 : 201).json(out);
    } catch (err) { next(err); }
  }

  /**
   * The dev-only grant. It exists so the consent → schedule → batch flow can be walked end to end on a
   * laptop (StubGateway's checkout has the same kind of door), and it is registered ONLY while
   * CF_DEBICHECK_PROVIDER=stub. A live mandate becomes `active` through the provider's own signal and the
   * `mandate_ref` it carries — never through a request from a peer service.
   */
  async stubGrant(req, res, next) {
    try {
      if (this.config.resolveMandateProvider() !== 'stub') {
        throw HttpError.forbidden('A debit order is granted by the provider, not by this door');
      }
      const mandateId = RentController.id(req.params.id, 'mandate id');
      const row = await this.rent.grantMandate({
        mandateId,
        mandateRef: (req.body || {}).mandate_ref || `MDSTUB${mandateId}`,
        consentRef: (req.body || {}).consent_ref || null,
        actor: RentController.actor(req),
      });
      res.json({ ...row, stub: true, message: 'Simulated grant — no bank has been asked for anything.' });
    } catch (err) { next(err); }
  }

  /**
   * The dev-only answer to a debit order: "the bank took it", or "the bank refused it".
   *
   * It exists because everything upstream of a result is already built and testable — the bill, the mandate,
   * the scheduled attempt, the batch file — and without a result there is no way to walk a rent payment to
   * its end on a laptop, no way to prove a bounced debit tells the guest, and no way to show that a
   * successful one settles the bill. It is registered ONLY while CF_DEBICHECK_PROVIDER=stub (see
   * `core/Router.js`), and it re-checks that here, because a route that lets a peer declare money arrived is
   * exactly the route a live deployment must not have.
   *
   * Note what the request cannot say: an amount. The debit it settles is the figure `mandate_collection`
   * already holds, which the collection pass derived from the bill and capped at the mandate — so this door
   * simulates the bank's answer, not the bank's arithmetic.
   */
  async collectionResult(req, res, next) {
    try {
      if (this.config.resolveMandateProvider() !== 'stub') {
        throw HttpError.forbidden('A collection is settled by the provider\'s own webhook, not by this door');
      }
      const collectionId = RentController.id(req.params.id, 'collection id');
      const body = req.body || {};
      const outcome = String(body.outcome || '').trim().toLowerCase();
      const out = await this.rent.applyCollectionResult({
        collectionId,
        outcome,
        reason: body.reason ? String(body.reason) : '',
        note: body.note ? String(body.note) : '',
        actor: RentController.actor(req),
      });
      const message = out.refused
        ? `Collection #${collectionId} is already "${out.refused.from}", so this answer was logged and nothing moved.`
        : out.duplicate
          ? `Collection #${collectionId} was already "${out.collection.status}" — nothing was written twice.`
          : out.unsettled
            ? `Simulated debit: the bank's answer is recorded, but nothing settled (${out.unsettled}).`
            : outcome === 'success'
              ? `Simulated debit: charge #${out.charge_id} settled ${Money.format(out.allocated_cents || 0)} of bill #${out.bill_id}.`
              : `Simulated refusal: the bill is still owing and the guest has been told in words, not as "${out.reason || 'no reason given'}".`;
      res.json({ ...out, stub: true, message });
    } catch (err) { next(err); }
  }

  /**
   * The door a peer service walks through to end a debit order nobody here signed: the bank stopped it, the
   * provider revoked it, staff closed a dispute. The same three writes as the guest's own door
   * (`RentService.cancelMandate`), reached with an internal token instead of a cookie.
   *
   * The one difference is that `reason` is REQUIRED here rather than assumed. The browser door can honestly
   * fix it at `by_guest`, because that is the only thing a guest clicking a button is. This door has no such
   * excuse: a bank that stops a debit and a guest who changed their mind are two very different records, and
   * `cancel_reason` is the column a dispute six months from now reads to find out which one happened.
   * Guessing it would write the wrong person's name into that row.
   *
   * A provider webhook carrying only its own consent reference does not come through here — `WebhookService`
   * resolves that reference to a mandate id inside this process and calls the service directly, exactly as
   * it delivers a grant.
   */
  async cancelMandate(req, res, next) {
    try {
      const mandateId = RentController.id(req.params.id, 'mandate id');
      const reason = String((req.body || {}).reason || '').trim().toLowerCase();
      if (!Mandate.CANCEL_REASONS.includes(reason)) {
        throw HttpError.validation('reason must say how the debit order ended', {
          reason: `Unknown reason. Expected one of: ${Mandate.CANCEL_REASONS.join(', ')}.`,
        });
      }
      const out = await this.rent.cancelMandate({
        mandateId, reason,
        actor: RentController.actor(req),
        note: (req.body || {}).note || '',
      });
      res.json({
        ...out,
        message: out.already
          ? 'That debit order was already cancelled.'
          : `Mandate #${mandateId} ended: ${out.from} → cancelled, reason ${reason}.`,
      });
    } catch (err) { next(err); }
  }
}

module.exports = { RentController };
