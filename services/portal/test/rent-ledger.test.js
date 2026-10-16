'use strict';

/**
 * R4 — the host's rent ledger (the brief's "landlord can see amount paid, outstanding rent,
 * transaction history, payment status"), proven without a database or an HTTP peer.
 *
 * Every figure on that page comes from `services/payments`, which owns `lease`, `bill`, `bill_item`
 * and `payment_allocation`. What portal adds is only three judgements, and all three are the kind
 * that are wrong in ways a live check would not notice for weeks:
 *
 *   • **late** — a period whose due date has passed and that has not been settled. The rule is
 *     written on status, not on amount, because a `void` bill carries its whole total as
 *     "outstanding" in the arithmetic: a host told to chase a month they cancelled would phone
 *     support about a guest who pays on time.
 *   • **totals** — summed over the stays actually on the page, so the headline can never disagree
 *     with the cards under it.
 *   • **degradation** — a stay whose listing was deleted, or whose guest cannot be named, keeps its
 *     money and loses only its label. An unreachable billing service loses the money and says so,
 *     because an empty list reads as "nobody owes you anything".
 *
 * The portal convention holds here: no Postgres, fakes answer the way the real clients do, and
 * `Logger` is silenced because this file makes the machine warn a lot on purpose.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { RentLedger } = require('../src/services/RentLedger');
const { Logger } = require('../src/core/Logger');

const REAL_LOG = { info: Logger.info, warn: Logger.warn, debug: Logger.debug };
test.before(() => { Logger.info = () => {}; Logger.warn = () => {}; Logger.debug = () => {}; });
test.after(() => { Object.assign(Logger, REAL_LOG); });

const TODAY = '2026-10-15';

/**
 * One period, in the exact shape `AllocationService.statementOf()` answers with (via
 * `RentService.hostLedger` → `GET /internal/rent/host/:id` → `PayClient.hostRent`). Only the keys
 * the ledger reads are filled in; `lines` is passed through untouched, because the page renders it.
 */
const statement = (over = {}) => ({
  bill_id: 500,
  lease_id: 40,
  period_from: '2026-10-01',
  period_to: '2026-10-31',
  due_date: '2026-10-01',
  status: 'open',
  issued_at: '2026-10-01T06:00:00Z',
  closed_at: null,
  note: '',
  total_zar: 6500,
  paid_zar: 0,
  outstanding_zar: 6500,
  total_cents: 650000,
  paid_cents: 0,
  outstanding_cents: 650000,
  payable: true,
  lines: [
    {
      id: 900, kind: 'rent', label: 'Rent', amount_zar: 6500, paid_zar: 0,
      outstanding_zar: 6500, status: 'open', from_line_id: null,
    },
  ],
  can_move_to: ['partial', 'paid', 'void'],
  ...over,
});

/** One stay, in the shape `RentService.hostLedger` answers with. */
const leaseRow = (over = {}) => ({
  lease: {
    id: 40, listing_id: 9, resident_user_id: 4, host_user_id: 3, negotiation_id: null,
    base_rent_zar: 6500, period: 'month', billing_day: 1, start_date: '2026-09-01',
    end_date: null, collect: 'manual', status: 'active',
  },
  listing_id: 9,
  billed_zar: 6500,
  received_zar: 0,
  outstanding_zar: 6500,
  billed_cents: 650000,
  received_cents: 0,
  outstanding_cents: 650000,
  bills: [statement()],
  ...over,
});

const labels = (entries) => new Map(entries);
const names = (entries) => new Map(entries);

// ---- what is late -------------------------------------------------------------------------------

test('a period past its due date and unpaid is late', () => {
  const period = RentLedger.periodOf(statement(), TODAY);
  assert.equal(period.overdue, true);
});

test('the due date itself is not late yet', () => {
  // A guest paying on the 1st at 20:00 must not see their rent called overdue at 06:00, and the
  // string compare is calendar-day based (`due_date < today`).
  const period = RentLedger.periodOf(statement({ due_date: TODAY }), TODAY);
  assert.equal(period.overdue, false);
});

test('a settled period is not late, and neither is one with nothing left to pay', () => {
  assert.equal(RentLedger.periodOf(
    statement({ status: 'paid', outstanding_cents: 0, paid_cents: 650000 }), TODAY,
  ).overdue, false);
  // `partial` with a zero balance is a data oddity, not a debt: nothing to chase, so nothing late.
  assert.equal(RentLedger.periodOf(statement({ status: 'partial', outstanding_cents: 0 }), TODAY).overdue, false);
});

test('a cancelled period is never chased, even though its total still reads as outstanding', () => {
  const period = RentLedger.periodOf(statement({ status: 'void', outstanding_cents: 650000 }), TODAY);
  assert.equal(period.void, true);
  assert.equal(period.overdue, false, 'a host must not be told to collect a month they cancelled');
});

test('a draft or open period that has no due date is not late', () => {
  assert.equal(RentLedger.periodOf(statement({ due_date: null }), TODAY).overdue, false);
  assert.equal(RentLedger.periodOf(statement({ due_date: '' }), TODAY).overdue, false);
});

test('the three billable statuses are the ones that can be late', () => {
  for (const status of ['draft', 'open', 'partial']) {
    assert.equal(RentLedger.periodOf(statement({ status }), TODAY).overdue, true, status);
  }
  for (const status of ['paid', 'void']) {
    assert.equal(RentLedger.periodOf(statement({ status }), TODAY).overdue, false, status);
  }
});

test('a period whose lines payments did not send still renders, as zero lines', () => {
  // Not a shape that exists today. It is here because the page counts `lines`, and a statement that
  // arrived without the array would otherwise turn the host's whole rent page into a 500.
  const period = RentLedger.periodOf(statement({ lines: undefined }), TODAY);
  assert.deepEqual(period.lines, []);
  assert.equal(period.outstanding_cents, 650000, 'the money survives a missing label');
});

// ---- one stay ----------------------------------------------------------------------------------

test('a stay reports its open and late periods, its next due date and its three sums', () => {
  const stay = RentLedger.stayOf(leaseRow({
    bills: [
      statement({ bill_id: 1, due_date: '2026-09-01', status: 'partial', paid_cents: 500000, outstanding_cents: 150000 }),
      statement({ bill_id: 2, due_date: '2026-10-01', outstanding_cents: 650000 }),
      statement({ bill_id: 3, period_from: '2026-11-01', period_to: '2026-11-30', due_date: '2026-11-01', status: 'draft' }),
    ],
  }), labels([['9', { title: 'Flat 3', city: 'Cape Town' }]]), names([['4', { full_name: 'Naledi Dlamini' }]]), TODAY);

  assert.equal(stay.guest_name, 'Naledi Dlamini');
  assert.equal(stay.listing_title, 'Flat 3');
  assert.equal(stay.listing_city, 'Cape Town');
  assert.equal(stay.listing_named, true);
  assert.equal(stay.periods.length, 3);
  assert.equal(stay.open_periods, 3, 'the September part-payment is still open');
  assert.equal(stay.overdue_periods, 2, 'September and October are past due; November is not');
  assert.equal(stay.overdue_cents, 150000 + 650000);
  assert.equal(stay.next_due, '2026-09-01', 'the oldest unpaid due date, not the newest bill');
  assert.equal(stay.billed_cents, 650000);
  assert.equal(stay.outstanding_cents, 650000, 'the stay-level sums are payments\', not the periods re-added');
});

test('a fully paid stay has no next due date and nothing late', () => {
  const stay = RentLedger.stayOf(leaseRow({
    outstanding_cents: 0,
    bills: [statement({ status: 'paid', paid_cents: 650000, outstanding_cents: 0 })],
  }), new Map(), new Map(), TODAY);
  assert.equal(stay.next_due, null);
  assert.equal(stay.overdue_periods, 0);
  assert.equal(stay.open_periods, 0);
});

test('a cancelled month is not counted as open or next-due either', () => {
  const stay = RentLedger.stayOf(leaseRow({
    bills: [statement({ status: 'void', due_date: '2026-09-01' })],
  }), new Map(), new Map(), TODAY);
  assert.equal(stay.open_periods, 0);
  assert.equal(stay.next_due, null);
});

test('a stay with no periods says so instead of dividing by nothing', () => {
  const stay = RentLedger.stayOf(leaseRow({ bills: [] }), new Map(), new Map(), TODAY);
  assert.deepEqual(stay.periods, []);
  assert.equal(stay.next_due, null);
  assert.equal(stay.overdue_periods, 0);
});

test('a missing listing shows as the id it is, and keeps its money', () => {
  // Listing deleted, or never on this host's account: the stay is still a stay, and R 6 500 still owed.
  const stay = RentLedger.stayOf(leaseRow(), new Map(), names([['4', { full_name: 'Naledi Dlamini' }]]), TODAY);
  assert.equal(stay.listing_named, false);
  assert.equal(stay.listing_title, 'Listing #9');
  assert.equal(stay.listing_city, '');
  assert.equal(stay.outstanding_cents, 650000);
});

test('an unreachable account service still names the stay as a person, not a blank', () => {
  const stay = RentLedger.stayOf(leaseRow(), labels([['9', { title: 'Flat 3', city: 'Cape Town' }]]), new Map(), TODAY);
  assert.equal(stay.guest_name, 'User #4');
  assert.equal(stay.listing_title, 'Flat 3');
});

test('a stay with no resident id reads as “Guest”, never as “User #NaN”', () => {
  const stay = RentLedger.stayOf(leaseRow({ lease: { id: 40, listing_id: 9, resident_user_id: null, status: 'active' } }),
    new Map(), new Map(), TODAY);
  assert.equal(stay.guest_name, 'Guest');
  assert.equal(stay.resident_user_id, null);
});

test('a lease row missing every field still becomes a stay with the money on it', () => {
  const stay = RentLedger.stayOf({ listing_id: 9, billed_cents: 100, received_cents: 0, outstanding_cents: 100, bills: [] },
    new Map(), new Map(), TODAY);
  assert.equal(stay.lease_id, null);
  assert.equal(stay.status, '');
  assert.equal(stay.collect, 'manual', 'the absence of a mandate is self-service, not a mystery');
  assert.equal(stay.period, 'month');
  assert.equal(stay.base_rent_zar, 0);
  assert.equal(stay.outstanding_cents, 100);
});

// ---- the four numbers across the top -------------------------------------------------------------

test('the totals are the sum of the stays on the page', () => {
  const stays = [
    RentLedger.stayOf(leaseRow({ outstanding_cents: 650000 }), new Map(), new Map(), TODAY),
    RentLedger.stayOf(leaseRow({
      lease: { id: 41, listing_id: 10, resident_user_id: 5, status: 'active' },
      billed_cents: 400000, received_cents: 400000, outstanding_cents: 0,
      bills: [statement({ status: 'paid', paid_cents: 400000, outstanding_cents: 0 })],
    }), new Map(), new Map(), TODAY),
  ];
  const totals = RentLedger.totalsOf(stays);
  assert.equal(totals.stays, 2);
  assert.equal(totals.owing_stays, 1, 'one of the two is settled');
  assert.equal(totals.billed_cents, 1050000);
  assert.equal(totals.received_cents, 400000);
  assert.equal(totals.outstanding_cents, 650000);
  assert.equal(totals.overdue_cents, 650000);
  assert.equal(totals.overdue_periods, 1);
});

test('no stays is zero of everything, not undefined', () => {
  assert.deepEqual(RentLedger.totalsOf([]), {
    stays: 0, owing_stays: 0, billed_cents: 0, received_cents: 0,
    outstanding_cents: 0, overdue_cents: 0, overdue_periods: 0,
  });
  assert.equal(RentLedger.totalsOf(undefined).stays, 0);
});

test('the filter list is the lease states payments accepts', () => {
  assert.deepEqual(RentLedger.STATUSES, ['active', 'paused', 'ended', 'canceled']);
});

test('a refusal says what it means in the host’s words', () => {
  assert.equal(RentLedger.problemWords('no_rent_amount'), 'the agreed rent amount is missing');
  assert.equal(RentLedger.problemWords('no_move_in_date'), 'the move-in date is missing');
  assert.equal(RentLedger.problemWords('payments_unavailable'), 'the billing service did not answer');
  // An unrecognised sentence from the peer is printed as itself rather than swallowed: the host gets
  // a reason, and support gets the one payments actually wrote.
  assert.equal(RentLedger.problemWords('payments replied 500'), 'payments replied 500');
  assert.equal(RentLedger.problemWords(null), 'the billing service did not answer');
});

// ---- the read, with its two peers ---------------------------------------------------------------

/** A `PayClient` stand-in that answers the way the real one does: a shape, never a throw. */
function pay(leases, ok = true, problem = null) {
  const calls = [];
  return {
    calls,
    hostRent: async (hostUserId, filters = {}) => {
      calls.push({ host: String(hostUserId), ...filters });
      return ok ? { ok: true, leases, problem: null } : { ok: false, leases: [], problem };
    },
  };
}

function world(leases, opts = {}) {
  const listingCalls = [];
  const identityCalls = [];
  const payPeer = pay(leases, opts.ok, opts.problem);
  const ledger = new RentLedger({
    pay: payPeer,
    listings: {
      labelsFor: async (host, ids) => {
        listingCalls.push({ host: String(host), ids });
        if (opts.labelsThrow) throw new Error('listing read died');
        return opts.labels || new Map([['9', { title: 'Flat 3', city: 'Cape Town' }]]);
      },
    },
    identity: {
      users: async (ids) => {
        identityCalls.push(ids);
        if (opts.namesThrow) throw new Error('account service down');
        return opts.names || new Map([['4', { full_name: 'Naledi Dlamini' }]]);
      },
    },
    config: { urls: { payWeb: 'http://pay.accofinder.localhost/' } },
  });
  return { ledger, payPeer, listingCalls, identityCalls };
}

test('the host’s page is built from payments’ stays, with labels and names attached', async () => {
  const w = world([leaseRow()]);
  const out = await w.ledger.forHost('3', { status: null, limit: 40 });

  assert.equal(out.available, true);
  assert.equal(out.problem, null);
  assert.equal(out.stays.length, 1);
  assert.equal(out.stays[0].guest_name, 'Naledi Dlamini');
  assert.equal(out.stays[0].listing_title, 'Flat 3');
  assert.equal(out.totals.stays, 1);
  assert.equal(out.totals.outstanding_cents, 650000);
  assert.equal(out.billing_url, 'http://pay.accofinder.localhost', 'the trailing slash is trimmed once');
  assert.equal(out.today, RentLedger.today());
  assert.deepEqual(w.payPeer.calls[0], { host: '3', status: null, limit: 40 });
  assert.deepEqual(w.listingCalls[0].ids, [9], 'one label read for the whole page');
});

test('an unreachable billing service shows no figures and says why', async () => {
  const w = world([], { ok: false, problem: 'payments replied 500' });
  const out = await w.ledger.forHost('3', {});
  assert.equal(out.available, false);
  assert.deepEqual(out.stays, [], 'a failed read is never an empty ledger');
  assert.equal(out.totals.stays, 0);
  assert.equal(out.totals.outstanding_cents, 0);
  assert.equal(out.problem, 'payments replied 500');
  assert.equal(out.problem_words, 'payments replied 500');
});

test('a refused problem with no word gets one', async () => {
  const w = world([], { ok: false, problem: null });
  const out = await w.ledger.forHost('3', {});
  assert.equal(out.problem, 'payments_unavailable');
  assert.equal(out.problem_words, 'the billing service did not answer');
});

test('a stay whose listing read died keeps its money and loses its name', async () => {
  const w = world([leaseRow()], { labelsThrow: true });
  const out = await w.ledger.forHost('3', {});
  assert.equal(out.available, true);
  assert.equal(out.stays[0].listing_title, 'Listing #9');
  assert.equal(out.stays[0].outstanding_cents, 650000);
});

test('a stay whose account service died keeps its money and names a stranger', async () => {
  const w = world([leaseRow()], { namesThrow: true });
  const out = await w.ledger.forHost('3', {});
  assert.equal(out.available, true);
  assert.equal(out.stays[0].guest_name, 'User #4');
});

test('a page with no stays asks for neither labels nor names', async () => {
  const w = world([]);
  const out = await w.ledger.forHost('3', {});
  assert.equal(out.stays.length, 0);
  assert.equal(out.available, true, 'an empty ledger is a real answer, unlike a failed read');
  assert.equal(w.listingCalls.length, 0, 'no ids, so no query');
  assert.equal(w.identityCalls.length, 0);
});

test('the status filter and the limit travel to the billing service unchanged', async () => {
  const w = world([]);
  await w.ledger.forHost('3', { status: 'paused', limit: 7 });
  assert.deepEqual(w.payPeer.calls[0], { host: '3', status: 'paused', limit: 7 });
});

test('without a billing configuration the page offers no payout link', async () => {
  const ledger = new RentLedger({
    pay: pay([]),
    listings: { labelsFor: async () => new Map() },
    identity: { users: async () => new Map() },
    config: {},
  });
  const out = await ledger.forHost('3', {});
  assert.equal(out.billing_url, '');
});
