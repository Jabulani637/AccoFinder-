'use strict';
const { HttpError } = require('../core/HttpError');
const { Money } = require('../core/Money');
const { Dates } = require('../core/Dates');
const { Charge } = require('../models/Charge');
const { Lease } = require('../models/Lease');
const { Bill } = require('../models/Bill');
const { Mandate } = require('../models/Mandate');
const { Collection } = require('../models/Collection');

/**
 * RentService — the obligation rail: a lease, the bills it raises on a calendar, and the two ways a guest
 * settles them (checkout, or a DebiCheck collection the guest authorised at their own bank).
 *
 * Nothing here talks to a payment provider. `ChargeService` raises the money and only a verified webhook
 * settles it (§5), and the mandate/collection rows are written for the provider to read out of the batch
 * builder. That boundary is the reason this file can be tested with no network and no gateway.
 *
 * Three rules hold the whole design up, and each one is enforced here rather than in a view:
 *
 * 1. **A bill is never a number a browser sent.** Its lines come from `lease.base_rent_zar` and
 *    `lease_line`, and a payment's amount comes from the bill's own outstanding balance.
 * 2. **A run may happen twice.** `bill UNIQUE (lease_id, period_from)` and
 *    `mandate_collection`'s partial unique on `bill_id` mean the monthly pass and the collection pass are
 *    both safe to re-run after an outage — the same shape as `gateway_event` making a replayed webhook a
 *    no-op. `Lease.periodsDue()` returning a LIST is what turns "the run was skipped for six weeks" into a
 *    catch-up rather than six lost bills.
 * 3. **Consent is bounded.** A mandate authorises the fixed base rent and nothing else, so a variable extra
 *    is always a checkout payment. `Collection.amountFor()` caps the debit at that authorised figure, and a
 *    collection whose action date is inside the bank's notice window is not scheduled at all — it goes to
 *    the guest to pay, because debiting on a day the guest did not agree to is a dispute at their bank.
 */
class RentService {
  constructor({
    db, config, logger, leases, bills, mandates, collections, allocations, allocator, chargeSvc, charges = null,
    ledger,
    mandateGateway = null,
    notify = null,
  }) {
    this.db = db;
    this.config = config;
    this.logger = logger && logger.child ? logger.child('rent') : logger;
    this.leases = leases;
    this.bills = bills;
    this.mandates = mandates;
    this.collections = collections;
    this.allocations = allocations;
    this.allocator = allocator;
    this.chargeSvc = chargeSvc;
    // The charge ROW writer, separate from `chargeSvc` because a confirmed bank debit has to be walked
    // through the charge machine (pending → … → paid) hop by hop, and that guarded UPDATE belongs to the
    // repository rather than to the service that asks a gateway for money. Nothing here calls it to change a
    // status on a browser's say-so: `applyCollectionResult` is only ever reached by the provider's own signal.
    this.charges = charges;
    this.ledger = ledger;
    // Capability, not a flag: when no DebiCheck provider is wired the mandate rail stays dark, and every
    // route that would need it says so instead of pretending to have scheduled a collection.
    this.mandateGateway = mandateGateway;
    // The same shape as the gateway above: a rent rail with no `notify` still bills, still grants, still
    // settles — it simply says nothing afterwards. §54's notices are announced through this client after
    // each write commits, and it is optional because the monthly pass and the check scripts have to be
    // able to run with no notification engine listening.
    this.notify = notify;
  }

  /** A DebiCheck file must reach the bank this many business days before the day it collects. */
  static get NOTICE_BUSINESS_DAYS() { return 3; }

  /**
   * Where a DebiCheck provider sends a guest back to once they have approved a debit order: this
   * service's own billing page. Built from `CF_PUBLIC_URL` and the root path that `core/Router.js`
   * actually serves, rather than typed as a path — because a return URL naming a page that does not
   * exist strands a guest who has just consented on a 404 while their mandate sits in
   * `authenticating`, and nothing in the money trail explains why. `test/page-url-routes.test.js`
   * checks every URL this service builds against the route table it registers.
   */
  static billingPageUrl(config) {
    return `${String((config && config.publicUrl) || '').replace(/\/+$/, '')}/`;
  }

  static actorOf(actor) {
    if (!actor) return 'system';
    if (typeof actor === 'string') return actor.slice(0, 60);
    const id = Number(actor.id || actor.user_id);
    if (!Number.isFinite(id)) return 'system';
    return `user:${id}`;
  }

  // ------------------------------------------------------------------ notices
  //
  // The four facts this rail produces that somebody has to be told about, and the rule that decides who:
  // the obligation goes to the guest who owes it (`bill.issued`, `mandate.granted`, `mandate.cancelled`)
  // and the money goes to the host who is owed it (`bill.paid` / `bill.partial`). The payer's own receipt
  // for a settlement is `payment.received`, which `WebhookService` sends from the charge — so a guest who
  // pays their rent gets a receipt and the host gets "R 6 200,00 settled the bill", and nobody gets the
  // same fact twice under two kinds (§7.1).
  //
  // These builders return FACTS — a catalogued `kind` and its vars — and never a sentence. `notify` writes
  // the copy (§53), which is what keeps the bell, the email and the SMS saying the same thing about the
  // same bill.
  //
  // `listing_title` is never sent, and that is not an oversight: payments has no read of another service's
  // schema (CONTRACTS §1), so we cannot see what the property is called. The catalog's copy degrades to
  // "Bill for October 2026" rather than naming a flat we are guessing at — a notice that attached the
  // wrong listing to a rent bill is worse than one that named none.

  static get MONTH_NAMES() {
    return ['January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'];
  }

  /**
   * The period a bill covers, in the words a guest reads: "October 2026" when it is a whole calendar month,
   * otherwise the days it actually spans — "5 October – 4 November 2026" for a lease that bills on the 5th,
   * "1–7 October 2026" for a weekly one.
   *
   * Derived from the period's own dates rather than from the lease's cadence, because the two disagree
   * exactly once and that once is the notice: the first period of a mid-month move-in is short, and a bill
   * that calls 26 days of rent "October 2026" invites the argument about the other five days. Built out of
   * the ISO strings rather than Date objects, which is the rule `core/Dates.js` exists for — a `DATE` read
   * as an instant moves every label back by a day.
   */
  static periodLabel(from, to) {
    const f = Dates.of(from);
    if (!f) return '';
    const name = (iso) => RentService.MONTH_NAMES[Number(iso.slice(5, 7)) - 1] || '';
    const day = (iso) => Number(iso.slice(8, 10));
    const year = (iso) => iso.slice(0, 4);
    const t = Dates.of(to);
    if (!t || t <= f) return `${name(f)} ${year(f)}`;

    const wholeCalendarMonth = day(f) === 1 && t.slice(0, 7) === f.slice(0, 7)
      && day(t) === Lease.daysInMonth(Number(year(f)), Number(f.slice(5, 7)));
    if (wholeCalendarMonth) return `${name(f)} ${year(f)}`;

    if (t.slice(0, 7) === f.slice(0, 7)) return `${day(f)}–${day(t)} ${name(f)} ${year(f)}`;
    if (t.slice(0, 4) === f.slice(0, 4)) return `${day(f)} ${name(f)} – ${day(t)} ${name(t)} ${year(f)}`;
    return `${day(f)} ${name(f)} ${year(f)} – ${day(t)} ${name(t)} ${year(t)}`;
  }

  /**
   * A new bill, to the guest who owes it. A period with nothing to charge still gets a row so the host's
   * ledger has no gap — and gets no notice, because "your bill is R 0,00" is not an obligation and a
   * monthly email about it is a reason to switch notifications off.
   */
  static billNotice(lease, billRow, totalCents) {
    if (!lease || !billRow) return null;
    const cents = Money.round(Number(totalCents) || 0);
    if (cents <= 0) return null;
    const resident = Number(lease.resident_user_id);
    if (!Number.isFinite(resident) || resident <= 0) return null;
    return {
      recipientUserId: resident,
      // The host's account is what the send belongs to, even though §52 means nobody is metered for it:
      // recording the owner correctly is what makes the send count honest if this kind is ever moved out
      // of the transactional family.
      ownerUserId: Number(lease.host_user_id) || resident,
      kind: 'bill.issued',
      vars: {
        period: RentService.periodLabel(billRow.period_from, billRow.period_to),
        amount: Money.format(cents),
        due_date: Dates.of(billRow.due_date) || '',
      },
      link: '/',
    };
  }

  /**
   * The guest's own confirmation that their bank will now take the rent — the receipt for a consent, sent
   * only by the granted signal. A redelivery that finds the mandate already active produces nothing here:
   * one approval is one email, however many times the provider repeats itself.
   */
  static grantNotice(mandateRow, lease) {
    if (!mandateRow || !lease) return null;
    const cents = Money.centsOf(mandateRow.authorised_amount_zar);
    if (cents <= 0) return null;
    const guest = Number(mandateRow.user_id);
    if (!Number.isFinite(guest) || guest <= 0) return null;
    return {
      recipientUserId: guest,
      ownerUserId: Number(lease.host_user_id) || guest,
      kind: 'mandate.granted',
      vars: {
        amount: Money.format(cents),
        // Only a monthly lease's billing day means "day N of each month", which is the sentence the catalog
        // writes. Naming a day for a weekly debit order would promise a monthly collection that never
        // happens, so the weekly notice says the amount and stops there.
        day: String(lease.period || 'month') === 'week' ? '' : String(lease.billing_day || ''),
        reference: String(mandateRow.mandate_ref || mandateRow.contract_ref || ''),
      },
      link: '/',
    };
  }

  /**
   * The other half of the consent: it has ended, and the guest is paying by hand now. `by` is the reason
   * the mandate row carries, in the guest's words rather than the slug — `Mandate.reasonLabel` is the one
   * place that knows the difference between "you stopped it at your bank" and "your bank declined it".
   */
  static cancelNotice(mandateRow, lease, reason) {
    if (!mandateRow) return null;
    const guest = Number(mandateRow.user_id);
    if (!Number.isFinite(guest) || guest <= 0) return null;
    return {
      recipientUserId: guest,
      ownerUserId: Number((lease && lease.host_user_id) || guest),
      kind: 'mandate.cancelled',
      vars: { by: Mandate.reasonLabel(reason) },
      link: '/',
    };
  }

  /**
   * Money against a bill, to the host who is owed it. The amount quoted is what THIS payment allocated and
   * the balance is what the statement says is still owing after it — the same two numbers the host's ledger
   * page reads out of the same function, so an email and a screen cannot disagree about a rent.
   */
  static settlementNotice(lease, statement, allocatedCents) {
    if (!lease || !statement) return null;
    const host = Number(lease.host_user_id);
    if (!Number.isFinite(host) || host <= 0) return null;
    const paid = Money.round(Number(allocatedCents) || 0);
    if (paid <= 0) return null;
    const settled = String(statement.status) === 'paid';
    return {
      recipientUserId: host,
      ownerUserId: host,
      kind: settled ? 'bill.paid' : 'bill.partial',
      vars: {
        amount: Money.format(paid),
        period: RentService.periodLabel(statement.period_from, statement.period_to),
        balance: settled ? '' : Money.format(Math.max(0, Number(statement.outstanding_cents) || 0)),
      },
      link: '/',
    };
  }

  /**
   * The bank's answer to a debit order it refused, to the guest whose account it tried to pull from.
   *
   * This is the notice that makes a failure survivable rather than merely recorded. Without it the guest
   * learns about a bounced rent from a phone call or an eviction letter weeks later, and the reason — "there
   * were not enough funds on the day" — is the one thing they could have fixed for free. `reason` is
   * `Collection.failureMessage`'s sentence rather than the provider's slug, because the slug is for the
   * dispute file, and `balance` is the bill's own outstanding figure read in the same transaction that wrote
   * the failure, so the email and the billing page cannot quote different arrears.
   */
  static collectionFailureNotice(lease, { billRow, collectionRow, reason = '', balanceCents = null } = {}) {
    if (!collectionRow) return null;
    const guest = Number(lease && lease.resident_user_id);
    if (!Number.isFinite(guest) || guest <= 0) return null;
    const cents = Money.centsOf(collectionRow.amount_zar);
    if (cents <= 0) return null;
    return {
      recipientUserId: guest,
      ownerUserId: Number(lease.host_user_id) || guest,
      kind: 'collection.failed',
      vars: {
        amount: Money.format(cents),
        period: billRow ? RentService.periodLabel(billRow.period_from, billRow.period_to) : '',
        date: Dates.of(collectionRow.action_date) || '',
        reason: Collection.failureMessage(reason),
        balance: balanceCents === null || balanceCents <= 0 ? '' : Money.format(balanceCents),
      },
      link: '/',
    };
  }

  /**
   * The guest's own receipt for a debit the bank confirmed — the same kind a card payment produces
   * (`payment.received`) and the same shape, so one template covers both rails. The host is told about the
   * bill by `settlementNotice`; this is the other side of that one debit, addressed to the person whose
   * account the money left (§7.1).
   */
  static collectionReceiptNotice(chargeRow, lease) {
    if (!chargeRow) return null;
    const guest = Number(chargeRow.user_id);
    if (!Number.isFinite(guest) || guest <= 0) return null;
    return {
      recipientUserId: guest,
      ownerUserId: Number((lease && lease.host_user_id) || guest),
      kind: 'payment.received',
      vars: {
        amount: Money.format(Money.centsOf(chargeRow.amount_zar)),
        label: Charge.kindLabel(chargeRow.kind),
        reference: `#${chargeRow.id}`,
      },
      link: `/invoices/${chargeRow.id}`,
    };
  }

  /**
   * Hand the notices to the engine, after the write that made them true has committed.
   *
   * Best-effort in both directions: a notice that cannot be sent is a log line, never a failed bill, and
   * the announce itself runs off the caller's path so a slow or dead notify cannot hold a lease open.
   * `NotifyClient.paymentNotice` already swallows transport errors and answers `{ok:false}`; what this adds
   * is the guard for a rail with no engine wired and the record of a refusal, because a guest who never
   * got their bill email has to be findable in the log even though the bill itself is fine.
   */
  #announce(notices) {
    const list = (Array.isArray(notices) ? notices : [notices]).filter((n) => n && n.kind);
    if (!list.length) return;
    if (!this.notify || typeof this.notify.paymentNotice !== 'function') return;
    Promise.resolve().then(async () => {
      for (const notice of list) {
        // eslint-disable-next-line no-await-in-loop — ordered: the bill is announced before its settlement
        const sent = await this.notify.paymentNotice(notice);
        if (sent && sent.ok === false && this.logger) {
          this.logger.warn(`rent notice ${notice.kind} → user ${notice.recipientUserId} not sent: ${sent.problem}`);
        }
      }
    }).catch((err) => {
      if (this.logger) this.logger.warn(`rent notice raised an error: ${err.message}`);
    });
  }

  // ------------------------------------------------------------------ the calendar

  /**
   * The lines one period carries, in cents, from the lease and its standing extras. Pure arithmetic: the
   * pass writes what this returns and a test can check it without a database.
   *
   * Pro-rating is the whole subtlety, and it uses the same rule as rent (`Lease.rentFor`): a period shorter
   * than the line's own cadence is charged by days, never in full. A guest who moves in on the 5th pays for
   * 26 days of water, not a month of it — and a weekly cleaning line on a monthly bill is the weekly amount
   * times the days in the period over seven, which is the only version of that sentence that adds up to
   * twelve months' worth of cleaning in a year.
   */
  static itemsFor(lease, period, lines = []) {
    const out = [];
    const rent = Lease.rentFor(lease, period);
    if (rent > 0) out.push({ kind: 'rent', label: Bill.labelFor('rent'), amountCents: rent, fromLineId: null });

    const span = Lease.lengthDays(period.from, period.exclusive_to);
    const whole = Lease.fullPeriodDays(lease, period.from);
    const monthish = whole > 0 && span < whole ? span / whole : 1;

    for (const line of lines) {
      if (!line || line.active === false) continue;
      const kind = String(line.kind);
      // `rent` can never be a lease_line (the schema checks it), but the bill already carries rent from the
      // lease, so a row that slipped through would have to be ignored here rather than billed twice.
      if (kind === 'rent') continue;
      const from = Dates.of(line.from_date);
      const to = Dates.of(line.to_date);
      if (to && period.from && to < period.from) continue;      // it stopped before this period began
      if (from && period.to && from > period.to) continue;      // it starts after this period ends

      const amount = Money.centsOf(line.amount_zar);
      if (amount <= 0) continue;
      const every = String(line.every || 'month');

      if (every === 'once') {
        // A one-off lands in the single period that contains its own date — which, for a line with no date
        // of its own, is the period containing the lease start. Charging it in every period instead is how
        // a R 500 "move-in clean" becomes R 6 000 of cleaning by December.
        const start = from || Dates.of(lease.start_date);
        if (!start || !period.from || start < period.from || start > period.to) continue;
        out.push({ kind, label: line.label || Bill.labelFor(kind), amountCents: amount, fromLineId: Number(line.id) });
        continue;
      }

      let cents = amount;
      if (every === 'week') {
        cents = Money.round((amount * span) / 7);
      } else if (monthish < 1) {
        cents = Money.round(amount * monthish);
      }
      if (cents <= 0) continue;
      out.push({ kind, label: line.label || Bill.labelFor(kind), amountCents: cents, fromLineId: Number(line.id) });
    }
    return out;
  }

  // ------------------------------------------------------------------ lease

  /**
   * Open the lease an agreed stay creates. Idempotent by the partial unique index on
   * (listing_id, resident_user_id): the second call returns the lease that already exists instead of
   * failing, because the caller is a portal button that can be pressed twice.
   */
  async openLease(values = {}, { actor = 'service:peer' } = {}) {
    const required = ['listing_id', 'resident_user_id', 'host_user_id', 'start_date'];
    const missing = required.filter((key) => !values[key]);
    if (missing.length) throw HttpError.validation('a lease needs a listing, both parties and a start date', missing.reduce((e, k) => ({ ...e, [k]: `${k} is required.` }), {}));
    if (!Number.isFinite(Number(values.base_rent_cents)) || Number(values.base_rent_cents) < 1) {
      throw HttpError.validation('base rent must be at least R 0.01', { base_rent_zar: 'Amount must be positive.' });
    }
    if (!Lease.PERIODS.includes(String(values.period || 'month'))) {
      throw HttpError.validation('period must be "week" or "month"', { period: 'Unknown billing period.' });
    }

    const existing = await this.leases.forPair({ listingId: values.listing_id, residentUserId: values.resident_user_id });
    if (existing) return { lease: Lease.fromRow(existing), existing: true, bill: null };

    let row;
    try {
      row = await this.db.withTransaction(async (tx) => {
        const created = await this.leases.insert(tx, {
          listingId: values.listing_id,
          residentUserId: values.resident_user_id,
          hostUserId: values.host_user_id,
          negotiationId: values.negotiation_id || null,
          baseRentCents: Number(values.base_rent_cents),
          period: values.period || 'month',
          billingDay: values.billing_day || 1,
          startDate: values.start_date,
          endDate: values.end_date || null,
          collect: values.collect || 'manual',
        });
        await this.ledger.insertHistory(tx, { table: 'lease', rowId: Number(created.id), fromState: null, toState: created.status, actor: RentService.actorOf(actor) });
        await this.ledger.insertEvent(tx, {
          type: 'lease.opened',
          actor: String(values.resident_user_id),
          payload: { lease_id: Number(created.id), listing_id: Number(values.listing_id), base_rent_zar: created.base_rent_zar, start_date: Lease.isoDate(created.start_date), collect: created.collect },
        });
        return created;
      });
    } catch (error) {
      // 23505 is the other press of the same button, not a fault: re-read and carry on.
      if (error && error.code === '23505') {
        const again = await this.leases.forPair({ listingId: values.listing_id, residentUserId: values.resident_user_id });
        if (again) return { lease: Lease.fromRow(again), existing: true, bill: null };
      }
      throw error;
    }

    // The first bill is raised on the spot: a guest who signs on the 5th should not have to wait for a
    // nightly job to be told what they owe. Best effort — a lease that opened with no bill is still a
    // lease, and the pass will issue it.
    let bill = null;
    try {
      const issued = await this.issueBills({ leaseId: Number(row.id), limit: 1 });
      bill = issued.bills[0] || null;
    } catch (error) {
      if (this.logger) this.logger.warn(`lease #${row.id} opened but its first bill did not issue: ${error.message}`);
    }
    return { lease: Lease.fromRow(row), existing: false, bill };
  }

  /** A host's standing extra. It becomes bill lines from the next period the pass raises. */
  async addLine(leaseId, values = {}, { actor = 'service:peer' } = {}) {
    const lease = await this.leases.find({ leaseId });
    if (!lease) throw HttpError.notFound('No such lease');
    if (!Lease.isBillable(lease.status)) throw HttpError.conflict('lease_closed', 'This stay has ended, so no new charge can be added to it');
    const row = await this.leases.addLine(this.db, {
      leaseId: Number(leaseId),
      kind: values.kind,
      label: values.label,
      amountCents: Number(values.amount_cents),
      every: values.every || 'month',
      fromDate: values.from_date || Lease.isoDate(lease.start_date),
      toDate: values.to_date || null,
    });
    if (!row) throw HttpError.unprocessable('line_not_written', 'The charge could not be added');
    return { line: row, lease: Lease.fromRow(lease) };
  }

  /**
   * Stop billing a line from a date. Not a delete: the periods already billed reference `from_line_id`,
   * and a guest who disputes a bill needs to see the R 300 water line that produced it even after the host
   * removes it. `to_date` is the last day it still appears.
   */
  async closeLine(leaseId, lineId, { toDate, actor = 'service:peer' } = {}) {
    const lease = await this.leases.find({ leaseId });
    if (!lease) throw HttpError.notFound('No such lease');
    const lines = await this.leases.lines({ leaseId, activeOnly: false });
    const line = lines.find((l) => Number(l.id) === Number(lineId));
    if (!line) throw HttpError.notFound('No such charge on this lease');
    if (Number(line.lease_id) !== Number(leaseId)) throw HttpError.forbidden('That charge belongs to a different lease');
    const end = Dates.of(toDate) || Lease.today();
    if (Dates.of(line.from_date) && end < Dates.of(line.from_date)) {
      throw HttpError.validation('the last day of a charge cannot be before the day it starts', { to_date: 'Must be on or after from_date.' });
    }
    const row = await this.leases.closeLine(this.db, { lineId, toDate: end });
    if (!row) throw HttpError.conflict('already_closed', 'That charge was already stopped');
    return { line: row };
  }

  /** active ⇄ paused → ended | canceled, guarded by the status the caller expects. */
  async setLeaseStatus(leaseId, to, { from = null, actor = 'service:peer' } = {}) {
    const lease = await this.leases.find({ leaseId });
    if (!lease) throw HttpError.notFound('No such lease');
    const expected = from || lease.status;
    if (!Lease.machine.allows(expected, to)) throw HttpError.invalidTransition(expected, to, 'Lease');
    const row = await this.db.withTransaction(async (tx) => {
      const moved = await this.leases.setStatus(tx, { leaseId, from: expected, to });
      if (!moved) return null;
      await this.ledger.insertHistory(tx, { table: 'lease', rowId: Number(lease.id), fromState: expected, toState: to, actor: RentService.actorOf(actor) });
      await this.ledger.insertEvent(tx, { type: `lease.${to}`, actor: String(lease.resident_user_id), payload: { lease_id: Number(lease.id), from: expected, to } });
      return moved;
    });
    if (!row) throw HttpError.conflict('stale_state', `Lease #${leaseId} changed while this request was in flight`);
    return { lease: Lease.fromRow(row) };
  }

  /**
   * Which rail pays this lease. `mandate` is refused while no DebiCheck provider is wired — and that is not
   * a missing feature toggle, it is the custody question: a DebiCheck collection settles into the platform's
   * own balance, which makes us holder of a host's rent (a PASP question for the SARB) until the provider
   * confirms split settlement for DebiCheck or the host is onboarded as a payee. Until then a lease can only
   * collect through checkout, where the money is split at the gateway and never sits with us.
   *
   * A `stub` provider does switch the rail on, and that is consistent: nothing a stub schedules can move
   * money, so proving the consent → schedule → batch → result flow locally raises no custody question. The
   * live rail is the one that needs the onboarding answer before it carries a real guest's rent.
   */
  async setCollect(leaseId, collect, { actor = 'service:peer' } = {}) {
    if (!Lease.COLLECT.includes(String(collect))) throw HttpError.validation('collect must be "mandate" or "manual"', { collect: 'Unknown collection mode.' });
    const lease = await this.leases.find({ leaseId });
    if (!lease) throw HttpError.notFound('No such lease');
    if (collect === 'mandate' && !this.mandateGateway) {
      throw HttpError.conflict('mandate_rail_not_available',
        'Direct-debit collection is not switched on: no DebiCheck provider is configured, and until one confirms split settlement the platform would be holding a host\'s rent in its own account.');
    }
    const row = await this.leases.setCollect(this.db, { leaseId, collect });
    if (!row) throw HttpError.conflict('not_updated', 'That lease could not be changed');
    return { lease: Lease.fromRow(row) };
  }

  // ------------------------------------------------------------------ bills

  /**
   * The monthly pass. Every billable lease, every period whose raise date has arrived, one bill per period.
   *
   * One transaction per bill, not one for the whole run: a pass over five hundred leases must not hold locks
   * for a minute, and a run that dies halfway should leave the bills it did write (they are correct) rather
   * than roll all of them back and re-raise none.
   */
  async issueBills({ today = null, lead = Lease.DEFAULT_LEAD, limit = 200, leaseId = null } = {}) {
    const now = Dates.of(today) || Lease.today();
    const result = { today: now, leases_seen: 0, bills_issued: 0, bills_already_there: 0, errors: [], bills: [] };
    let afterId = 0;
    let guard = 0;

    while (guard < 20) {
      guard += 1;
      let page;
      if (leaseId !== null && leaseId !== undefined) {
        const one = await this.leases.find({ leaseId });
        page = one && Lease.isBillable(one.status) ? [one] : [];
      } else {
        page = await this.leases.billable({ afterId, limit: Math.min(Number(limit) || 200, 500) });
      }
      if (!page.length) break;
      afterId = Number(page[page.length - 1].id);
      result.leases_seen += page.length;

      for (const lease of page) {
        const periods = Lease.periodsDue(lease, { today: now, lead });
        if (!periods.length) continue;
        const lines = await this.leases.lines({ leaseId: Number(lease.id) });
        for (const period of periods) {
          const existing = await this.bills.findByPeriod({ leaseId: Number(lease.id), periodFrom: period.from });
          if (existing) { result.bills_already_there += 1; continue; }
          try {
            const bill = await this.#raiseBill(lease, period, lines);
            if (!bill.id) { result.bills_already_there += 1; continue; }
            result.bills_issued += 1;
            result.bills.push({ bill_id: Number(bill.id), lease_id: Number(lease.id), period_from: period.from, total_cents: bill.total_cents });
            // After this bill's own transaction: one per lease is fine, and a pass over five hundred stays
            // must still not hold locks for the length of an HTTP call.
            this.#announce(bill.notice);
          } catch (error) {
            // A concurrent run that won the same period is not an error worth waking anybody for; the
            // unique index already made sure only one bill exists.
            if (error && error.code === '23505') { result.bills_already_there += 1; continue; }
            result.errors.push({ lease_id: Number(lease.id), period_from: period.from, message: error.message });
            if (this.logger) this.logger.error(`bill raise failed lease=${lease.id} period=${period.from}: ${error.message}`);
          }
        }
      }
      if (leaseId !== null && leaseId !== undefined) break;
      if (result.leases_seen >= Number(limit)) break;
    }
    return result;
  }

  async #raiseBill(lease, period, lines) {
    return this.db.withTransaction(async (tx) => {
      const bill = await this.bills.insert(tx, {
        leaseId: Number(lease.id), periodFrom: period.from, periodTo: period.to, dueDate: period.due,
      });
      if (!bill) return { id: null, already: true };
      const items = RentService.itemsFor(lease, period, lines);
      if (!items.length) {
        // A period with nothing to charge (a zero rent agreed, every extra already stopped) still needs its
        // statement, or the host's ledger has a month missing and reads as a gap in the record.
        await this.bills.setStatus(tx, { billId: Number(bill.id), from: 'open', to: 'paid', close: true });
      } else {
        await this.bills.addItems(tx, bill.id, items);
      }
      const withPaid = items.map((item) => ({ amount_zar: Money.sql(item.amountCents), paid_zar: Money.sql(0), status: 'open', kind: item.kind }));
      await this.ledger.insertHistory(tx, { table: 'bill', rowId: Number(bill.id), fromState: null, toState: withPaid.length ? 'open' : 'paid', actor: 'rent-pass' });
      await this.ledger.insertEvent(tx, {
        type: 'bill.issued',
        actor: String(lease.resident_user_id),
        payload: {
          bill_id: Number(bill.id), lease_id: Number(lease.id), listing_id: Number(lease.listing_id),
          period_from: period.from, period_to: period.to, due_date: period.due,
          total_cents: items.reduce((s, i) => s + i.amountCents, 0),
          lines: items.map((i) => ({ kind: i.kind, label: i.label, amount_cents: i.amountCents })),
        },
      });
      const total = items.reduce((s, i) => s + i.amountCents, 0);
      // Built inside the transaction, sent by the caller after it commits: a bill that was rolled back must
      // not have told a guest they owe it.
      return { ...bill, total_cents: total, notice: RentService.billNotice(lease, bill, total) };
    });
  }

  /** The statement: what was billed, what has arrived, what is still owing. */
  async statement(billId, { viewer } = {}) {
    const bill = await this.bills.find({ billId });
    if (!bill) throw HttpError.notFound('No such bill');
    const lease = await this.leases.find({ leaseId: Number(bill.lease_id) });
    const statement = await this.allocator.statementOf({ billRow: bill });
    const mandate = await this.mandates.liveForLease({ leaseId: Number(bill.lease_id) });
    const attempt = await this.collections.liveForBill({ billId: Number(bill.id) });
    return {
      ...statement,
      listing_id: lease ? Number(lease.listing_id) : null,
      collect: lease ? lease.collect : 'manual',
      as: RentService.viewerRole(viewer, lease),
      mandate: mandate ? Mandate.fromRow(mandate) : null,
      scheduled: attempt ? Collection.fromRow(attempt) : null,
    };
  }

  /** Who is looking decides what the same numbers are called: money owed, or money due in. */
  static viewerRole(viewer, lease) {
    if (!viewer || !lease) return 'system';
    const id = Number(viewer.id || viewer.user_id);
    if (Number.isFinite(id) && id === Number(lease.resident_user_id)) return 'resident';
    if (Number.isFinite(id) && id === Number(lease.host_user_id)) return 'host';
    return 'system';
  }

  /**
   * "Pay this bill." The amount is the bill's own outstanding balance, read here — never a number from the
   * request. A `rent` charge carries the platform fee as a commission carved out of the settlement, so the
   * guest pays exactly the rent and the host receives rent minus our percentage.
   */
  async payBill(user, billId, { actor = null, amountCents = null } = {}) {
    const userId = Number(user && (user.id || user.user_id));
    if (!Number.isFinite(userId) || userId <= 0) throw HttpError.unauthenticated('Sign in to pay a bill');
    const bill = await this.bills.find({ billId });
    if (!bill) throw HttpError.notFound('No such bill');
    const lease = await this.leases.find({ leaseId: Number(bill.lease_id) });
    if (!lease) throw HttpError.notFound('That bill has no lease');
    if (Number(lease.resident_user_id) !== userId) throw HttpError.forbidden('Only the guest on this stay can pay its bill');
    if (!Bill.isPayable(bill.status)) {
      throw HttpError.conflict('bill_not_payable', `This bill is "${bill.status}", so there is nothing to pay`);
    }

    const statement = await this.allocator.statementOf({ billRow: bill });
    const want = Money.round(Number(amountCents) || 0);
    const due = want > 0 ? Math.min(want, statement.outstanding_cents) : statement.outstanding_cents;
    if (due <= 0) throw HttpError.conflict('nothing_owed', 'This bill is already paid');

    const created = await this.chargeSvc.create({
      userId,
      kind: 'rent',
      amountCents: due,
      listingId: Number(lease.listing_id),
      meta: { bill_id: Number(bill.id), lease_id: Number(lease.id) },
      actor: actor || RentService.actorOf(user),
    });
    return { ...created, bill_id: Number(bill.id), statement, amount_cents: due };
  }

  /** Where the money for one bill arrived from — the receipts view a dispute runs on. */
  async paymentsFor(billId, { limit = 40 } = {}) {
    const rows = await this.allocations.forBill({ billId, limit });
    return rows.map((row) => ({
      charge_id: Number(row.charge_id),
      bill_item_id: Number(row.bill_item_id),
      kind: row.kind,
      label: row.label,
      amount_zar: Money.decimal(Money.centsOf(row.amount_zar)),
      charge_status: row.charge_status,
      charge_kind: row.charge_kind,
      gateway_ref: row.gateway_ref || null,
      paid_by: Number(row.paid_by),
      at: row.created_at ? new Date(row.created_at).toISOString() : null,
    }));
  }

  // ------------------------------------------------------------------ the mandate rail

  /**
   * Raise a DebiCheck consent request for a lease. The mandate row is written FIRST, then the provider is
   * asked outside the transaction, exactly like a charge: if the provider is down the row still exists and
   * the guest can be sent the link again.
   *
   * The authorised amount is the base rent and nothing else, and that is the reason variable extras stay
   * on checkout: a guest who agreed to R 5 800 a month must not be debited R 6 100 because the water bill
   * moved, and a mandate that has to be re-authorised every time a line changes is a mandate that gets
   * cancelled at the bank.
   */
  async requestMandate(user, leaseId, values = {}, { actor = null } = {}) {
    if (!this.mandateGateway) {
      throw HttpError.conflict('mandate_rail_not_available',
        'Direct debit is not switched on yet. You can pay this bill from the billing page instead.');
    }
    const userId = Number(user && (user.id || user.user_id));
    const lease = await this.leases.find({ leaseId });
    if (!lease) throw HttpError.notFound('No such lease');
    if (Number(lease.resident_user_id) !== userId) throw HttpError.forbidden('Only the guest on this stay can authorise its debit order');

    const live = await this.mandates.liveForLease({ leaseId });
    if (live && Mandate.isLive(live.status)) {
      return { mandate: Mandate.fromRow(live), existing: true, checkout_url: live.authentication_url || null };
    }

    const amountCents = Money.centsOf(lease.base_rent_zar);
    if (amountCents <= 0) throw HttpError.conflict('no_rent_to_authorise', 'This lease has no rent amount to authorise yet');

    const row = await this.db.withTransaction(async (tx) => {
      const created = await this.mandates.insert(tx, {
        leaseId: Number(lease.id),
        userId,
        provider: this.mandateGateway.name,
        authorisedCents: amountCents,
        frequency: Mandate.frequencyFor(lease),
        contractRef: Mandate.contractRef(lease.id),
        bankId: values.bank || null,
        accountType: values.account_type || 'cheque',
        maskedAccount: values.account_last4 || null,
        accountHolderName: values.account_holder_name || '',
      });
      await this.ledger.insertHistory(tx, { table: 'mandate', rowId: Number(created.id), fromState: null, toState: created.status, actor: RentService.actorOf(actor || user) });
      return created;
    });

    const request = await this.mandateGateway.createMandate({
      mandate: row,
      lease,
      amountCents,
      // Where the guest's banking app / the provider's page sends them back to. It is our own billing
      // page, built from the service's public origin, so a provider configuration error cannot strand a
      // guest on a page that does not exist.
      returnUrl: RentService.billingPageUrl(this.config),
    });
    const patched = await this.mandates.apply(this.db, {
      mandateId: Number(row.id), from: 'pending',
      patch: {
        provider_consent_ref: request.consent_ref || null,
        // The provider's own reference for the mandate, when it hands one over at creation. It is not the
        // grant: `Mandate.isActive` needs both this and an `active` status, and only a granted signal
        // supplies the second, so a reference arriving here cannot switch a debit order on by itself.
        mandate_ref: request.mandate_ref || null,
        authentication_url: request.authentication_url || null,
        status: request.status || 'authenticating',
      },
    });
    const final = patched || row;
    if (this.logger) this.logger.info(`mandate #${row.id} raised lease=${lease.id} provider=${final.provider}`);
    return { mandate: Mandate.fromRow(final), existing: false, checkout_url: final.authentication_url || null };
  }

  /**
   * The granted signal: the guest approved the debit order in their OWN banking app and the provider is
   * telling us so. This is the only path to `status='active'`.
   *
   * It is written the way a webhook has to be written: the mandate is found by the provider's own reference
   * when it does not carry ours, the hop is guarded on the state the row is actually in, and a redelivery
   * that finds the row already active is reported as a duplicate instead of granted twice. A caller that
   * simply asks to "activate mandate 7" gets nothing here — the status can only move with a provider
   * reference attached to it, because an active mandate is a bank debit waiting to happen.
   */
  async grantMandate({ mandateId = null, provider = null, consentRef = null, mandateRef = null, actor = 'provider:stitch' } = {}) {
    let row = mandateId ? await this.mandates.find({ mandateId }) : null;
    if (!row && (consentRef || mandateRef)) {
      row = await this.mandates.byProviderRef({
        provider: provider || (this.mandateGateway ? this.mandateGateway.name : 'stitch'),
        consentRef, mandateRef,
      });
    }
    if (!row) throw HttpError.notFound('No such debit order authorisation to grant');
    if (!consentRef && !mandateRef && String(row.status) !== 'active') {
      throw HttpError.validation('A grant must carry the provider reference it came with', { provider_consent_ref: 'Required.' });
    }
    if (String(row.status) === 'active') {
      return { mandate: Mandate.fromRow(row), duplicate: 'already_granted' };
    }
    const from = String(row.status);
    if (!Mandate.machine.allows(from, 'active')) throw HttpError.invalidTransition(from, 'active', 'Mandate');

    const moved = await this.db.withTransaction(async (tx) => {
      const applied = await this.mandates.apply(tx, {
        mandateId: Number(row.id), from,
        patch: {
          status: 'active',
          mandate_ref: mandateRef || row.mandate_ref || null,
          provider_consent_ref: consentRef || row.provider_consent_ref || null,
          authenticated_at: new Date().toISOString(),
        },
      });
      if (!applied) return null;
      await this.ledger.insertHistory(tx, { table: 'mandate', rowId: Number(row.id), fromState: from, toState: 'active', actor: RentService.actorOf(actor) });
      await this.ledger.insertEvent(tx, {
        type: 'mandate.granted',
        actor: String(row.user_id),
        payload: {
          mandate_id: Number(row.id), lease_id: Number(row.lease_id), from,
          provider: row.provider, authorised_cents: Money.centsOf(row.authorised_amount_zar),
        },
      });
      return applied;
    });
    if (!moved) {
      const now = await this.mandates.find({ mandateId: Number(row.id) });
      if (now && String(now.status) === 'active') return { mandate: Mandate.fromRow(now), duplicate: 'already_granted' };
      throw HttpError.conflict('stale_state', `Mandate #${row.id} changed while this grant was being processed`);
    }
    if (this.logger) this.logger.info(`mandate #${row.id} granted lease=${row.lease_id} authorised=${Money.format(Money.centsOf(row.authorised_amount_zar))}`);
    // Read after the commit rather than carried through it: the lease is here for the notice's amount and
    // billing day, not for anything that decides whether the grant is allowed to happen.
    this.#announce(RentService.grantNotice(moved, await this.leases.find({ leaseId: Number(row.lease_id) })));
    return { mandate: Mandate.fromRow(moved), from };
  }

  /**
   * End a debit order and hand the stay back to the guest, period by period, at checkout.
   *
   * Three writes in one transaction, because a cancellation that only does the first two leaves the stay
   * pointing at a rail that no longer exists:
   *
   * 1. the mandate goes `cancelled` with the reason the caller gave, so the consent the guest signed in
   *    their own banking app has a documented end — `cancel_reason` is how a dispute six months later
   *    knows who stopped it and why;
   * 2. every attempt on that mandate that is still `scheduled` goes `cancelled` with it. An attempt already
   *    `submitted` is inside a file the bank holds and we cannot recall it (the same asymmetry
   *    `settlePayment` meets when a checkout beats a debit), so it is left for the provider's result to
   *    settle — writing `cancelled` over a submitted row would erase the only record that we asked for
   *    that money at all;
   * 3. the lease's `collect` goes back to `manual`. The collection pass would skip the lease anyway,
   *    because there is no active mandate to schedule against, but skipping is silent: with the flag still
   *    reading `mandate` the guest's own page promises "the bank takes this on the 5th" while the bank has
   *    been told nothing. `manual` is the sentence the page can actually keep.
   *
   * Nothing here is a penalty and nothing is permanent: consenting again is the same
   * `requestMandate` call as the first time.
   *
   * @param {{mandateId?: number, leaseId?: number, reason?: string, actor?: string, user?: object, note?: string}} opts
   *   `user` is the guest on the browser side, and ownership is checked when it is supplied; `actor` is
   *   who the trail says did it.
   */
  async cancelMandate({ mandateId = null, leaseId = null, reason = 'by_guest', actor = null, user = null, note = '' } = {}) {
    const why = String(reason || 'by_guest');
    if (!Mandate.CANCEL_REASONS.includes(why)) {
      throw HttpError.validation('A cancelled debit order has to say why', {
        reason: `Unknown reason. Expected one of: ${Mandate.CANCEL_REASONS.join(', ')}.`,
      });
    }

    let row = mandateId !== null && mandateId !== undefined
      ? await this.mandates.find({ mandateId })
      : null;
    if (!row && leaseId !== null && leaseId !== undefined) {
      row = await this.mandates.liveForLease({ leaseId: Number(leaseId) });
      // The ended row, when a stay has no live one — so that the second click of a slow button finds the
      // mandate it already stopped and hears "that was already done" rather than a 404 about a debit order
      // that plainly exists. A stay with no consent at all still falls through to the 404 below.
      if (!row) row = await this.mandates.latestForLease({ leaseId: Number(leaseId) });
    }
    if (!row) {
      // Not "you have no debit order" as a success: a guest with nothing to cancel has already paid
      // themselves, and the page that asked for this needs to hear that the row was not found.
      throw HttpError.notFound('No debit order to cancel on that stay');
    }
    if (user) {
      const userId = Number(user.id || user.user_id);
      if (!Number.isFinite(userId) || userId !== Number(row.user_id)) {
        throw HttpError.forbidden('Only the guest whose bank is debited can cancel that debit order');
      }
    }

    const from = String(row.status);
    const who = RentService.actorOf(actor || user);
    const lease = await this.leases.find({ leaseId: Number(row.lease_id) });
    if (from === 'cancelled') {
      // A provider signal delivered twice, or a guest pressing the button again: the end already happened,
      // so say so with the row rather than failing a request that has nothing left to do.
      return {
        mandate: Mandate.fromRow(row), already: true, from, cancelled_collection_ids: [],
        collect: lease ? String(lease.collect) : null,
      };
    }
    if (!Mandate.machine.allows(from, 'cancelled')) {
      throw HttpError.invalidTransition(from, 'cancelled', 'Mandate');
    }

    const done = await this.db.withTransaction((tx) => this.#endMandate(tx, { row, from, why, note, who, lease }));
    if (!done) throw HttpError.conflict('stale_state', 'That debit order changed while this request was in flight');

    if (this.logger) {
      this.logger.info(`mandate #${row.id} ${from}→cancelled lease=${row.lease_id} reason=${why} collections_cancelled=${done.cancelledIds.length}`);
    }
    // Only a cancellation that just happened is announced: the `already: true` return above is a guest
    // pressing a slow button twice, and two emails telling them the same thing is how a consent that is
    // actually still live starts to look like one that is not.
    this.#announce(RentService.cancelNotice(done.moved, lease, why));
    return {
      mandate: Mandate.fromRow(done.moved), already: false, from,
      cancelled_collection_ids: done.cancelledIds, collect: done.collectTo,
    };
  }

  /**
   * The three writes that end a consent, on the caller's transaction. Extracted from `cancelMandate` so the
   * bank's "this account stopped taking debits" answer can end the mandate too — see
   * `MANDATE_DEATH_REASONS` — without a second copy of those rules drifting a few lines away from the first.
   * The announcement stays with each caller: `cancelMandate` commits and then tells the guest, while a
   * collection result returns its notices, because it may be running inside a webhook's transaction (§54).
   */
  async #endMandate(tx, { row, from, why, note = '', who, lease }) {
    const moved = await this.mandates.apply(tx, {
      mandateId: Number(row.id), from,
      patch: { status: 'cancelled', cancelled_at: new Date().toISOString(), cancel_reason: why },
    });
    if (!moved) return null;
    await this.ledger.insertHistory(tx, {
      table: 'mandate', rowId: Number(row.id), fromState: from, toState: 'cancelled', actor: who,
    });

    const waiting = await this.collections.scheduledForMandate({ mandateId: Number(row.id), target: tx });
    const cancelledIds = [];
    for (const attempt of waiting) {
      const stopped = await this.collections.apply(tx, {
        collectionId: Number(attempt.id), from: 'scheduled',
        patch: {
          status: 'cancelled',
          note: String(note || `The debit order was cancelled (${why}) before the file reached the bank.`).slice(0, 300),
        },
      });
      if (stopped) cancelledIds.push(Number(attempt.id));
    }

    let collectTo = lease ? String(lease.collect) : null;
    if (lease && String(lease.collect) === 'mandate') {
      const flipped = await this.leases.setCollect(tx, { leaseId: Number(lease.id), collect: 'manual' });
      if (flipped) collectTo = 'manual';
    }

    await this.ledger.insertEvent(tx, {
      type: 'mandate.cancelled',
      actor: String(row.user_id),
      payload: {
        mandate_id: Number(row.id), lease_id: Number(row.lease_id), from, reason: why,
        cancelled_collection_ids: cancelledIds, collect_after: collectTo,
        provider: row.provider,
      },
    });
    return { moved, cancelledIds, collectTo };
  }

  /**
   * The collection pass: for every active mandate on a billable lease, schedule this period's debit.
   *
   * What is NOT scheduled, and why:
   * - a bill whose due date is inside the bank's notice window — the file would arrive too late, and the
   *   guest would be debited on a day they did not agree to. It stays payable at checkout instead.
   * - anything above the authorised amount — the cap is `Collection.amountFor`, so extras ride on the bill
   *   and the mandate takes only the rent it was consented for.
   * - a bill that already has a live attempt — the partial unique index answers that with `null`.
   */
  async scheduleCollections({ today = null, limit = 200 } = {}) {
    const now = Dates.of(today) || Lease.today();
    const result = { today: now, scheduled: 0, skipped: [], mandates_seen: 0 };
    if (!this.mandateGateway) {
      return { ...result, disabled: 'mandate_rail_not_available', reason: 'No DebiCheck provider is configured, so nothing is scheduled.' };
    }
    const earliestAction = Dates.businessDaysAfter(now, RentService.NOTICE_BUSINESS_DAYS);
    const rows = await this.mandates.collectable({ limit });
    result.mandates_seen = rows.length;

    for (const mandate of rows) {
      const lease = await this.leases.find({ leaseId: Number(mandate.lease_id) });
      if (!lease || lease.collect !== 'mandate' || !Lease.isBillable(lease.status)) {
        result.skipped.push({ mandate_id: Number(mandate.id), reason: 'lease_not_mandate' });
        continue;
      }
      const open = await this.bills.forLease({ leaseId: Number(lease.id), statuses: ['open', 'partial', 'draft'], limit: 6 });
      for (const bill of open) {
        const due = Dates.of(bill.due_date);
        if (!due || due < earliestAction) {
          result.skipped.push({ bill_id: Number(bill.id), reason: 'notice_window_passed', due_date: due, earliest_action_date: earliestAction });
          continue;
        }
        const statement = await this.allocator.statementOf({ billRow: bill });
        // Only the RENT line is the mandate's business. `authorised_amount_zar` is the fixed rent the guest
        // agreed to at their bank, so extras are not in this debit — they ride on the bill and the guest
        // pays them at checkout, which is the decision that keeps a water bill from re-authorising a mandate.
        const rentLine = statement.lines.find((l) => l.kind === 'rent');
        const want = rentLine ? Money.centsOf(rentLine.outstanding_zar) : 0;
        if (want <= 0) {
          result.skipped.push({ bill_id: Number(bill.id), reason: 'rent_already_settled', extras_cents: statement.outstanding_cents });
          continue;
        }
        const authorised = Money.centsOf(mandate.authorised_amount_zar);
        const gate = Mandate.collectable(mandate, want);
        if (!gate.ok) { result.skipped.push({ bill_id: Number(bill.id), reason: gate.reason, want_cents: want, authorised_cents: authorised }); continue; }
        const sized = Collection.amountFor(want, authorised);
        if (sized.cents <= 0) { result.skipped.push({ bill_id: Number(bill.id), reason: 'nothing_to_collect' }); continue; }

        const extras = Math.max(0, statement.outstanding_cents - sized.cents);
        const attempt = await this.collections.insert(this.db, {
          mandateId: Number(mandate.id), billId: Number(bill.id), leaseId: Number(lease.id),
          actionDate: due, amountCents: sized.cents, provider: mandate.provider,
          // Written on the row rather than left to a viewer: whoever reads this debit months later — a
          // dispute, a bank query, staff — sees why the bill's total and this amount are different numbers.
          note: extras > 0
            ? `${Money.format(extras)} of extras on this bill are not covered by the mandate and stay payable at checkout.`
            : '',
        });
        if (!attempt) { result.skipped.push({ bill_id: Number(bill.id), reason: 'already_scheduled' }); continue; }
        await this.ledger.insertHistory(this.db, { table: 'mandate', rowId: Number(mandate.id), fromState: mandate.status, toState: mandate.status, actor: 'collection-pass' });
        await this.ledger.insertEvent(this.db, {
          type: 'collection.scheduled',
          actor: String(lease.resident_user_id),
          payload: {
            collection_id: Number(attempt.id), bill_id: Number(bill.id), lease_id: Number(lease.id),
            mandate_id: Number(mandate.id), action_date: attempt.action_date,
            amount_zar: attempt.amount_zar, capped: sized.capped,
          },
        });
        result.scheduled += 1;
      }
    }
    return result;
  }

  /**
   * The rows a DebiCheck file is built from. The file itself — and the SFTP hand-off, and reading the
   * result back — belongs to the provider adapter; this is the query that says what the bank is allowed to
   * take, with the amounts in cents so a CSV cannot be assembled from a float.
   *
   * A file handed in today carries every still-scheduled collection whose action date is at least
   * `businessDays` away (`action_date_from`). There is deliberately no upper bound by default: a mandate is
   * monthly and recurring, so December's debit legitimately sits in a file built in November until it is
   * submitted. Pass `through` to build a file for one period instead of the whole queue.
   */
  async batchRows({
    today = null, businessDays = RentService.NOTICE_BUSINESS_DAYS, through = null, limit = 500,
  } = {}) {
    const now = Dates.of(today) || Lease.today();
    const notice = Math.max(1, Number(businessDays) || 1);
    const from = Dates.businessDaysAfter(now, notice);
    const to = Dates.of(through) || null;
    const rows = await this.collections.readyForBatch({ fromDate: from, toDate: to, limit });
    const out = [];
    for (const row of rows) {
      const mandate = await this.mandates.find({ mandateId: Number(row.mandate_id) });
      if (!mandate || !Mandate.isActive(mandate)) { out.push({ collection_id: Number(row.id), skipped: 'mandate_not_active' }); continue; }
      const actionDate = Dates.of(row.action_date);
      out.push({
        collection_id: Number(row.id),
        bill_id: Number(row.bill_id),
        provider: row.provider,
        mandate_ref: mandate.mandate_ref || null,
        contract_ref: mandate.contract_ref || Mandate.contractRef(mandate.lease_id),
        action_date: actionDate,
        // The date this line must be gone by, printed on the row so an operator reading the file can see
        // the notice period rather than trust that whoever built it applied the rule.
        submit_by: Collection.lastSubmitDate(actionDate, notice),
        amount_cents: Money.centsOf(row.amount_zar),
        amount_zar: Money.sql(Money.centsOf(row.amount_zar)),
      });
    }
    return {
      today: now,
      action_date_from: from,
      action_date_through: to,
      ready: out.filter((r) => r.amount_cents > 0),
      skipped: out.filter((r) => r.skipped),
    };
  }

  /** Anything we asked the bank for and have not been told about — the daily "where is my batch" page. */
  async awaitingResults({ limit = 200 } = {}) {
    const rows = await this.collections.awaiting({ limit });
    return rows.map((row) => Collection.fromRow(row));
  }

  /**
   * A bank failure that means the CONSENT is gone, not the money: the account holder stopped the debit order
   * at their bank (`accountstopped`), or the mandate's own term ran out. Anything else — insufficient funds,
   * over the daily limit, the bank being down — says nothing about the mandate, and the retry rule (§6) wants
   * that consent left alive so next month can be collected.
   *
   * `forbidden` and `cancelled` are deliberately NOT here even though Stitch uses them for refusals that look
   * similar. A refusal the bank did not explain is a reason to tell the guest and try again, not a reason for
   * us to destroy a consent that may still be perfectly good at their bank: ending it would move the stay to
   * pay-by-hand and the guest, who never asked for that, would be debited twice if their own stop-order was
   * in fact only about this one amount.
   */
  static MANDATE_DEATH_REASONS = { accountstopped: 'at_bank', mandateexpired: 'expired', mandatetenureexpired: 'expired' };

  /**
   * The bank's answer: this debit was taken, or this debit was refused.
   *
   * This is the door the whole debit-order rail has been missing. §6 schedules a collection and builds a file
   * the bank may debit three business days later; until a result arrives, `mandate_collection` is a question
   * with no answer, the guest is never told their rent bounced, and a successful debit leaves the bill open
   * with money in the platform's account and nothing on the obligation to show for it.
   *
   * What it writes, and why in this order:
   *
   * - The collection walks `Collection.machine` the way a charge walks its machine: `path(scheduled → success)`
   *   returns the two legal hops, so a provider confirming a debit we never got round to marking `submitted`
   *   still settles rather than being refused for our own outage. There is NO `money_history` row for a
   *   collection — `money_history.table_name`'s CHECK does not allow `mandate_collection` — so the evidence a
   *   collection settled is this function's outbox event plus `submitted_at` / `settled_at` on the row.
   * - **A success is money, and money in this service is a `charge` row.** `payment_allocation.charge_id` is
   *   NOT NULL, so "the bank took R 6 200" can only settle a bill by becoming a charge — and that is the
   *   honest shape anyway, because the guest's statement, the host's ledger and a refund all read the charge.
   *   It is created and paid inside this one transaction (`ChargeService.create({ tx })` never opens a
   *   gateway call), through the same guarded hop-by-hop walk a webhook delivery uses, then allocated onto
   *   the bill's lines by `settleCharge`. Doing it any other way leaves a window in which the ledger says the
   *   rent arrived and the guest's page says it is owing — and a bill that disagrees with the money is the one
   *   thing this service may never show anybody.
   * - **A failure tells the guest before it tells anybody else.** The bill stays open (lateness is derived,
   *   never written), the retry is a NEW attempt the collection pass raises because the partial unique index
   *   only reserves `scheduled`/`submitted`, and a refusal naming the consent itself ends that consent so the
   *   next month cannot bounce the same way.
   *
   * Idempotence and contradiction are two different things. A redelivered answer that agrees with the row is a
   * duplicate: nothing moves, nothing is announced. An answer that DISAGREES (`success` for a row already
   * `failed`, anything for a `cancelled` attempt — including the money a stopped debit order arriving after
   * checkout already paid the bill) is refused in the same shape `WebhookService` refuses an illegal charge
   * move: warn, report, and leave history alone. That money is a reconciliation case for a person, not a
   * status a webhook can flip.
   *
   * @param {{collectionId?: number, collectionRef?: string, provider?: string, outcome: string,
   *   reason?: string, note?: string, actor?: string, tx?: object}} opts
   *   `tx` is for a caller already inside a money transaction — the provider webhook #47 will deliver results
   *   through. It then returns its notices rather than announcing them, exactly like `settleCharge`.
   */
  async applyCollectionResult({
    collectionId = null, collectionRef = null, provider = null, outcome = '',
    reason = '', note = '', actor = 'provider:stitch', tx = null,
  } = {}) {
    const to = String(outcome || '').trim().toLowerCase();
    if (to !== 'success' && to !== 'failed') {
      throw HttpError.validation('outcome must be success or failed', {
        outcome: `Unknown outcome "${outcome}". A collection settles one of two ways.`,
      });
    }

    const inside = tx || null;
    const target = inside || this.db;
    let row = collectionId !== null && collectionId !== undefined
      ? await this.collections.find({ collectionId, target })
      : null;
    if (!row && collectionRef) {
      row = await this.collections.byCollectionRef({
        provider: provider || (this.mandateGateway ? this.mandateGateway.name : 'stitch'),
        collectionRef,
        target,
      });
    }
    if (!row) throw HttpError.notFound('No such collection attempt');

    const from = String(row.status);
    const hops = Collection.machine.path(from, to);
    const who = RentService.actorOf(actor);
    if (hops === null) {
      if (this.logger) {
        this.logger.error(`collection #${row.id} is "${from}" and the provider now says "${to}" — refused, this money is a reconciliation case`);
      }
      return {
        collection: Collection.fromRow(row),
        refused: { collection_id: Number(row.id), from, wants: to },
      };
    }
    if (!hops.length) {
      // Same answer, twice. Announce nothing: a guest does not get two emails about the one debit.
      return { collection: Collection.fromRow(row), duplicate: 'already_settled' };
    }
    if (to === 'success' && (!this.chargeSvc || !this.charges || !this.allocator)) {
      // Never accept money you cannot book. Throwing here rolls the whole result back, so the provider
      // retries against a wired process instead of parking cash that no bill knows about.
      throw HttpError.conflict('charge_rail_not_wired', 'No charge writer is wired into the obligation rail, so a successful collection cannot be settled');
    }

    const billRow = await this.bills.find({ billId: Number(row.bill_id), target });
    const lease = await this.leases.find({ leaseId: Number(row.lease_id), target });
    const args = { row, hops, to, from, reason, note, who, billRow, lease, collectionRef };

    const done = inside
      ? await this.#settleResult(inside, args)
      : await this.db.withTransaction((t) => this.#settleResult(t, args));

    if (!done) throw HttpError.conflict('stale_state', `Collection #${row.id} moved while this result was being processed`);

    if (this.logger) {
      this.logger.info(`collection #${row.id} ${from}→${to}${to === 'failed' ? ` reason=${reason || '(none given)'}` : ` charge=${done.charge_id || 'none'}`}`);
    }
    if (inside) return { ...done, notices: done.notices || [] };
    this.#announce(done.notices || []);
    const { notices, ...rest } = done;
    return rest;
  }

  /**
   * The writes `applyCollectionResult` sequences, on whatever transaction owns them. Split out only so a
   * webhook delivery and the dev door share one implementation of "the bank answered".
   */
  async #settleResult(tx, { row, hops, to, from, reason, note, who, billRow, lease, collectionRef }) {
    const changes = [];
    let current = row;
    for (let i = 0; i < hops.length; i += 1) {
      const hop = hops[i];
      const last = i === hops.length - 1;
      const patch = { status: hop.to };
      if (hop.to === 'submitted' && !current.submitted_at) patch.submitted_at = new Date().toISOString();
      if (last) {
        patch.settled_at = new Date().toISOString();
        // A callback that names only its own reference for the row has still told us which collection it
        // means, so storing it is what lets the NEXT redelivery find this row by the same string. Written
        // only when there is one: `CollectionRepo.apply` sets any key it is given, and passing null here
        // would erase the reference the batch adapter put there.
        if (collectionRef && !current.collection_ref) patch.collection_ref = String(collectionRef);
        patch.failure_reason = to === 'failed' ? String(reason || '').slice(0, 120) : '';
        if (note) patch.note = String(note).slice(0, 300);
      }
      const moved = await this.collections.apply(tx, { collectionId: Number(current.id), from: hop.from, patch });
      if (!moved) return null;
      changes.push({ table: 'mandate_collection', id: Number(moved.id), from: hop.from, to: hop.to });
      current = moved;
    }

    const payload = {
      collection_id: Number(current.id), mandate_id: Number(current.mandate_id),
      bill_id: Number(current.bill_id), lease_id: Number(current.lease_id),
      provider: current.provider, action_date: Dates.of(current.action_date),
      amount_zar: current.amount_zar, from, result: to,
    };

    if (to === 'failed') {
      const statement = billRow && Bill.isPayable(billRow.status)
        ? await this.allocator.statementOf({ billRow, target: tx }) : null;
      await this.ledger.insertEvent(tx, {
        type: 'collection.failed',
        actor: String((lease && lease.resident_user_id) || ''),
        payload: { ...payload, reason: String(reason || ''), retryable: Collection.isRetryable(reason) },
      });

      // The consent itself is dead when the bank says so, and a mandate that stays `active` will schedule
      // another doomed debit next month. `#endMandate` is the same three writes the guest's own cancel does;
      // our row is already `failed`, so it is not among the `scheduled` attempts this stops.
      let mandateEnded = null;
      let endedRow = null;
      const deathKey = String(reason || '').toLowerCase().replace(/[^a-z]/g, '');
      const why = RentService.MANDATE_DEATH_REASONS[deathKey];
      if (why) {
        const mandateRow = await this.mandates.find({ mandateId: Number(current.mandate_id), target: tx });
        if (mandateRow && Mandate.isLive(mandateRow.status) && Mandate.machine.allows(String(mandateRow.status), 'cancelled')) {
          const ended = await this.#endMandate(tx, {
            row: mandateRow, from: String(mandateRow.status), why,
            note: `The bank refused the collection (${reason || 'no reason given'}), which ends the debit order.`,
            who, lease,
          });
          if (ended) {
            endedRow = ended.moved;
            mandateEnded = { mandate_id: Number(mandateRow.id), reason: why, collect_after: ended.collectTo };
            changes.push({ table: 'mandate', id: Number(mandateRow.id), from: String(mandateRow.status), to: 'cancelled' });
            for (const id of ended.cancelledIds) {
              changes.push({ table: 'mandate_collection', id, from: 'scheduled', to: 'cancelled' });
            }
          }
        }
      }

      const notices = [
        RentService.collectionFailureNotice(lease, {
          billRow,
          collectionRow: current,
          reason,
          balanceCents: statement ? statement.outstanding_cents : null,
        }),
        endedRow && lease ? RentService.cancelNotice(endedRow, lease, mandateEnded.reason) : null,
      ].filter(Boolean);
      return {
        collection: Collection.fromRow(current), from, to, bill_id: Number(current.bill_id),
        reason: String(reason || ''), failure_message: Collection.failureMessage(reason),
        retryable: Collection.isRetryable(reason), mandate_ended: mandateEnded, changes, notices,
      };
    }

    // ------------------------------------------------------------------ success
    //
    // Money that arrived at the bank is money the guest's bill has to show. The charge's `user_id` is the
    // guest whose account was pulled — the same person `payBill` would have charged at checkout.
    const cents = Money.centsOf(current.amount_zar);
    const payer = Number(lease && lease.resident_user_id);
    if (!Number.isFinite(payer) || payer <= 0) {
      // Data error rather than a design gap: `resident_user_id` is NOT NULL on a real lease. Throwing here
      // would roll the answer back and retry it forever, so the settlement is recorded and the missing
      // allocation is shouted about instead — staff has an outbox row and an error log to work from.
      await this.ledger.insertEvent(tx, {
        type: 'collection.succeeded',
        actor: '',
        payload: { ...payload, unsettled: 'lease has no resident to attribute the money to' },
      });
      if (this.logger) this.logger.error(`collection #${current.id} succeeded on lease ${current.lease_id} which has no guest — nothing was allocated`);
      return {
        collection: Collection.fromRow(current), from, to, changes, unsettled: 'no_resident_on_lease', notices: [],
      };
    }

    const created = await this.chargeSvc.create({
      userId: payer,
      kind: 'rent',
      amountCents: cents,
      listingId: Number(lease.listing_id) || null,
      meta: {
        bill_id: Number(current.bill_id), lease_id: Number(current.lease_id),
        collection_id: Number(current.id), via: 'debi_check',
      },
      actor: who,
      tx,
    });
    changes.push({ table: 'charge', id: Number(created.row.id), from: null, to: String(created.row.status) });

    // pending → auth → paid. The middle hop is not a gateway authorisation — a debit order has none — it is
    // the same intermediate a webhook delivery that missed the `auth` event walks through, so the machine
    // stays the only thing that decides what a charge may become. The receipt's `via: 'debi_check'` says
    // which rail produced the money, and the provider's own reference is stored as `gateway_ref`.
    let chargeRow = created.row;
    for (const hop of Charge.machine.path(String(created.row.status), 'paid')) {
      const moved = await this.charges.transition(tx, {
        chargeId: Number(created.row.id), from: hop.from, to: hop.to,
        gatewayRef: hop.to === 'paid' ? (current.collection_ref || current.batch_ref || null) : null,
      });
      if (!moved) return null;
      await this.ledger.insertHistory(tx, {
        table: 'charge', rowId: Number(moved.id), fromState: hop.from, toState: hop.to, actor: who,
      });
      // The only two targets `path(pending → paid)` produces, written as the two names rather than
      // `charge.${hop.to}`: that template would promise a `charge.refunded` this rail can never write, and
      // `test/outbox-types.test.js` reads the whitelist off exactly the literals at each call site.
      await this.ledger.insertEvent(tx, {
        type: hop.to === 'paid' ? 'charge.paid' : 'charge.authorized',
        actor: String(moved.user_id),
        payload: { ...this.chargeSvc.payloadOf(moved, { actor: who }), from: hop.from, via: 'debi_check' },
      });
      changes.push({ table: 'charge', id: Number(moved.id), from: hop.from, to: hop.to });
      chargeRow = moved;
    }

    // The allocation, the line statuses, the bill roll-up and the host's settlement notice: all of it is
    // `settleCharge`, the same function a card payment lands in, because the arithmetic must not have two
    // versions depending on which rail the money came down.
    const bill = await this.settleCharge(tx, { chargeRow, actor: who });
    if (bill && bill.bill_id) {
      changes.push({ table: 'bill', id: Number(bill.bill_id), from: bill.from, to: bill.to });
    }
    await this.ledger.insertEvent(tx, {
      type: 'collection.succeeded',
      actor: String(payer),
      payload: {
        ...payload, charge_id: Number(chargeRow.id),
        bill_from: bill && bill.from ? bill.from : null, bill_to: bill && bill.to ? bill.to : null,
        allocated_cents: bill && bill.allocated_cents ? bill.allocated_cents : 0,
      },
    });

    return {
      collection: Collection.fromRow(current), from, to,
      bill_id: Number(current.bill_id),
      charge_id: Number(chargeRow.id),
      allocated_cents: bill && bill.allocated_cents ? bill.allocated_cents : 0,
      bill_from: bill && bill.from ? bill.from : null,
      bill_to: bill && bill.to ? bill.to : null,
      ...(bill && bill.skipped ? { unsettled: bill.skipped } : {}),
      changes,
      notices: [
        RentService.collectionReceiptNotice(chargeRow, lease),
        bill && bill.notice ? bill.notice : null,
      ].filter(Boolean),
    };
  }

  // ------------------------------------------------------------------ the two ledgers

  /** What a guest owes: open bills across their stays, newest stay first, each with its statement. */
  async guestBills(residentUserId, { listingId = null, limit = 24 } = {}) {
    const bills = await this.bills.payableForResident({ residentUserId, listingId, limit });
    const out = [];
    for (const row of bills) {
      const statement = await this.allocator.statementOf({ billRow: row });
      if (statement.outstanding_cents <= 0 && statement.status !== 'open') continue;
      out.push({ ...statement, listing_id: row.listing_id === undefined ? null : Number(row.listing_id), as: 'resident' });
    }
    return out;
  }

  /**
   * What a host is owed, and what has arrived. The same statements, seen from the other side: `received`
   * is the money that has actually landed against their lines, not the money they asked for.
   *
   * `billLimit` exists because this feeds a page as well as a peer service: each statement is two queries,
   * and a host with twelve stays × twenty-four periods would otherwise cost five hundred reads before the
   * first byte of HTML. The totals are summed over the periods actually returned, so a caller that wants a
   * complete figure for a long stay asks for one lease with a bigger `billLimit` (or reads `showLease`).
   */
  async hostLedger(hostUserId, { status = null, limit = 40, billLimit = 24 } = {}) {
    const leases = await this.leases.forHost({ hostUserId, statuses: status ? [status] : [], limit });
    const out = [];
    for (const lease of leases) {
      const bills = await this.bills.forLease({ leaseId: Number(lease.id), limit: Math.min(Number(billLimit) || 24, 60) });
      let billed = 0;
      let received = 0;
      const statements = [];
      for (const bill of bills) {
        const statement = await this.allocator.statementOf({ billRow: bill });
        billed += statement.total_cents;
        received += statement.paid_cents;
        statements.push(statement);
      }
      out.push({
        lease: Lease.fromRow(lease),
        listing_id: Number(lease.listing_id),
        billed_zar: Money.decimal(billed),
        received_zar: Money.decimal(received),
        outstanding_zar: Money.decimal(Math.max(0, billed - received)),
        billed_cents: billed,
        received_cents: received,
        outstanding_cents: Math.max(0, billed - received),
        bills: statements,
      });
    }
    return out;
  }

  /**
   * The lease a guest is living under, with the mandate rail's state on it.
   *
   * Two mandate fields, and the difference between them is what a guest's page actually says:
   * `mandate` is the live consent — the one that can debit — and it is null the moment the debit order
   * ends. `last_mandate` is the newest row whatever its state, so a page can tell the difference between
   * "you have never set this up" and "it ran and then stopped, and you are paying by hand now". Without the
   * second the first looks identical to a guest whose host only ever switched the rail off.
   */
  async residentLease(residentUserId, { limit = 10 } = {}) {
    const rows = await this.leases.forResident({ residentUserId, limit });
    const out = [];
    for (const lease of rows) {
      const mandate = await this.mandates.liveForLease({ leaseId: Number(lease.id) });
      const last = mandate || await this.mandates.latestForLease({ leaseId: Number(lease.id) });
      out.push({
        ...Lease.fromRow(lease),
        mandate: mandate ? Mandate.fromRow(mandate) : null,
        last_mandate: last ? Mandate.fromRow(last) : null,
      });
    }
    return out;
  }

  /**
   * One stay, whole: the lease, every standing charge it has ever carried (including the stopped ones a
   * dispute is about), each period's statement oldest first, and the mandate on it. This is the read behind
   * the host's "what have I billed this guest" screen and the peer service's lease page.
   *
   * Sorted oldest-first here rather than left in the repository's newest-first order, because a caller that
   * reads `bills[0]` as "the current bill" is a caller that will be wrong on the first day of a period.
   */
  async showLease(leaseId, { viewer = null, billLimit = 24 } = {}) {
    const lease = await this.leases.find({ leaseId });
    if (!lease) throw HttpError.notFound('No such lease');
    const lines = await this.leases.lines({ leaseId, activeOnly: false });
    const bills = await this.bills.forLease({ leaseId, limit: billLimit });
    const ordered = [...bills].sort((a, b) => String(Dates.of(a.period_from)).localeCompare(String(Dates.of(b.period_from))));
    const statements = [];
    let billed = 0;
    let received = 0;
    for (const bill of ordered) {
      const statement = await this.allocator.statementOf({ billRow: bill });
      billed += statement.total_cents;
      received += statement.paid_cents;
      statements.push(statement);
    }
    const mandate = await this.mandates.liveForLease({ leaseId });
    return {
      lease: Lease.fromRow(lease),
      as: RentService.viewerRole(viewer, lease),
      lines: lines.map((line) => ({
        id: Number(line.id),
        kind: line.kind,
        label: line.label || Bill.labelFor(line.kind),
        amount_zar: Money.decimal(Money.centsOf(line.amount_zar)),
        every: line.every,
        from_date: Dates.of(line.from_date),
        to_date: line.to_date ? Dates.of(line.to_date) : null,
        active: !!line.active,
      })),
      bills: statements,
      mandate: mandate ? Mandate.fromRow(mandate) : null,
      billed_cents: billed,
      received_cents: received,
      outstanding_cents: Math.max(0, billed - received),
      billed_zar: Money.decimal(billed),
      received_zar: Money.decimal(received),
      outstanding_zar: Money.decimal(Math.max(0, billed - received)),
    };
  }

  /**
   * Called by the webhook when a `rent` charge settles. It writes the allocations, rolls the bill, and
   * emits the event the notice service turns into a receipt — all inside the delivery's own transaction.
   *
   * The host's `bill.paid` / `bill.partial` notice is the one thing this method builds but does not send.
   * It runs inside someone else's transaction, which may still roll back after it returns; announcing here
   * would email a host about money the gateway has not yet committed to. So it comes back on the result as
   * `notice`, and `WebhookService` sends it with the guest's own receipt once the delivery has committed.
   */
  async settleCharge(tx, { chargeRow, actor = 'webhook' }) {
    const receipt = Charge.receiptOfJson(chargeRow) || {};
    const billId = Number((receipt.meta || {}).bill_id) || 0;
    if (!billId) return { skipped: 'no_bill_on_charge', charge_id: Number(chargeRow.id) };
    const billRow = await this.bills.find({ billId, target: tx });
    if (!billRow) return { skipped: 'bill_missing', charge_id: Number(chargeRow.id), bill_id: billId };

    const settled = await this.allocator.settle(tx, { chargeRow, billRow, actor });
    if (settled.skipped) return settled;

    await this.ledger.insertEvent(tx, {
      type: settled.to === 'paid' ? 'bill.paid' : 'bill.partial',
      actor: String(chargeRow.user_id),
      payload: {
        bill_id: settled.bill_id, lease_id: settled.lease_id, charge_id: settled.charge_id,
        allocated_cents: settled.allocated_cents, lines: settled.lines,
        from: settled.from, to: settled.to,
      },
    });

    // The statement as the tables hold it now, in the same transaction the allocation just wrote — which is
    // what makes the figure in the host's email the figure on their ledger page later.
    const rolled = await this.bills.find({ billId: Number(settled.bill_id), target: tx });
    const lease = await this.leases.find({ leaseId: Number(settled.lease_id), target: tx });
    const statement = rolled ? await this.allocator.statementOf({ billRow: rolled, target: tx }) : null;
    settled.notice = RentService.settlementNotice(lease, statement, settled.allocated_cents);

    if (settled.to === 'paid') {
      const attempt = await this.collections.liveForBill({ billId: Number(settled.bill_id), target: tx });
      if (attempt && attempt.status === 'scheduled') {
        // It is paid, so the bank must not also take the money. Cancelling our own scheduled attempt is
        // the only reversal available: a collection already submitted cannot be recalled by us at all.
        const cancelled = await this.collections.apply(tx, {
          collectionId: Number(attempt.id), from: 'scheduled',
          patch: { status: 'cancelled', note: 'The bill was paid through checkout before the file went out.' },
        });
        if (cancelled) settled.cancelled_collection_id = Number(attempt.id);
      }
    }
    return settled;
  }
}

module.exports = { RentService };
