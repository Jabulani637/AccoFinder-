'use strict';

/**
 * What the obligation rail says out loud (§54).
 *
 * Four facts come out of `RentService`, and each one belongs to a different person:
 *
 *   • `bill.issued` — the guest has been handed an obligation, so the GUEST is told (the send is
 *     attributed to the host, who owns the billing relationship, but a landlord who lets a flat has no
 *     business receiving a copy of somebody else's bill);
 *   • `mandate.granted` / `mandate.cancelled` — the guest's own consent at their own bank, to the guest,
 *     and only when the state actually moved: a provider that redelivers its grant three times gets one
 *     email, and a guest who pressed a slow button twice does not get a second "it is cancelled";
 *   • `bill.paid` / `bill.partial` — money arriving is the HOST's news, and it is the one notice this rail
 *     builds but does not send. `settleCharge` runs inside the webhook's transaction, so the descriptor
 *     comes back on the result and `WebhookService` announces it after that transaction commits. A notice
 *     about a rolled-back settlement is a host believing they have been paid.
 *
 * As every test in this service: no Postgres, no HTTP. The builders are pure, the emission is proved
 * against in-memory repository stand-ins, and notify's catalog is read out of `services/notify` as TEXT —
 * the house rule for cross-service facts (no service requires another's code; §53's scanner is the shape).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { Mandate } = require('../src/models/Mandate');
const { Money } = require('../src/core/Money');
const { RentService } = require('../src/services/RentService');
const { WebhookService } = require('../src/services/WebhookService');

const TEMPLATES_FILE = path.join(__dirname, '..', '..', 'notify', 'src', 'models', 'Templates.js');

/** notify's catalogued kind names, read as text (the same scan `money-notice-kinds.test.js` uses). */
const CATALOG_KEYS = (() => {
  const source = fs.readFileSync(TEMPLATES_FILE, 'utf8');
  const start = source.indexOf('static CATALOG = {');
  assert.notEqual(start, -1, 'notify has no CATALOG to read — the engine changed shape');
  return [...new Set(
    [...source.slice(start).matchAll(/^\s+'?([a-z][a-z0-9_.]*)'?\s*:\s*\{/gm)].map((m) => m[1])
  )];
})();

/** Let the deferred announce run: it is a microtask chain, and `setImmediate` lands after all of them. */
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** The stand-in for "we are inside somebody else's transaction" — what `settleCharge` is handed. */
const txOf = () => ({ tx: true });

/**
 * The figures below come from `Money.format`, never typed out, because en-ZA groups thousands with a
 * NON-BREAKING space (U+00A0): a typed 'R 6 200,00' looks identical on screen and fails the comparison.
 * The formatter owns the separator, so the formatter is what a test asks. (notify's `money()` matches
 * `/^R[\s\d]/`, and `\s` covers U+00A0, so a formatted amount passes through without a second 'R ' —
 * which `services/notify/test/money-notices.test.js` pins from its side.)
 */
const RENT = Money.format(620000);
const PART = Money.format(200000);
const OWED = Money.format(420000);

// ------------------------------------------------------------------ fixtures

const leaseRow = (over = {}) => ({
  id: 3,
  listing_id: 7,
  resident_user_id: 12,
  host_user_id: 8,
  base_rent_zar: '6200.00',
  period: 'month',
  billing_day: 1,
  start_date: '2026-10-01',
  end_date: null,
  collect: 'manual',
  status: 'active',
  ...over,
});

const billRow = (over = {}) => ({
  id: 41,
  lease_id: 3,
  period_from: '2026-10-01',
  period_to: '2026-10-31',
  due_date: '2026-10-01',
  status: 'open',
  note: '',
  ...over,
});

const mandateRow = (over = {}) => ({
  id: 5, lease_id: 3, user_id: 12, provider: 'stub', mandate_ref: 'DBO-4471',
  contract_ref: 'ACFM3', authorised_amount_zar: '6200.00', frequency: 'monthly',
  status: 'authenticating', authentication_url: null, provider_consent_ref: 'consent_5',
  cancel_reason: '', cancelled_at: null, ...over,
});

const paidStatement = {
  status: 'paid', period_from: '2026-10-01', period_to: '2026-10-31',
  total_cents: 620000, paid_cents: 620000, outstanding_cents: 0, lines: [],
};

const rentCharge = { id: 71, user_id: 12, kind: 'rent', amount_zar: '6200.00', receipt: { meta: { bill_id: 41 } } };

// ------------------------------------------------------------------ the period label

test('a bill names the days it actually covers rather than the month it mostly falls in', () => {
  // The shapes a lease can produce, and the one that used to be a lie: a monthly stay that bills on the 5th
  // is not "October 2026", it is 5 October to 4 November, and a guest charged for 26 days on a bill labelled
  // as a whole month will work that out and will not be happy about it.
  assert.equal(RentService.periodLabel('2026-10-01', '2026-10-31'), 'October 2026');
  assert.equal(RentService.periodLabel('2026-02-01', '2026-02-28'), 'February 2026', 'a short month still fills it');
  assert.equal(RentService.periodLabel('2026-10-05', '2026-11-04'), '5 October – 4 November 2026');
  assert.equal(RentService.periodLabel('2026-10-01', '2026-10-07'), '1–7 October 2026', 'weekly, same month');
  assert.equal(RentService.periodLabel('2026-12-28', '2027-01-03'), '28 December 2026 – 3 January 2027');
  assert.equal(RentService.periodLabel('2026-10-05', null), 'October 2026', 'no end given reads as the month');
  assert.equal(RentService.periodLabel(null, '2026-10-31'), '', 'and no start says nothing rather than guessing');
});

test('the label is built from the ISO text, so a DATE cannot move it a day', () => {
  // The `core/Dates.js` rule in one assertion: a Date read in +02:00 is the previous evening in UTC, and
  // every bill in the country would say "September 2026" for October's rent.
  assert.equal(RentService.periodLabel(new Date('2026-10-01T00:00:00'), new Date('2026-10-31T00:00:00')), 'October 2026');
});

// ------------------------------------------------------------------ the four builders

test('a new bill goes to the guest who owes it, with the host as the owner of the send', () => {
  const notice = RentService.billNotice(leaseRow(), billRow(), 620000);
  assert.equal(notice.kind, 'bill.issued');
  assert.equal(notice.recipientUserId, 12);
  assert.equal(notice.ownerUserId, 8);
  assert.equal(notice.link, '/');
  assert.deepEqual(notice.vars, { period: 'October 2026', amount: RENT, due_date: '2026-10-01' });
  assert.equal(notice.title, undefined, "the copy is notify's, not ours (§53)");
  assert.equal(notice.body, undefined);
});

test('a bill of nothing is not an obligation, so it says nothing', () => {
  // The pass still writes the row — a host ledger with a missing month reads as a gap — but nobody gets an
  // email about a R 0,00 bill, and a monthly one of those is why people switch notifications off.
  assert.equal(RentService.billNotice(leaseRow(), billRow(), 0), null);
  assert.equal(RentService.billNotice(leaseRow(), billRow(), null), null);
  assert.equal(RentService.billNotice(leaseRow({ resident_user_id: null }), billRow(), 620000), null);
});

test('a granted debit order tells the guest the amount and the day — and never a day it will not keep', () => {
  const granted = RentService.grantNotice(mandateRow({ status: 'active' }), leaseRow());
  assert.equal(granted.kind, 'mandate.granted');
  assert.equal(granted.recipientUserId, 12);
  assert.deepEqual(granted.vars, { amount: RENT, day: '1', reference: 'DBO-4471' });

  // The catalog writes "on day {day} of each month". For a weekly lease that sentence promises a monthly
  // collection that will never happen, so the day is left out and the notice keeps its truth.
  const weekly = RentService.grantNotice(mandateRow({ frequency: 'weekly' }), leaseRow({ period: 'week', billing_day: 3 }));
  assert.equal(weekly.vars.day, '');
  assert.equal(weekly.vars.amount, RENT);

  // The contract reference is what the guest sees on their bank statement, so it is the fallback rather
  // than an empty "Mandate reference ." when the provider has not handed over its own number yet.
  assert.equal(RentService.grantNotice(mandateRow({ mandate_ref: null }), leaseRow()).vars.reference, 'ACFM3');
});

test('a cancelled debit order says who stopped it, in the guest\'s words', () => {
  // `Mandate.reasonLabel` is the one place that knows the difference between the five slugs, and this is the
  // notice that has to show it: "at_bank" and "declined" read the same to a guest and mean very different
  // things to their bank.
  for (const reason of Mandate.CANCEL_REASONS) {
    const notice = RentService.cancelNotice(mandateRow({ status: 'cancelled' }), leaseRow(), reason);
    assert.equal(notice.kind, 'mandate.cancelled');
    assert.equal(notice.recipientUserId, 12);
    assert.equal(notice.vars.by, Mandate.reasonLabel(reason));
    assert.ok(notice.vars.by.length > 3, `${reason} has to read as a clause, not a slug`);
    assert.doesNotMatch(notice.vars.by, /_/, `${reason} must not arrive as a slug`);
  }
  assert.equal(RentService.cancelNotice(mandateRow(), leaseRow(), 'at_bank').vars.by, 'you stopped it at your bank');
});

test('money arriving is the host\'s news, and the figure is the statement\'s own', () => {
  const statement = {
    status: 'partial', period_from: '2026-10-01', period_to: '2026-10-31', outstanding_cents: 420000,
  };
  const partial = RentService.settlementNotice(leaseRow(), statement, 200000);
  assert.equal(partial.kind, 'bill.partial');
  assert.equal(partial.recipientUserId, 8, 'the host, not the guest who paid');
  assert.deepEqual(partial.vars, { amount: PART, period: 'October 2026', balance: OWED });

  const paid = RentService.settlementNotice(leaseRow(), { ...statement, status: 'paid', outstanding_cents: 0 }, 620000);
  assert.equal(paid.kind, 'bill.paid');
  assert.equal(paid.vars.balance, '', 'a settled bill does not report a balance of R 0,00');

  // Nothing landed, so there is nothing to tell: an allocation of zero is a skipped settlement, and a host
  // notified that "R 0,00 settled the bill" is a host who stops reading them.
  assert.equal(RentService.settlementNotice(leaseRow(), statement, 0), null);
  assert.equal(RentService.settlementNotice(leaseRow({ host_user_id: null }), statement, 200000), null);
  assert.equal(RentService.settlementNotice(leaseRow(), null, 200000), null);
});

test('none of the four sends a listing title, because payments cannot see one', () => {
  // CONTRACTS §1: this service does not read another service's schema, so `listings.title` is not available
  // to put in a notice. The catalog's copy degrades to naming the period instead — which is why the
  // conditional is written the way it is rather than the sentence assuming a title always arrives.
  const notices = [
    RentService.billNotice(leaseRow(), billRow(), 620000),
    RentService.grantNotice(mandateRow({ status: 'active' }), leaseRow()),
    RentService.cancelNotice(mandateRow(), leaseRow(), 'by_guest'),
    RentService.settlementNotice(leaseRow(), paidStatement, 620000),
  ];
  for (const notice of notices) {
    assert.ok(notice, 'a notice a real lease can produce');
    assert.equal('listing_title' in notice.vars, false, `${notice.kind} must not send a title we cannot see`);
    assert.equal('title' in notice, false);
    assert.equal('body' in notice, false);
    assert.ok(CATALOG_KEYS.includes(notice.kind), `${notice.kind} is not catalogued in notify`);
    assert.equal(notice.link, '/', 'every rent-rail notice lands on the billing page, the only page it can');
    for (const [key, value] of Object.entries(notice.vars)) {
      assert.ok(['string', 'number'].includes(typeof value), `vars.${key} is ${typeof value}; a template cannot read an object`);
    }
  }
});

// ------------------------------------------------------------------ emission

test('a notice quotes the figure the ledger formats, with the separator the locale chose', () => {
  // The money in a notice is `Money.format`'s string, and en-ZA groups thousands with a NON-BREAKING space
  // (U+00A0). It reads identically to a typed 'R 6 200,00' and is not the same value, so a test that types
  // the figure fails for a reason nobody can see on screen — which is why every assertion above asks the
  // formatter. notify's `money()` matches `/^R[\s\d]/`, and `\s` covers U+00A0, so the amount passes
  // through its copy without a second 'R ' in front of it.
  const amount = RentService.billNotice(leaseRow(), billRow(), 620000).vars.amount;
  assert.equal(amount, Money.format(620000));
  assert.ok(amount.includes('\u00a0'), 'the grouping really is the non-breaking one');
  assert.equal(amount.startsWith('R '), true, 'and it still begins the way a person reads money');
});

/**
 * The rail with its repositories stood in for. Every stand-in keeps the guard the real one keeps —
 * `findByPeriod` says "not issued yet", `apply` writes the patch and hands the row back — because the
 * notices are only correct if the writes they follow are.
 */
function rail({ lease = leaseRow(), bills = [], lines = [], statement = null, notify = undefined, noticeOut = { ok: true, notification_id: 900 } } = {}) {
  const asked = [];
  const warnings = [];
  const state = { lease: { ...lease }, mandate: mandateRow(), bills: bills.map((b) => ({ ...b })), history: [], events: [] };
  const tx = { tx: true };
  const db = { withTransaction: async (fn) => fn(tx) };

  const leases = {
    async find({ leaseId }) { return state.lease && Number(state.lease.id) === Number(leaseId) ? { ...state.lease } : null; },
    async billable() { return [{ ...state.lease }]; },
    async lines() { return lines.map((l) => ({ ...l })); },
    async setCollect() { return null; },
  };

  const billsRepo = {
    async findByPeriod() { return null; },
    async insert(_target, { leaseId, periodFrom, periodTo, dueDate }) {
      const row = {
        id: 41, lease_id: Number(leaseId), period_from: periodFrom, period_to: periodTo, due_date: dueDate, status: 'open', note: '',
      };
      state.bills.push(row);
      return { ...row };
    },
    async addItems() { return []; },
    async setStatus(_target, { billId, to }) {
      const row = state.bills.find((b) => Number(b.id) === Number(billId));
      if (!row) return null;
      row.status = to;
      return { ...row };
    },
    async find({ billId }) {
      const row = state.bills.find((b) => Number(b.id) === Number(billId));
      return row ? { ...row } : null;
    },
  };

  const mandates = {
    async find({ mandateId }) { return Number(state.mandate.id) === Number(mandateId) ? { ...state.mandate } : null; },
    async byProviderRef() { return { ...state.mandate }; },
    async liveForLease() { return null; },
    async latestForLease() { return null; },
    async apply(_target, { mandateId, patch = {} }) {
      if (Number(state.mandate.id) !== Number(mandateId)) return null;
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === undefined) continue;
        state.mandate[key] = value;
      }
      return { ...state.mandate };
    },
  };

  const collections = {
    async scheduledForMandate() { return []; },
    async liveForBill() { return null; },
  };

  const allocator = {
    async statementOf({ billRow: bill }) {
      return statement || {
        bill_id: Number(bill.id), period_from: bill.period_from, period_to: bill.period_to,
        status: bill.status, total_cents: 620000, paid_cents: 0, outstanding_cents: 620000, lines: [],
      };
    },
    async settle(_target, { billRow: bill }) {
      return {
        bill_id: Number(bill.id), lease_id: Number(bill.lease_id), charge_id: Number(71),
        lines: [{ bill_item_id: 1, kind: 'rent', amount_cents: 620000 }], allocated_cents: 620000,
        from: bill.status, to: 'paid', changed: true,
      };
    },
  };

  const engine = notify === undefined
    ? { async paymentNotice(notice) { asked.push(notice); return noticeOut; } }
    : notify;

  const rent = new RentService({
    db,
    config: { publicUrl: 'http://payments.accofinder.localhost' },
    logger: {
      info() {},
      warn(message) { warnings.push(message); },
      error(message) { warnings.push(message); },
      child() { return this; },
    },
    leases, bills: billsRepo, mandates, collections, allocations: {}, allocator,
    chargeSvc: {},
    ledger: {
      async insertHistory(_t, row) { state.history.push(row); },
      async insertEvent(_t, row) { state.events.push(row); },
    },
    mandateGateway: { name: 'stub' },
    notify: engine,
  });

  return { rent, state, asked, warnings, tx };
}

test('the pass tells the guest about every bill it raises', async () => {
  const { rent, asked } = rail({});
  const result = await rent.issueBills({ today: '2026-10-01', leaseId: 3 });
  await flush();

  assert.equal(result.bills_issued, 1, 'one period was due');
  assert.equal(asked.length, 1, 'and one notice went out');
  assert.equal(asked[0].kind, 'bill.issued');
  assert.equal(asked[0].recipientUserId, 12);
  assert.equal(asked[0].vars.amount, RENT);
  assert.deepEqual(
    result.bills[0],
    { bill_id: 41, lease_id: 3, period_from: '2026-10-01', total_cents: 620000 },
    'the pass report stays the numbers, not the notice'
  );
});

test('a zero period is still billed and still silent', async () => {
  const { rent, asked, state } = rail({ lease: leaseRow({ base_rent_zar: '0.00' }) });
  const result = await rent.issueBills({ today: '2026-10-01', leaseId: 3 });
  await flush();

  assert.equal(result.bills_issued, 1);
  assert.equal(state.bills[0].status, 'paid', 'nothing to charge is closed straight away');
  assert.equal(asked.length, 0, 'and the guest is not emailed about it');
});

test('a bill that rolled back announces nothing', async () => {
  // The whole reason `#raiseBill` returns a descriptor instead of sending it: the transaction decides
  // whether the bill exists, and a guest told about a bill that is not in the table is a guest with a
  // receipt for a debt nobody has.
  const asked = [];
  const rent = new RentService({
    db: { withTransaction: async () => { throw new Error('the connection died mid-transaction'); } },
    config: { publicUrl: 'http://payments.accofinder.localhost' },
    logger: { info() {}, warn() {}, error() {}, child() { return this; } },
    leases: { async find() { return leaseRow(); }, async billable() { return [leaseRow()]; }, async lines() { return []; } },
    bills: { async findByPeriod() { return null; } }, allocations: {}, allocator: {}, chargeSvc: {}, mandates: {}, collections: {}, ledger: {},
    mandateGateway: null,
    notify: { async paymentNotice(n) { asked.push(n); return { ok: true }; } },
  });
  const result = await rent.issueBills({ today: '2026-10-01', leaseId: 3 });
  await flush();

  assert.equal(result.bills_issued, 0);
  assert.equal(result.errors.length, 1, 'the failure is in the pass report');
  assert.equal(asked.length, 0);
});

test('a grant announces once, and a redelivered grant announces nothing', async () => {
  const { rent, asked } = rail({});
  const out = await rent.grantMandate({ mandateId: 5, consentRef: 'consent_5', mandateRef: 'DBO-4471' });
  await flush();

  assert.equal(out.mandate.status, 'active');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].kind, 'mandate.granted');
  assert.equal(asked[0].vars.reference, 'DBO-4471');

  // Same delivery again: the row is already active, so this is a duplicate, and a guest who approved a
  // debit order once must not get three confirmations of it.
  const again = await rent.grantMandate({ mandateId: 5, consentRef: 'consent_5' });
  await flush();
  assert.equal(again.duplicate, 'already_granted');
  assert.equal(asked.length, 1, 'the second grant says nothing');
});

test('a cancellation announces the end, and a second press says nothing new', async () => {
  const { rent, asked } = rail({});
  const out = await rent.cancelMandate({ mandateId: 5, reason: 'at_bank', actor: 'provider:stitch' });
  await flush();

  assert.equal(out.already, false);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].kind, 'mandate.cancelled');
  assert.equal(asked[0].vars.by, 'you stopped it at your bank');

  const twice = await rent.cancelMandate({ mandateId: 5, reason: 'at_bank', actor: 'provider:stitch' });
  await flush();
  assert.equal(twice.already, true);
  assert.equal(asked.length, 1, 'the end already happened, so the email already happened');
});

test('the settlement notice comes back on the result and is not sent from inside the transaction', async () => {
  const { rent, asked, state } = rail({ bills: [billRow()], statement: paidStatement });
  const settled = await rent.settleCharge(txOf(), { chargeRow: rentCharge, actor: 'user:12' });
  await flush();

  assert.equal(settled.bill_id, 41);
  assert.equal(settled.notice.kind, 'bill.paid');
  assert.equal(settled.notice.recipientUserId, 8);
  assert.equal(settled.notice.vars.amount, RENT);
  assert.equal(asked.length, 0, 'the rail stayed quiet — WebhookService sends this one after the commit');
  assert.ok(state.events.some((e) => e.type === 'bill.paid'), 'the event still goes out with the money');
});

test('a settlement with no lease behind it produces no notice rather than one addressed to nobody', async () => {
  const { rent, state } = rail({ bills: [billRow()], statement: paidStatement });
  state.lease = null;
  const settled = await rent.settleCharge(txOf(), { chargeRow: rentCharge });
  assert.equal(settled.bill_id, 41, 'the allocation still happened');
  assert.equal(settled.notice, null);
});

// ------------------------------------------------------------------ the outage

test('a notify that refuses cannot fail the bill, and is written down', async () => {
  const refused = [];
  const { rent, warnings } = rail({
    notify: { async paymentNotice(n) { refused.push(n); return { ok: false, problem: 'notify is not reachable (ECONNREFUSED)' }; } },
  });
  const result = await rent.issueBills({ today: '2026-10-01', leaseId: 3 });
  await flush();

  assert.equal(result.bills_issued, 1, 'the bill exists whatever the engine did');
  assert.equal(result.errors.length, 0, 'and the pass does not even know anything went wrong');
  assert.equal(refused.length, 1, 'the send was still attempted');
  assert.equal(refused[0].kind, 'bill.issued', 'with the notice the bill actually called for');
  assert.equal(warnings.length, 1, 'and the refusal is in the log, against the kind it belongs to');
  assert.match(warnings[0], /bill\.issued/);
  assert.match(warnings[0], /ECONNREFUSED/);
});

test('a notify that throws cannot fail the bill either', async () => {
  const { rent, warnings } = rail({
    notify: { async paymentNotice() { throw new Error('socket hang up'); } },
  });
  const result = await rent.issueBills({ today: '2026-10-01', leaseId: 3 });
  await flush();

  assert.equal(result.bills_issued, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /socket hang up/);
});

test('a rent rail with no engine wired still bills, and still keeps its numbers', async () => {
  // The shape every existing caller has today: `scripts/check-rent-pass.js` and the other unit harnesses
  // build RentService without `notify`. Silence is a supported state, not a crash waiting to happen.
  const rent = new RentService({
    db: { withTransaction: async (fn) => fn({}) },
    config: null, logger: null,
    leases: { async find() { return leaseRow(); }, async billable() { return [leaseRow()]; }, async lines() { return []; } },
    bills: {
      async findByPeriod() { return null; },
      async insert() { return billRow(); },
      async addItems() { return []; },
      async setStatus() { return billRow(); },
      async find() { return billRow(); },
    },
    allocations: {}, allocator: {}, chargeSvc: {}, mandates: {}, collections: {},
    ledger: { async insertHistory() { return null; }, async insertEvent() { return null; } },
    mandateGateway: null,
  });
  assert.equal(rent.notify, null);
  const result = await rent.issueBills({ today: '2026-10-01', leaseId: 3 });
  assert.equal(result.bills_issued, 1, 'the pass ran');
});

// ------------------------------------------------------------------ after the commit

test('the list the webhook sends is the money record first and the obligation second', () => {
  const host = RentService.settlementNotice(
    leaseRow(),
    { status: 'partial', period_from: '2026-10-01', period_to: '2026-10-31', outstanding_cents: 420000 },
    200000
  );
  const receipt = { recipientUserId: 12, kind: 'payment.received', vars: { amount: 'R 2 000,00' }, link: '/invoices/71' };

  assert.deepEqual(WebhookService.noticesOf({ notify: receipt, notices: [host] }).map((n) => n.kind),
    ['payment.received', 'bill.partial'], 'two people, two kinds, one debit');
  assert.deepEqual(WebhookService.noticesOf({ notify: receipt }).map((n) => n.kind), ['payment.received']);
  assert.deepEqual(WebhookService.noticesOf({ notices: [null] }), [], 'a settlement that says nothing sends nothing');
  assert.deepEqual(WebhookService.noticesOf({ notices: host }), [host], 'and a caller that passed one object is still sent');
  assert.deepEqual(WebhookService.noticesOf(null), []);
});
