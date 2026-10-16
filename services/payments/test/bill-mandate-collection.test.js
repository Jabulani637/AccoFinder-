'use strict';

/**
 * The obligation side of rent: a bill is a statement, a mandate is a consent, a collection is an attempt.
 * None of these three models may be the only place their state list lives — the database enforces its own
 * copy, and the two drifting apart is how a lease ends up with a status no code can read. So the parity
 * assertions below read `db/schema.sql` the same way `holding-fee-kind-consistency.test.js` does, and the
 * behaviour assertions cover the arithmetic a host's outstanding balance is made of.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { Bill } = require('../src/models/Bill');
const { Mandate } = require('../src/models/Mandate');
const { Collection } = require('../src/models/Collection');
const { LedgerRepo } = require('../src/repositories/LedgerRepo');
const { Money } = require('../src/core/Money');

const SCHEMA = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'db', 'schema.sql'), 'utf8');

/**
 * The IN (…) list of a column's inline CHECK, read back out of the CREATE TABLE block. Three lines of
 * context because the long lists wrap, and a wrapped list that the test cannot read is a test that passes
 * by not checking anything.
 */
function checkList(table, column) {
  const block = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\n\\);`).exec(SCHEMA);
  assert.ok(block, `schema.sql creates ${table}`);
  const lines = block[1].split('\n');
  const at = lines.findIndex((line) => new RegExp(`^\\s+${column}\\s`).test(line));
  assert.ok(at >= 0, `${table}.${column} is declared in schema.sql`);
  const window = lines.slice(at, at + 3).join(' ');
  const list = /IN \(([^)]*)\)/.exec(window);
  assert.ok(list, `${table}.${column} carries an inline IN (…) CHECK`);
  return list[1].split(',').map((k) => k.trim().replace(/'/g, '')).filter(Boolean);
}

/** The same for a constraint re-added by name, which is how the widened lists are shipped. */
function namedCheck(name) {
  const m = new RegExp(`ADD CONSTRAINT ${name}\\s*\\n?\\s*CHECK \\([^)]*IN \\(([^)]*)\\)\\)`).exec(SCHEMA);
  assert.ok(m, `schema.sql re-adds ${name} by name`);
  return m[1].split(',').map((k) => k.trim().replace(/'/g, '')).filter(Boolean);
}

const BILL = {
  id: 9,
  lease_id: 3,
  period_from: '2026-03-01',
  period_to: '2026-03-31',
  due_date: '2026-03-01',
  status: 'open',
  issued_at: '2026-02-24T06:00:00.000Z',
  closed_at: null,
  note: '',
};

const ITEMS = [
  { id: 1, kind: 'rent', label: 'Rent', amount_zar: '5800.00', status: 'open', from_line_id: null },
  { id: 2, kind: 'water', label: 'Water and electricity, shared', amount_zar: '300.00', status: 'open', from_line_id: 44 },
  { id: 3, kind: 'electricity', label: 'Electricity', amount_zar: '200.00', status: 'open', from_line_id: 45 },
];

// --------------------------------------------------------------------- schema parity

test('the bill line kinds the model knows are the ones the database allows', () => {
  assert.deepEqual(Bill.LINE_KINDS, checkList('bill_item', 'kind'),
    'a kind the schema accepts and Bill refuses is a line no statement can print');
  const lineKinds = checkList('lease_line', 'kind');
  assert.deepEqual(lineKinds, Bill.LINE_KINDS.filter((k) => k !== 'rent'),
    'rent lives on lease.base_rent_zar, so a rent row in lease_line would be a second copy of one number');
});

test('mandate and collection statuses match their CHECK constraints', () => {
  assert.deepEqual(Mandate.STATUSES, namedCheck('mandate_status_check'));
  assert.deepEqual(Collection.STATUSES, checkList('mandate_collection', 'status'));
  assert.deepEqual(Mandate.ACCOUNT_TYPES, checkList('mandate', 'account_type'));
  assert.deepEqual(Mandate.FREQUENCIES, checkList('mandate', 'frequency'));
  assert.deepEqual(LeaseStatuses(), ['active', 'paused', 'ended', 'canceled']);
});

/** The lease's own list comes from the table that stores it, so the model cannot drift from it. */
function LeaseStatuses() {
  return checkList('lease', 'status');
}

test('money_history can name every table the rent rail moves', () => {
  const allowed = namedCheck('money_history_table_check');
  assert.deepEqual(LedgerRepo.TABLES, allowed,
    'LedgerRepo would throw on a table the database is happy with, and the pass would die mid-transaction');
  for (const table of ['lease', 'bill', 'mandate']) assert.ok(allowed.includes(table));
});

// --------------------------------------------------------------------- bill arithmetic

test('a line is open, partial or paid — and void is a decision, not arithmetic', () => {
  assert.equal(Bill.itemStatus(580000, 0), 'open');
  assert.equal(Bill.itemStatus(580000, 1), 'partial');
  assert.equal(Bill.itemStatus(580000, 580000), 'paid');
  assert.equal(Bill.itemStatus(580000, 900000), 'paid', 'an overpayment does not make a line vibrate');
  assert.equal(Bill.itemStatus(0, 0), 'open');
});

test('the statement is the only place outstanding is computed, and it caps what a line can show', () => {
  const st = Bill.statement({ bill: BILL, items: ITEMS, paidByItem: { 1: 100000, 2: 40000 } });
  assert.equal(st.total_zar, 6300);
  assert.equal(st.paid_zar, 1300, 'the R 100 overpaid on water is not counted as rent paid');
  assert.equal(st.outstanding_zar, 5000);
  assert.equal(st.lines[0].outstanding_zar, 4800);
  assert.deepEqual([st.lines[1].paid_zar, st.lines[1].outstanding_zar, st.lines[1].status], [300, 0, 'paid']);
  assert.equal(st.lines[2].status, 'open');
  assert.ok(st.lines.every((l) => Money.centsOf(l.outstanding_zar) >= 0), 'nobody ever sees a negative rent');
  assert.ok(st.lines.every((l) => Money.centsOf(l.paid_zar) + Money.centsOf(l.outstanding_zar) === Money.centsOf(l.amount_zar)),
    'the three numbers on a line must add up, because a host will add them up');
  assert.equal(st.payable, true);
});

test('a bill rolls up from its own lines, so the writer and the reader cannot disagree', () => {
  const paid = Bill.statement({ bill: BILL, items: ITEMS, paidByItem: {} });
  assert.equal(Bill.rollup(paid.lines), 'open');
  // The shape a DebiCheck debit leaves behind: the mandate covers the rent and nothing else, so one line is
  // settled to the cent and the extras are untouched. That is a part-paid month — R 5 800,00 of the bill has
  // arrived, and a host who is told the month is still "open" will chase money they already have.
  const rentOnly = Bill.statement({ bill: BILL, items: ITEMS, paidByItem: { 1: 580000 } });
  assert.equal(Bill.rollup(rentOnly.lines), 'partial', 'money against one line makes the BILL part-paid');
  assert.equal(rentOnly.lines[1].status, 'open', 'while the line that got nothing stays open');
  assert.equal(rentOnly.outstanding_zar, 500, 'and the gap the guest still has to pay is the extras');
  const all = Bill.statement({ bill: BILL, items: ITEMS, paidByItem: { 1: 580000, 2: 30000, 3: 20000 } });
  assert.equal(Bill.rollup(all.lines), 'paid');
  const oneLine = Bill.statement({ bill: BILL, items: ITEMS, paidByItem: { 1: 580000, 2: 30000, 3: 10000 } });
  assert.equal(Bill.rollup(oneLine.lines), 'partial');
  const voided = Bill.statement({ bill: BILL, items: ITEMS.map((i) => ({ ...i, status: 'void' })), paidByItem: {} });
  assert.equal(Bill.rollup(voided.lines), 'void');
  // Nothing paid is still `open` even though the rule is now "any money at all", so the fix cannot turn an
  // untouched month into a part-paid one.
  const halfOnAnExtra = Bill.statement({ bill: BILL, items: ITEMS, paidByItem: { 2: 1 } });
  assert.equal(Bill.rollup(halfOnAnExtra.lines), 'partial', 'one cent on any line is money received');
  const nothing = Bill.statement({ bill: BILL, items: ITEMS, paidByItem: { 2: 0 } });
  assert.equal(Bill.rollup(nothing.lines), 'open', 'and zero is not');
});

test('a bill can be opened, part-paid, paid, refunded — and never reopened', () => {
  assert.deepEqual(Bill.machine.nextStates('draft'), ['open', 'void']);
  assert.equal(Bill.machine.allows('open', 'paid'), true, 'a collection that settles everything skips partial');
  assert.equal(Bill.machine.allows('paid', 'open'), false);
  assert.equal(Bill.machine.path('draft', 'paid').length, 2, 'draft → open → paid, one money_history row per hop');
  assert.equal(Bill.machine.isTerminal('refunded'), true);
  assert.throws(() => Bill.machine.requirePath('void', 'open'), /cannot go from "void" to "open"/);
  assert.equal(Bill.isPayable('partial'), true);
  assert.equal(Bill.isPayable('paid'), false);
  assert.equal(Bill.isClosed('void'), true);
});

test('a bill row shapes for the API without inventing money', () => {
  const json = Bill.fromRow({ ...BILL, created_at: '2026-02-24T06:00:00.000Z' });
  assert.equal(json.period_from, '2026-03-01');
  assert.equal(json.due_date, '2026-03-01');
  assert.equal(json.closed_at, null);
  assert.equal(json.payable, true);
  assert.deepEqual(json.can_move_to, ['partial', 'paid', 'void']);
  assert.equal(Bill.fromRow(null), null);
  assert.equal(Bill.describe(BILL), 'Bill for 2026-03-01');
  assert.equal(Bill.labelFor('wifi'), 'Wi-Fi');
  assert.equal(Bill.labelFor('not_a_kind'), 'Other charge');
  assert.equal(Bill.totalCents(ITEMS), 630000);
});

// ------------------------------------------------------------------------- mandates

const MANDATE_ROW = {
  id: 5,
  lease_id: 3,
  user_id: 12,
  provider: 'stitch',
  mandate_ref: 'ZARDBN000123',
  bank_id: 'capitec',
  account_type: 'cheque',
  masked_account: '4417',
  account_holder_name: 'N Mahlangu',
  authorised_amount_zar: '5800.00',
  frequency: 'monthly',
  status: 'active',
  authentication_url: null,
  created_at: '2026-02-20T08:00:00.000Z',
  updated_at: '2026-02-21T08:00:00.000Z',
};

test('a mandate is only collectable when it is active, has a bank reference, and covers the amount', () => {
  assert.deepEqual(Mandate.collectable(MANDATE_ROW, 580000), { ok: true, reason: '' });
  assert.equal(Mandate.collectable(MANDATE_ROW, 580001).reason, 'exceeds_authorised_amount',
    'the extras above the fixed rent may not be pulled under this consent');
  assert.equal(Mandate.collectable({ ...MANDATE_ROW, status: 'paused' }, 100).reason, 'mandate_paused');
  assert.equal(Mandate.collectable({ ...MANDATE_ROW, status: 'pending' }, 100).reason, 'mandate_pending');
  assert.equal(Mandate.collectable({ ...MANDATE_ROW, mandate_ref: null }, 100).reason, 'no_mandate_ref');
  assert.equal(Mandate.collectable(null, 100).reason, 'no_mandate');
});

test('a guest can stop collections at their bank and that must be a legal move', () => {
  assert.equal(Mandate.machine.allows('active', 'cancelled'), true);
  assert.equal(Mandate.machine.allows('paused', 'active'), true, 'a pause that resumes is not a new consent');
  assert.equal(Mandate.machine.allows('cancelled', 'active'), false, 'a cancelled mandate is never revived');
  assert.equal(Mandate.machine.path('pending', 'active').length, 1, 'a provider that grants in one call skips authenticating');
  assert.equal(Mandate.isLive('paused'), true, 'a paused mandate is still the lease\'s one live mandate');
  assert.equal(Mandate.isLive('expired'), false);
});

test('the provider consent states all land somewhere, and an unknown one lands nowhere', () => {
  const mapped = ['PaymentConsentPending', 'PaymentConsentProcessing', 'PaymentConsentGranted', 'PaymentConsentFailed',
    'PaymentConsentCancelled', 'PaymentConsentExpired', 'PaymentConsentRevoked', 'PaymentConsentPaused'];
  for (const state of mapped) {
    assert.ok(Mandate.STATUSES.includes(Mandate.stateFromProvider(state)), `${state} must map to a real status`);
  }
  assert.equal(Mandate.stateFromProvider('PaymentConsentGranted'), 'active');
  assert.equal(Mandate.stateFromProvider('PaymentConsentRevoked'), 'cancelled');
  assert.equal(Mandate.stateFromProvider('SomethingNew'), null, 'a new provider state is a bug we must see, not a state we invent');
});

test('the creditor contract reference is stable, because a mandate cannot quietly get a new one', () => {
  assert.equal(Mandate.contractRef(3), 'ACFM3');
  assert.equal(Mandate.contractRef('3'), Mandate.contractRef(3));
  assert.equal(Mandate.frequencyFor({ period: 'month' }), 'monthly');
  assert.equal(Mandate.frequencyFor({ period: 'week' }), 'weekly');
});

test('a mandate shape can be shown to a guest and contains no account number', () => {
  const json = Mandate.fromRow(MANDATE_ROW);
  assert.equal(json.display, 'Capitec · cheque · ••••4417');
  assert.equal(json.authorised_zar, 5800);
  assert.equal(json.collectable, true);
  assert.equal(json.needs_authentication, false);
  assert.equal(json.bank.name, 'Capitec');
  assert.equal(Object.keys(json).some((k) => /account_number|pan|iban/i.test(k)), false,
    'we never hold the account number, so we can never leak it');
  assert.deepEqual(json.can_move_to, ['paused', 'cancelled', 'expired']);
  assert.equal(Mandate.bankName('za_finbond_net1'), 'Finbond / Net1');
  assert.equal(Mandate.bankName('mystery_bank'), 'mystery bank', 'an unknown slug is still readable');
});

// ---------------------------------------------------------------------- collections

test('a DebiCheck batch leaves the building three business days early, weekends included', () => {
  assert.equal(Collection.lastSubmitDate('2026-01-05', 3), '2025-12-31', 'a Monday debit needs the Wednesday before');
  assert.equal(Collection.lastSubmitDate('2026-01-09', 3), '2026-01-06', 'a Friday debit is due in on the Tuesday');
  assert.equal(Collection.lastSubmitDate('2026-01-05', 0), '2026-01-05');
  assert.equal(Collection.lastSubmitDate('nonsense', 3), null);
});

test('the amount pulled is the outstanding bill, never more than the consent', () => {
  assert.deepEqual(Collection.amountFor(500000, 580000), { cents: 500000, capped: false });
  assert.deepEqual(Collection.amountFor(610000, 580000), { cents: 580000, capped: true },
    'extras above the authorised rent go through checkout instead of breaching the mandate');
  assert.deepEqual(Collection.amountFor(0, 580000), { cents: 0, capped: false });
});

test('a failed collection says why to the guest, and only a retryable reason is retried', () => {
  assert.match(Collection.failureMessage('insufficientFunds'), /not enough funds/i);
  assert.match(Collection.failureMessage('ACCOUNT_STOPPED'), /stopped/i);
  assert.match(Collection.failureMessage('forbidden'), /mandate/i);
  assert.equal(Collection.failureMessage(''), 'The bank declined the collection.');
  assert.equal(Collection.isRetryable('bankIntegrationFailure'), true);
  assert.equal(Collection.isRetryable('forbidden'), false, 'a refused mandate will refuse the same file again');
  assert.equal(Collection.fromRow({ ...collectionRow(), status: 'failed', failure_reason: 'insufficientFunds' }).retryable, true);
});

test('a collection can be cancelled before it runs, and one live attempt per bill is the rule', () => {
  assert.deepEqual(Collection.machine.nextStates('scheduled'), ['submitted', 'cancelled']);
  assert.equal(Collection.machine.allows('submitted', 'success'), true);
  assert.equal(Collection.machine.allows('success', 'failed'), false, 'a settled debit is not arguable by us');
  assert.equal(Collection.machine.path('scheduled', 'success').length, 2);
  assert.equal(Collection.isLive('submitted'), true);
  assert.equal(Collection.isLive('failed'), false, 'a failed row frees the partial unique index for a retry');
  assert.equal(Collection.isSettled('success'), true);
});

function collectionRow() {
  return {
    id: 77,
    mandate_id: 5,
    bill_id: 9,
    lease_id: 3,
    action_date: '2026-03-01',
    amount_zar: '5800.00',
    status: 'submitted',
    provider: 'stitch',
    batch_ref: 'ACF-20260225',
    collection_ref: 'col_abc',
    failure_reason: '',
    note: '',
    scheduled_at: '2026-02-24T06:00:00.000Z',
    submitted_at: '2026-02-25T01:00:00.000Z',
    settled_at: null,
    created_at: '2026-02-24T06:00:00.000Z',
  };
}

test('a collection row shapes with its failure sentence already attached', () => {
  const json = Collection.fromRow(collectionRow());
  assert.equal(json.amount_zar, 5800);
  assert.equal(json.action_date, '2026-03-01');
  assert.equal(json.live, true);
  assert.equal(json.failure_message, '');
  assert.deepEqual(json.can_move_to, ['success', 'failed', 'cancelled']);
  // Money.format() renders through `en-ZA`, whose decimal separator is locale data, not our rule — so the
  // shape is asserted, not the punctuation.
  assert.match(Collection.describe(collectionRow()), /^Collection R 5\s?800[.,]00 on 2026-03-01$/);
  assert.equal(Collection.fromRow(null), null);
});
