'use strict';
const { IdentityClient } = require('../core/IdentityClient');
const { Validators } = require('../core/Validators');
const { Logger } = require('../core/Logger');

/**
 * RentLedger — the host's rent page: what has been billed, what has arrived, what is still owed,
 * and which period is late (the brief's "amount paid, outstanding rent, transaction history,
 * payment status").
 *
 * Where the numbers come from matters more than how they are laid out. `services/payments` owns
 * `lease`, `bill`, `bill_item` and `payment_allocation`, and its
 * `GET /internal/rent/host/:user_id` hands back the very statement objects its own billing page
 * renders (through `PayClient.hostRent`). Outstanding is therefore one service's sum over
 * allocations — never a subtraction portal performs on money rows it has no grant on — so the host's
 * portal page and the guest's payments page cannot tell two different stories about the same month.
 *
 * What this file adds is only the words around the numbers: the unit's name (portal's own SQL,
 * scoped to this host) and the guest's name (identity over HTTP, CONTRACTS §1 — this service holds
 * no grant on the `account` schema). Both are decoration, so both degrade on their own: a listing
 * that has been deleted still shows as `Listing #9`, and an unreachable account service still shows
 * `User #12`. Neither can empty the page of the money, which is the part the host came for.
 */
class RentLedger {
  /**
   * A period is late once its due date has passed and it has not been settled. `void` and `paid`
   * are excluded by status, not by amount: a void bill carries its full total as "outstanding" in
   * the arithmetic, and a host would be told to chase a month they had already cancelled.
   */
  static LATE_STATUSES = ['draft', 'open', 'partial'];

  /** The lease states a host can filter by; `payments.lease.status` accepts exactly these. */
  static STATUSES = ['active', 'paused', 'ended', 'canceled'];

  /**
   * Why a stay did not open, written for the person who has to act on it. The keys are what
   * `PayClient.openLease` and `ApplicationService` answer with; anything unrecognised is printed as
   * itself rather than swallowed, because a peer's sentence is still better than a blank.
   */
  static problemWords(problem) {
    const WORDS = {
      no_rent_amount: 'the agreed rent amount is missing',
      no_move_in_date: 'the move-in date is missing',
      payments_unavailable: 'the billing service did not answer',
    };
    return WORDS[problem] || String(problem || 'the billing service did not answer');
  }

  constructor({ pay, listings, identity, config = null }) {
    this.pay = pay;
    this.listings = listings;
    this.identity = identity;
    // Where a host sees the money that has actually landed in their account — payouts and plan
    // invoices live on the billing site, and this service never shows a link to a page it has not
    // been given the origin of.
    this.billingUrl = String((config && config.urls && config.urls.payWeb) || '').replace(/\/+$/, '');
  }

  /** Today, as the calendar day a due date is compared against. Overridable, like AvailabilityService's. */
  static today() {
    return Validators.dateOnly(new Date());
  }

  /**
   * @param {string|number} hostUserId
   * @param {{status?: string|null, limit?: number}} filters
   * @returns {Promise<{available: boolean, problem: string|null, problem_words: string|null,
   *                    stays: object[], totals: object, billing_url: string, today: string}>}
   */
  async forHost(hostUserId, { status = null, limit = 40 } = {}) {
    const today = RentLedger.today();
    const answer = await this.pay.hostRent(hostUserId, { status, limit });
    if (!answer.ok) {
      // The rail is unreachable: the page says so and shows no figures at all. A host reading an
      // empty list would conclude nobody owes them anything.
      Logger.warn(`rent ledger unread for host ${hostUserId}: ${answer.problem || 'payments unavailable'}`);
      return {
        available: false,
        problem: answer.problem || 'payments_unavailable',
        problem_words: RentLedger.problemWords(answer.problem),
        stays: [],
        totals: RentLedger.totalsOf([]),
        billing_url: this.billingUrl,
        today,
      };
    }

    const labels = await this.#labels(hostUserId, answer.leases.map((row) => (row.lease || {}).listing_id ?? row.listing_id));
    const names = await this.#names(answer.leases.map((row) => (row.lease || {}).resident_user_id));
    const stays = answer.leases.map((row) => RentLedger.stayOf(row, labels, names, today));
    return {
      available: true,
      problem: null,
      problem_words: null,
      stays,
      totals: RentLedger.totalsOf(stays),
      billing_url: this.billingUrl,
      today,
    };
  }

  /** Titles and cities for the units on this page, in one read that cannot fail the page. */
  async #labels(hostUserId, ids) {
    if (!this.listings) return new Map();
    const list = (ids || []).filter((id) => id !== null && id !== undefined && id !== '');
    if (!list.length) return new Map();
    try {
      return await this.listings.labelsFor(hostUserId, list);
    } catch (err) {
      Logger.warn(`rent ledger listing labels for host ${hostUserId}: ${err.message}`);
      return new Map();
    }
  }

  /** Guest names from the identity API, in one batch that cannot fail the page. */
  async #names(userIds) {
    if (!this.identity) return new Map();
    // An empty list still costs a repository or HTTP call, and the answer is always an empty Map.
    const list = (userIds || []).filter((id) => id !== null && id !== undefined && id !== '');
    if (!list.length) return new Map();
    try {
      return await this.identity.users(list);
    } catch (err) {
      Logger.warn(`rent ledger guest names: ${err.message}`);
      return new Map();
    }
  }

  /**
   * One stay, in the shape the page reads. Pure, so the arithmetic and the late-a-month rule are
   * testable without a database or an HTTP peer (test/rent-ledger.test.js).
   */
  static stayOf(row, labels, names, today) {
    const lease = row.lease || {};
    const listingId = String(row.listing_id ?? lease.listing_id ?? '');
    const label = labels && labels.get ? labels.get(listingId) : null;
    const resident = Number(lease.resident_user_id);
    const residentId = Number.isInteger(resident) && resident > 0 ? resident : null;
    const periods = (row.bills || []).map((bill) => RentLedger.periodOf(bill, today));
    const late = periods.filter((period) => period.overdue);
    const unpaid = periods.filter((period) => period.outstanding_cents > 0 && !period.void);
    const nextDue = unpaid.length
      ? unpaid.map((period) => period.due_date).sort()[0]
      : null;
    return {
      lease_id: lease.id === undefined ? null : Number(lease.id),
      listing_id: listingId,
      listing_title: label ? label.title : `Listing #${listingId || '?'}`,
      listing_city: label ? label.city : '',
      listing_named: !!label,
      resident_user_id: residentId,
      // An id that is missing, blank or zero is a data problem, not a name: `User #0` on a rent page
      // is the kind of thing a host screenshots and asks support about. (Number(null) is 0, and 0 is
      // finite, which is why this is a positive-integer test rather than a Number.isFinite one.)
      guest_name: residentId
        ? IdentityClient.displayName(names && names.get ? names.get(String(residentId)) : null, residentId)
        : 'Guest',
      status: lease.status || '',
      collect: lease.collect || 'manual',
      period: lease.period || 'month',
      base_rent_zar: Number(lease.base_rent_zar) || 0,
      billing_day: Number(lease.billing_day) || 1,
      start_date: lease.start_date || null,
      end_date: lease.end_date || null,
      negotiation_id: lease.negotiation_id === undefined ? null : lease.negotiation_id,
      billed_cents: Number(row.billed_cents) || 0,
      received_cents: Number(row.received_cents) || 0,
      outstanding_cents: Number(row.outstanding_cents) || 0,
      periods,
      open_periods: unpaid.length,
      overdue_periods: late.length,
      overdue_cents: late.reduce((sum, period) => sum + period.outstanding_cents, 0),
      next_due: nextDue,
    };
  }

  /**
   * One period's statement, with the one judgement the page cannot derive for itself: is this late?
   * Everything else is passed through as payments sent it, so a line label, a part-payment or a void
   * bill reads exactly the way the guest's own billing page reads it.
   */
  static periodOf(bill, today) {
    const outstandingCents = Number(bill.outstanding_cents) || 0;
    const isVoid = bill.status === 'void';
    const dueDate = String(bill.due_date || '');
    return {
      ...bill,
      outstanding_cents: outstandingCents,
      // The page counts a period's lines. payments always sends the array today, but a statement
      // whose shape drifted would otherwise turn the host's rent page into a 500 — and the money,
      // not the label, is the reason the missing array should not be allowed to hide it.
      lines: Array.isArray(bill.lines) ? bill.lines : [],
      void: isVoid,
      overdue: outstandingCents > 0 && !isVoid
        && RentLedger.LATE_STATUSES.includes(String(bill.status))
        && dueDate !== '' && dueDate < today,
    };
  }

  /** The four numbers across the top of the page, summed over the stays actually on it. */
  static totalsOf(stays) {
    const list = stays || [];
    const cents = (key) => list.reduce((sum, stay) => sum + (Number(stay[key]) || 0), 0);
    return {
      stays: list.length,
      owing_stays: list.filter((stay) => stay.outstanding_cents > 0).length,
      billed_cents: cents('billed_cents'),
      received_cents: cents('received_cents'),
      outstanding_cents: cents('outstanding_cents'),
      overdue_cents: cents('overdue_cents'),
      overdue_periods: list.reduce((sum, stay) => sum + (Number(stay.overdue_periods) || 0), 0),
    };
  }
}

module.exports = { RentLedger };
