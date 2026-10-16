'use strict';

/**
 * The bank's answer to a debit order: what a collection result writes, refuses, and says.
 *
 * §6 builds a file and hands it to the bank; the answer comes back days later. Until `applyCollectionResult`
 * existed there was nowhere for that answer to land, which left two holes you cannot see from the read side:
 * a *successful* debit left the guest's bill open with money in the platform's account (because
 * `payment_allocation.charge_id` is NOT NULL, so only a charge can settle a line), and a *refused* one left
 * the guest hearing nothing until an arrears letter arrived.
 *
 * This file proves it offline, with fakes, because the parts worth pinning are decisions rather than SQL:
 * which hops get walked, what a redelivery may not do twice, whose money becomes a charge in whose
 * transaction, and which consent the bank's answer ends. `scripts/check-collection-result.js` puts the same
 * shape onto real rows.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { RentService } = require('../src/services/RentService');
const { Money } = require('../src/core/Money');
const { Collection } = require('../src/models/Collection');

/** notify's catalog, read as text: a payments test must not import another service's module graph. */
const TEMPLATES_FILE = path.join(__dirname, '..', '..', 'notify', 'src', 'models', 'Templates.js');
const CATALOG_KEYS = (() => {
  const source = fs.readFileSync(TEMPLATES_FILE, 'utf8');
  const start = source.indexOf('static CATALOG = {');
  assert.notEqual(start, -1, 'notify has no CATALOG to read — the engine changed shape');
  return [...new Set([...source.slice(start).matchAll(/^\s+'?([a-z][a-z0-9_.]*)'?\s*:\s*\{/gm).map((m) => m[1])])];
})();

const flush = () => new Promise((resolve) => setImmediate(resolve));

const RENT = Money.format(620000);

const LEASE = {
  id: 3, listing_id: 7, resident_user_id: 12, host_user_id: 8, base_rent_zar: '6200.00',
  period: 'month', billing_day: 1, collect: 'mandate', status: 'active',
};
const BILL = {
  id: 41, lease_id: 3, period_from: '2026-10-01', period_to: '2026-10-31', due_date: '2026-10-05', status: 'open',
};
const STATEMENT = {
  status: 'partial', period_from: '2026-10-01', period_to: '2026-10-31',
  total_cents: 620000, paid_cents: 0, outstanding_cents: 620000, lines: [],
};

const collectionRow = (over = {}) => ({
  id: 9, mandate_id: 5, bill_id: 41, lease_id: 3, action_date: '2026-10-05', amount_zar: '6200.00',
  status: 'scheduled', provider: 'stub', batch_ref: null, collection_ref: 'col_9',
  failure_reason: '', note: '', scheduled_at: new Date('2026-10-01T09:00:00Z'),
  submitted_at: null, settled_at: null, created_at: new Date('2026-10-01T09:00:00Z'),
  ...over,
});

const mandateRow = (over = {}) => ({
  id: 5, lease_id: 3, user_id: 12, provider: 'stub', status: 'active', mandate_ref: 'DBO-4471',
  contract_ref: 'ACFM3', authorised_amount_zar: '6200.00', frequency: 'monthly', cancel_reason: '',
  ...over,
});

/**
 * A rail with the four repositories the result path touches standing in for the database. `log` is what the
 * assertions read: every write, in the order it happened.
 */
function world({
  collection = collectionRow(), lease = LEASE, bill = BILL, mandate = mandateRow(),
  statement = STATEMENT, settle = null, charges = 'present', extraScheduled = [],
} = {}) {
  const log = {
    collectionPatches: [], mandatePatches: [], collectFlips: [], events: [], history: [],
    creates: [], transitions: [], notices: [], errors: [], infos: [], extraScheduledPatches: [],
  };
  const tx = { fake: 'tx' };
  const db = { withTransaction: async (fn) => fn(tx) };

  const collections = {
    find: async () => collection,
    // The door's lookup is by the string the provider names in ITS callback, which is exactly the case this
    // fake has to survive: the row on file may not have a `collection_ref` yet.
    byCollectionRef: async ({ collectionRef } = {}) => (collectionRef ? collection : null),
    liveForBill: async () => null,
    scheduledForMandate: async () => extraScheduled,
    apply: async (target, { collectionId, from, patch }) => {
      if (extraScheduled.some((row) => row.id === collectionId)) {
        log.extraScheduledPatches.push({ collectionId, from, patch });
        return { ...collection, ...patch, id: collectionId };
      }
      log.collectionPatches.push({ collectionId, from, patch, inTx: target === tx });
      return { ...collection, ...patch, status: patch.status };
    },
  };
  const mandates = {
    find: async () => mandate,
    apply: async (target, { mandateId, from, patch }) => {
      log.mandatePatches.push({ mandateId, from, patch, inTx: target === tx });
      return { ...mandate, ...patch };
    },
  };
  const leases = {
    find: async () => lease,
    setCollect: async (target, { leaseId, collect }) => {
      log.collectFlips.push({ leaseId, collect, inTx: target === tx });
      return { ...lease, collect };
    },
  };
  const bills = { find: async () => bill };
  // The statement is read twice on a success: once to answer the bank's refusal-style questions, and once
  // inside `settleCharge` for the figure that goes into the host's email. Only the second one has the money
  // in it, so the fake has to change with the transaction rather than be one frozen object.
  let allocated = false;
  const allocator = {
    statementOf: async () => (allocated
      ? { ...statement, status: 'paid', paid_cents: statement.total_cents, outstanding_cents: 0 }
      : statement),
    settle: async (target, { chargeRow, billRow }) => {
      if (settle !== null) return settle;
      allocated = true;
      return {
        bill_id: Number(billRow.id), lease_id: Number(billRow.lease_id), charge_id: Number(chargeRow.id),
        from: billRow.status, to: 'paid', allocated_cents: Money.centsOf(chargeRow.amount_zar), lines: [],
      };
    },
  };
  // The row the charge rail hands back. It carries a `receipt` because that is how money finds its bill:
  // `settleCharge` reads `receipt.meta.bill_id`, which is what the real `ChargeService.create` stores from the
  // caller's `meta`. A fake without one settles nothing and says nothing, which would hide the host's notice.
  const createdCharge = {
    id: 71,
    user_id: Number(mandate.user_id),
    kind: 'rent',
    amount_zar: Money.sql(Money.centsOf(collection.amount_zar)),
    status: 'pending',
    receipt: { meta: { bill_id: Number(bill.id), lease_id: Number(lease.id), collection_id: Number(collection.id), via: 'debi_check' } },
  };
  const chargeSvc = {
    create: async (values) => {
      log.creates.push(values);
      return {
        row: { ...createdCharge, user_id: values.userId, amount_zar: Money.sql(values.amountCents) },
        charge: {}, checkout_url: null, reference: null, gateway: { ok: true, skipped: true },
      };
    },
    payloadOf: (row) => ({ charge_id: row.id, status: row.status, kind: row.kind }),
  };
  const chargeRepo = charges === 'present'
    ? {
      transition: async (target, { chargeId, from, to, gatewayRef }) => {
        log.transitions.push({ chargeId, from, to, gatewayRef, inTx: target === tx });
        return { ...createdCharge, id: chargeId, status: to };
      },
    }
    : null;
  const ledger = {
    insertHistory: async (target, row) => { log.history.push({ ...row, inTx: target === tx }); },
    insertEvent: async (target, row) => { log.events.push({ ...row, inTx: target === tx }); },
  };
  const notify = { paymentNotice: async (notice) => { log.notices.push(notice); return { ok: true }; } };
  const logger = {
    info: (m) => log.infos.push(m),
    warn: (m) => log.infos.push(m),
    error: (m) => log.errors.push(m),
    child() { return this; },
  };

  const rail = new RentService({
    db, config: { publicUrl: 'https://payments.test' }, logger,
    leases, bills, mandates, collections, allocations: {}, allocator,
    chargeSvc, charges: chargeRepo, ledger, notify,
    mandateGateway: { name: 'stub' },
  });
  return { rail, log, tx };
}

// ------------------------------------------------------------------ the two builders

test('a refused debit is announced to the guest in the bank’s words, with the bill’s own arrears', () => {
  const notice = RentService.collectionFailureNotice(LEASE, {
    billRow: BILL,
    collectionRow: collectionRow({ status: 'failed', failure_reason: 'insufficientfunds' }),
    reason: 'insufficientfunds',
    balanceCents: 620000,
  });
  assert.equal(notice.kind, 'collection.failed');
  assert.ok(CATALOG_KEYS.includes(notice.kind), 'the kind notify can actually render');
  assert.equal(notice.recipientUserId, 12, 'the person whose account was pulled, not the owner of the flat');
  assert.equal(notice.ownerUserId, 8, 'but the send belongs to the host’s account');
  assert.equal(notice.vars.amount, RENT);
  assert.equal(notice.vars.period, 'October 2026');
  assert.equal(notice.vars.date, '2026-10-05', 'the day the bank was told to take it');
  assert.equal(notice.vars.reason, Collection.failureMessage('insufficientfunds'));
  assert.doesNotMatch(notice.vars.reason, /insufficientfunds/, 'the slug is for the dispute file, not the email');
  assert.equal(notice.vars.balance, Money.format(620000));
  assert.equal(notice.link, '/');
  assert.equal('listing_title' in notice.vars, false, 'payments cannot see a listing title (§7.1)');
  assert.equal('title' in notice, false);
  assert.equal('body' in notice, false);
});

test('a refusal with no arrears figure still speaks, and a debit of nothing says nothing', () => {
  const noBalance = RentService.collectionFailureNotice(LEASE, { billRow: BILL, collectionRow: collectionRow(), reason: '' });
  assert.equal(noBalance.vars.balance, '', 'the catalog falls back to "the amount is still owing"');
  assert.equal(noBalance.vars.reason, Collection.failureMessage(''));
  assert.equal(RentService.collectionFailureNotice(LEASE, { billRow: BILL, collectionRow: collectionRow({ amount_zar: '0.00' }) }), null);
  assert.equal(RentService.collectionFailureNotice(null, { billRow: BILL, collectionRow: collectionRow() }), null, 'no lease, nobody to tell');
  assert.equal(RentService.collectionFailureNotice(LEASE, { billRow: null, collectionRow: collectionRow() }).vars.period, '');
});

test('a confirmed debit gives the guest the same receipt kind a card payment gives them', () => {
  const notice = RentService.collectionReceiptNotice(
    { id: 71, user_id: 12, kind: 'rent', amount_zar: '6200.00', status: 'paid' }, LEASE,
  );
  assert.equal(notice.kind, 'payment.received');
  assert.ok(CATALOG_KEYS.includes(notice.kind));
  assert.equal(notice.recipientUserId, 12);
  assert.equal(notice.ownerUserId, 8);
  assert.equal(notice.vars.amount, RENT);
  assert.equal(notice.vars.reference, '#71');
  assert.equal(notice.link, '/invoices/71', 'the receipt page is served, so the notice may name it');
  assert.equal(RentService.collectionReceiptNotice(null, LEASE), null);
  assert.equal(RentService.collectionReceiptNotice({ id: 1, user_id: 0, kind: 'rent', amount_zar: '1.00' }, LEASE), null);
});

test('only a refusal that names the consent ends the consent', () => {
  assert.equal(RentService.MANDATE_DEATH_REASONS.accountstopped, 'at_bank');
  assert.equal(RentService.MANDATE_DEATH_REASONS.insufficientfunds, undefined, 'a month with no money is not a cancelled debit order');
  assert.equal(RentService.MANDATE_DEATH_REASONS.exceededaccountlimits, undefined);
  assert.equal(RentService.MANDATE_DEATH_REASONS.bankintegrationfailure, undefined);
  // Deliberately absent, and pinned as absent: both read like a stopped mandate and neither proves it, and
  // ending a consent that is still live at the bank moves the guest to pay-by-hand they never asked for.
  assert.equal(RentService.MANDATE_DEATH_REASONS.cancelled, undefined);
  assert.equal(RentService.MANDATE_DEATH_REASONS.forbidden, undefined);
  for (const reason of Object.values(RentService.MANDATE_DEATH_REASONS)) {
    assert.ok(MandateReasons().includes(reason), `${reason} must be a reason Mandate can carry`);
  }
});

function MandateReasons() {
  const { Mandate } = require('../src/models/Mandate');
  return Mandate.CANCEL_REASONS;
}

// ------------------------------------------------------------------ the outcome

test('a result is one of two things, and a row we cannot find is not a result', async () => {
  const { rail } = world();
  await assert.rejects(() => rail.applyCollectionResult({ collectionId: 9, outcome: 'maybe' }), /success or failed/);
  await assert.rejects(() => rail.applyCollectionResult({ collectionId: 9, outcome: '' }), /success or failed/);

  const missing = new RentService({
    db: { withTransaction: async (fn) => fn({}) }, config: {}, logger: { info() {}, warn() {}, error() {}, child() { return this; } },
    leases: {}, bills: {}, mandates: {}, allocations: {},
    collections: { find: async () => null, byCollectionRef: async () => null },
    allocator: {}, chargeSvc: {}, charges: {}, ledger: {},
  });
  await assert.rejects(() => missing.applyCollectionResult({ collectionId: 999, outcome: 'success' }), /No such collection/);
});

test('the answer walks every hop the machine requires, and parks the settlement on the row', async () => {
  const { rail, log, tx } = world();
  const out = await rail.applyCollectionResult({ collectionId: 9, outcome: 'success', actor: 'provider:stitch' });
  await flush();

  assert.equal(out.from, 'scheduled');
  assert.equal(out.to, 'success');
  assert.deepEqual(out.collection.status, 'success');
  // The provider confirmed a debit we never managed to mark `submitted`. `path` exists so that is survivable.
  assert.deepEqual(log.collectionPatches.map((p) => `${p.from}→${p.patch.status}`), ['scheduled→submitted', 'submitted→success']);
  assert.equal(log.collectionPatches[0].patch.submitted_at !== undefined, true, 'the hop the batch missed still gets its timestamp');
  assert.ok(log.collectionPatches[1].patch.settled_at, 'and the answer is stamped');
  assert.equal(log.collectionPatches[1].patch.failure_reason, '', 'a success leaves no reason behind');
  assert.ok(log.collectionPatches.every((p) => p.inTx), 'every write is on one transaction');

  // No money_history row for a collection — the CHECK on the table forbids `mandate_collection`. The outbox
  // event and the two timestamps ARE the audit trail.
  assert.deepEqual(log.history.filter((h) => h.table === 'mandate_collection'), []);
  assert.equal(log.events.filter((e) => e.type === 'collection.succeeded').length, 1);
  assert.equal(log.events.find((e) => e.type === 'collection.succeeded').payload.charge_id, 71);

  // The money: a charge, in this transaction, walked to paid and allocated.
  assert.equal(log.creates.length, 1);
  assert.equal(log.creates[0].kind, 'rent');
  assert.equal(log.creates[0].userId, 12, 'the guest whose account the bank pulled is the payer');
  assert.equal(log.creates[0].tx, tx, 'booked inside the result’s own transaction — no window where the debit landed and the bill still read open');
  assert.equal(log.creates[0].meta.via, 'debi_check', 'the receipt says which rail the money came down');
  assert.deepEqual(log.transitions.map((t) => `${t.from}→${t.to}`), ['pending→auth', 'auth→paid']);
  assert.equal(log.transitions[1].gatewayRef, 'col_9', 'the provider’s own reference is on the money row');
  // `charge:null→pending` is not in this list because it is not this rail's line: `ChargeService.create`
  // writes the opening history row inside the same insert. What belongs to the result path is every hop it
  // took itself, on the transaction, and the whole life of the row as the change list reports it.
  assert.deepEqual(log.history.map((h) => `${h.table}:${h.fromState}→${h.toState}`), ['charge:pending→auth', 'charge:auth→paid']);
  assert.ok(log.history.every((h) => h.inTx), 'and none of it lands outside the money transaction');
  assert.deepEqual(out.changes.filter((c) => c.table === 'charge').map((c) => `${c.from}→${c.to}`),
    ['null→pending', 'pending→auth', 'auth→paid'], 'the receipt trail shows the charge born and then paid');

  // Two people, two facts, one debit (§7.1).
  const kinds = log.notices.map((n) => n.kind).sort();
  assert.deepEqual(kinds, ['bill.paid', 'payment.received']);
  assert.deepEqual(log.infos.filter((m) => /collection #9/.test(m)).length, 1);
  assert.deepEqual(log.errors, []);
});

test('a refusal moves no money and tells the guest before anyone else', async () => {
  const { rail, log } = world();
  const out = await rail.applyCollectionResult({
    collectionId: 9, outcome: 'failed', reason: 'insufficientfunds', actor: 'provider:stitch',
  });
  await flush();

  assert.equal(out.to, 'failed');
  assert.equal(out.retryable, true, 'the rail knows it may ask again');
  assert.deepEqual(log.collectionPatches.map((p) => p.patch.status), ['submitted', 'failed']);
  assert.equal(log.collectionPatches[1].patch.failure_reason, 'insufficientfunds');
  assert.equal(log.creates.length, 0, 'no money arrived, so no charge may exist');
  assert.equal(log.transitions.length, 0);
  assert.equal(log.events.filter((e) => e.type === 'collection.failed').length, 1);
  assert.equal(log.events.find((e) => e.type === 'collection.failed').payload.retryable, true);
  assert.deepEqual(log.notices.map((n) => n.kind), ['collection.failed']);
  assert.equal(log.notices[0].vars.balance, Money.format(620000), 'the arrears the statement holds, read in the same transaction');
  assert.deepEqual(log.errors, []);
});

test('a reason the bank gave nothing for is still recorded, and still told', async () => {
  const { rail, log } = world();
  const out = await rail.applyCollectionResult({ collectionId: 9, outcome: 'failed' });
  await flush();
  assert.equal(out.reason, '', 'refusing an answer for not explaining itself would retry it forever');
  assert.match(log.notices[0].vars.reason, /declined/i, 'and the guest still hears that it did not go through');
});

test('a refusal that ends the consent ends it the way the guest’s own cancel would', async () => {
  const { rail, log, tx } = world({ extraScheduled: [{ id: 12, status: 'scheduled' }] });
  const out = await rail.applyCollectionResult({ collectionId: 9, outcome: 'failed', reason: 'accountstopped' });
  await flush();

  assert.equal(out.mandate_ended.reason, 'at_bank');
  assert.equal(out.mandate_ended.collect_after, 'manual');
  assert.equal(log.mandatePatches.length, 1);
  assert.equal(log.mandatePatches[0].patch.status, 'cancelled');
  assert.equal(log.mandatePatches[0].patch.cancel_reason, 'at_bank');
  assert.equal(log.mandatePatches[0].inTx, true);
  assert.deepEqual(log.collectFlips.map((f) => f.collect), ['manual'], 'the page can now keep the sentence it prints');
  // Our own row is already `failed`, so the only attempt this stops is next month's.
  assert.deepEqual(log.extraScheduledPatches.map((p) => `${p.collectionId}:${p.from}→${p.patch.status}`), ['12:scheduled→cancelled']);
  assert.ok(log.events.some((e) => e.type === 'mandate.cancelled'));
  assert.deepEqual(log.notices.map((n) => n.kind).sort(), ['collection.failed', 'mandate.cancelled']);
  assert.equal(tx.fake, 'tx');
});

test('a refusal that says nothing about the consent leaves it alive to be tried again', async () => {
  const { rail, log } = world();
  const out = await rail.applyCollectionResult({ collectionId: 9, outcome: 'failed', reason: 'insufficientfunds' });
  assert.equal(out.mandate_ended, null);
  assert.deepEqual(log.mandatePatches, []);
  assert.deepEqual(log.collectFlips, []);
});

// ------------------------------------------------------------------ replay, contradiction

test('the same answer twice writes nothing and says nothing', async () => {
  const { rail, log } = world({ collection: collectionRow({ status: 'success', settled_at: new Date() }) });
  const out = await rail.applyCollectionResult({ collectionId: 9, outcome: 'success' });
  await flush();
  assert.equal(out.duplicate, 'already_settled');
  assert.deepEqual(log.collectionPatches, []);
  assert.deepEqual(log.events, []);
  assert.deepEqual(log.notices, [], 'a guest does not get two emails about the one debit');
});

test('an answer that contradicts the row is logged and refused, never allowed to rewrite history', async () => {
  const flip = world({ collection: collectionRow({ status: 'failed', failure_reason: 'insufficientfunds', settled_at: new Date() }) });
  const out = await flip.rail.applyCollectionResult({ collectionId: 9, outcome: 'success' });
  assert.deepEqual(out.refused, { collection_id: 9, from: 'failed', wants: 'success' });
  assert.deepEqual(flip.log.collectionPatches, [], 'nothing moved');
  assert.equal(flip.log.errors.length, 1, 'a bank saying both things is a reconciliation case somebody has to see');

  // The other shape of the same problem: checkout paid the bill, we cancelled the debit, and the bank
  // turned up anyway. The money is real; the status is not ours to flip.
  const late = world({ collection: collectionRow({ status: 'cancelled' }) });
  const lateOut = await late.rail.applyCollectionResult({ collectionId: 9, outcome: 'success' });
  assert.equal(lateOut.refused.from, 'cancelled');
  assert.deepEqual(late.log.creates, [], 'and it creates no charge out of a row we closed');
});

test('a redelivered refusal does not cancel the consent a second time', async () => {
  const { rail, log } = world({
    collection: collectionRow({ status: 'failed', failure_reason: 'accountstopped', settled_at: new Date() }),
    mandate: mandateRow({ status: 'cancelled', cancel_reason: 'at_bank' }),
  });
  const out = await rail.applyCollectionResult({ collectionId: 9, outcome: 'failed', reason: 'accountstopped' });
  assert.equal(out.duplicate, 'already_settled');
  assert.deepEqual(log.mandatePatches, []);
});

// ------------------------------------------------------------------ the guard rails

test('a bill with nobody to attribute the money to is shouted about, not quietly dropped', async () => {
  const { rail, log } = world({ lease: { ...LEASE, resident_user_id: null } });
  const out = await rail.applyCollectionResult({ collectionId: 9, outcome: 'success' });
  await flush();
  assert.equal(out.unsettled, 'no_resident_on_lease');
  assert.equal(log.creates.length, 0);
  assert.equal(log.collectionPatches.length, 2, 'the bank’s answer is still recorded');
  assert.equal(log.events.filter((e) => e.type === 'collection.succeeded').length, 1);
  assert.equal(log.events.find((e) => e.type === 'collection.succeeded').payload.unsettled, 'lease has no resident to attribute the money to');
  assert.equal(log.errors.length, 1);
  assert.deepEqual(log.notices, []);
});

test('a rail that cannot write a charge refuses the money rather than holding it unbooked', async () => {
  const { rail, log } = world({ charges: null });
  await assert.rejects(
    () => rail.applyCollectionResult({ collectionId: 9, outcome: 'success' }),
    /charge_rail_not_wired|No charge writer/,
  );
  assert.deepEqual(log.collectionPatches, [], 'nothing was written, so the provider may retry against a wired process');
});

test('inside somebody else’s transaction the result returns its notices instead of sending them', async () => {
  const { rail, log, tx } = world();
  const out = await rail.applyCollectionResult({ collectionId: 9, outcome: 'success', tx });
  assert.deepEqual(out.notices.map((n) => n.kind).sort(), ['bill.paid', 'payment.received']);
  assert.deepEqual(log.notices, [], '§54: a notice built inside an uncommitted transaction is not a notice');
});

test('a result found by the provider’s own reference records that reference when we had none', async () => {
  const { rail, log } = world({ collection: collectionRow({ collection_ref: null }) });
  const out = await rail.applyCollectionResult({
    collectionRef: 'col_777', provider: 'stub', outcome: 'failed', reason: 'insufficientfunds',
  });
  assert.equal(out.to, 'failed');
  assert.equal(log.collectionPatches[1].patch.collection_ref, 'col_777', 'the next redelivery can find this row by the same string');
});

// ------------------------------------------------------------------ the door

test('the result door exists only while the debit-order rail is the stub', () => {
  const router = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'Router.js'), 'utf8');
  const gate = router.indexOf("resolveMandateProvider() === 'stub'");
  assert.ok(gate > -1, 'the stub block is still what gates the simulated mandate rail');
  const at = router.indexOf('/internal/collections/:id(\\\\d+)/result', gate);
  assert.ok(at > -1, 'the collection result route is inside it, not beside it');
  const grant = router.indexOf('/internal/mandates/:id(\\\\d+)/grant', gate);
  assert.ok(grant > gate && at > grant, 'the grant and the result are the two doors the stub owns');

  const controller = fs.readFileSync(path.join(__dirname, '..', 'src', 'controllers', 'RentController.js'), 'utf8');
  assert.match(controller, /async collectionResult\(req, res, next\)/);
  assert.match(
    controller,
    /collectionResult[\s\S]{0,400}resolveMandateProvider\(\) !== 'stub'[\s\S]{0,200}HttpError\.forbidden/,
    'the handler re-checks the gate: a route table is not a security boundary',
  );
});
