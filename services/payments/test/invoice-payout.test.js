'use strict';

/**
 * A host pays a provider's invoice → the provider gets paid, once, for the right amount.
 *
 * This is the shortest path in the feature and the easiest one to get wrong, because the platform's cut is
 * computed by two different pieces of code: once when the charge is created (`Charge.feeOf`, into
 * `charge.receipt.fee`) and once when the payout row is queued. If the second one recalculated from
 * `CF_PLATFORM_FEE_PCT`, then an operator who raised the percentage between the payment and the webhook
 * would take a new cut out of money the host was charged under the old one — and the two numbers would
 * disagree in the ledger forever. So `createFromCharge` COPIES the recorded trail, and this file is what
 * pins that:
 *
 *   • the fee is applied once — the payout's net is the charge's own `net_zar`, and a service configured
 *     at 15 % still pays the 90 % a 10 % invoice recorded;
 *   • one payout per charge — a redelivered `charge.success` reports the payout that exists and writes
 *     nothing new, because `charge_id` is the only key that survives a retry;
 *   • the payee comes out of `receipt.meta.provider_user_id` and nowhere else — payments does not read
 *     `maintenance.*`, so a job reassigned after the invoice was raised cannot move the money;
 *   • a payout whose arithmetic cannot be established is NOT created, and the reason is logged: telling a
 *     provider "paid" when the numbers did not add up is worse than leaving them owed.
 *
 * As every test in this service, no Postgres and no HTTP: in-memory stand-ins for the repositories, plus
 * one real `WebhookService.ingest()` driven through them, because which kinds reach `createFromCharge` is
 * a rule the method alone cannot prove. `db/schema.sql` is read as bytes: an `ON CONFLICT (charge_id)`
 * insert is a runtime error waiting to happen if the unique index is not actually there.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { Money } = require('../src/core/Money');
const { Payout } = require('../src/models/Payout');
const { Charge } = require('../src/models/Charge');
const { PayoutRepo } = require('../src/repositories/PayoutRepo');
const { PayoutService } = require('../src/services/PayoutService');
const { WebhookService } = require('../src/services/WebhookService');

const SCHEMA = path.join(__dirname, '..', '..', '..', 'db', 'schema.sql');

const FEE_PCT = 10;
const GROSS_CENTS = 100000; // R 1 000.00 — the agreed quote for the job
const HOST = 12;
const PROVIDER = 55;
const JOB = 7;

/** The charge row exactly as ChargeService writes it: face amount in, recorded fee + meta in the receipt. */
function invoiceCharge(over = {}) {
  return {
    id: 41,
    user_id: HOST,                                 // the host, who paid
    kind: 'invoice',
    amount_zar: Money.sql(Charge.collectCents('invoice', GROSS_CENTS, FEE_PCT)),
    request_id: JOB,                               // the job
    status: 'pending',
    receipt: {
      meta: { provider_user_id: PROVIDER, note: 'geyser repair' },
      fee: Charge.feeOf('invoice', GROSS_CENTS, FEE_PCT),
    },
    created_at: '2026-10-01T08:00:00.000Z',
    updated_at: '2026-10-01T08:00:00.000Z',
    ...over,
  };
}

/** The stand-in ledger: everything written, in order, so "nothing new" is an assertion and not a hope. */
function fakeLedger() {
  const writes = { history: [], events: [] };
  return {
    writes,
    insertHistory: async (target, row) => { writes.history.push(row); },
    insertEvent: async (target, row) => { writes.events.push(row); return { id: writes.events.length }; },
  };
}

/**
 * `payments.payout` as the partial unique index behaves: `rows` is keyed by `charge_id`, an insert for a
 * charge that already has one returns no row, and reads come back as pg rows. `staleReads` answers that many
 * reads with "nothing here" — which is how two deliveries of one payment can both get as far as inserting.
 */
function fakePayouts({ staleReads = 0 } = {}) {
  const rows = new Map();
  const calls = { findByCharge: [], insertAttempts: 0, nextId: 90 };
  let missed = 0;
  return {
    rows,
    calls,
    findByCharge: async ({ chargeId }) => {
      calls.findByCharge.push(Number(chargeId));
      if (missed < staleReads) { missed += 1; return null; }
      return rows.get(Number(chargeId)) || null;
    },
    insert: async (target, values) => {
      calls.insertAttempts += 1;
      const chargeId = values.chargeId === null || values.chargeId === undefined ? null : Number(values.chargeId);
      if (chargeId !== null && rows.has(chargeId)) return null;
      const row = {
        id: (calls.nextId += 1),
        user_id: Number(values.userId),
        amount_zar: Money.sql(values.amountCents),
        status: 'pending',
        bank_ref: values.bankRef ? String(values.bankRef) : null,
        gateway_ref: null,
        charge_id: chargeId,
        note: values.note,
        created_at: new Date('2026-10-01T09:00:00.000Z'),
        updated_at: new Date('2026-10-01T09:00:00.000Z'),
      };
      if (chargeId !== null) rows.set(chargeId, row);
      return row;
    },
    /** A payout that exists but that this delivery cannot see — the rolled-back-transaction case. */
    prime(row) { rows.set(Number(row.charge_id), row); return row; },
  };
}

function payoutService({ payouts, ledger, platformFeePct = FEE_PCT, errors = [] } = {}) {
  return new PayoutService({
    db: { withTransaction: async (fn) => fn({}) },
    config: { platformFeePct, currency: 'ZAR' },
    logger: { info() {}, warn() {}, error(message) { errors.push(message); }, child() { return this; } },
    gateway: { name: 'stub' },
    payouts: payouts || fakePayouts(),
    ledger: ledger || fakeLedger(),
    identity: { user: async () => null, displayName: () => 'Someone' },
  });
}

// ------------------------------------------------------------------ the arithmetic

test('a charge-funded payout copies the fee the charge recorded, it does not re-cut it', async () => {
  const payouts = fakePayouts();
  const ledger = fakeLedger();
  // 15 % is what the operator had set it to by the time the webhook arrived. The invoice was raised at 10 %,
  // so the provider must still receive the 90 % the host's payment was split into.
  const service = payoutService({ payouts, ledger, platformFeePct: 15 });

  const out = await service.createFromCharge({}, { chargeRow: invoiceCharge() });

  assert.equal(out.created, true, 'a well-formed paid invoice queues a payout');
  assert.equal(out.already, false);
  assert.equal(out.skipped, null);
  assert.equal(out.payee_user_id, PROVIDER, 'the payee is the user the charge names, not the one who paid');
  assert.equal(out.net_cents, 90000, "R 900.00 — the charge's own net_zar, not 85 % of R 1 000.00");
  assert.equal(out.trail.platform_fee_zar, '100.00');
  assert.equal(out.trail.pct, 10, 'the percentage recorded when the invoice was raised');

  assert.equal(payouts.calls.insertAttempts, 1);
  const row = payouts.rows.get(41);
  assert.equal(row.user_id, PROVIDER);
  assert.equal(row.charge_id, 41, 'the payout records the charge that funded it');
  assert.equal(row.amount_zar, '1000.00', 'amount_zar stays the gross the host was charged');
  assert.equal(row.status, 'pending', 'queued, not sent: only a gateway event moves this');

  assert.equal(ledger.writes.history.length, 1);
  assert.equal(ledger.writes.history[0].table, 'payout');
  assert.equal(ledger.writes.history[0].fromState, null);
  assert.equal(ledger.writes.events[0].type, 'payout.created');
  assert.equal(ledger.writes.events[0].payload.charge_id, 41, 'the feed can answer which payment this was');
  assert.equal(ledger.writes.events[0].payload.net_zar, 900);
});

test('the note a charge-funded payout writes is the sentence feeFromNote reads back', async () => {
  const payouts = fakePayouts();
  const out = await payoutService({ payouts }).createFromCharge({}, { chargeRow: invoiceCharge() });

  const note = payouts.rows.get(41).note;
  assert.equal(note, `job #${JOB} · gross R1000.00 · platform fee R100.00 (10%) · net paid R900.00 · geyser repair`);

  const parsed = Payout.feeFromNote(note);
  assert.equal(parsed.pct, 10, 'the percentage survives the round trip');
  assert.equal(parsed.gross_zar, '1000.00');
  assert.equal(parsed.net_zar, '900.00');
  assert.equal(out.trail.net_zar, parsed.net_zar, 'the trail on the event and the trail in the row are one trail');
});

test('fromChargeFee refuses numbers that do not add up instead of inventing a payout', () => {
  const fee = Charge.feeOf('invoice', GROSS_CENTS, FEE_PCT);

  assert.equal(Payout.fromChargeFee({ fee: null, grossCents: GROSS_CENTS }), null, 'no recorded fee at all');
  assert.equal(Payout.fromChargeFee({ fee: { ...fee, net_zar: null }, grossCents: GROSS_CENTS }), null);
  assert.equal(
    Payout.fromChargeFee({ fee, grossCents: GROSS_CENTS + 1 }),
    null,
    'a fee trail describing a different amount than the charge holds'
  );
  assert.equal(
    Payout.fromChargeFee({ fee: { ...fee, net_zar: '950.00' }, grossCents: GROSS_CENTS }),
    null,
    'fee + net must equal the gross exactly — R100 + R950 is not R1 000.00'
  );

  const ok = Payout.fromChargeFee({ fee, grossCents: GROSS_CENTS, request_id: JOB, note: 'x' });
  assert.equal(ok.fee_cents + ok.net_cents, ok.gross_cents);
});

test('a payout with nobody to pay, or of the wrong kind, is skipped and said out loud', async () => {
  const cases = [
    {
      name: 'no payee recorded',
      charge: invoiceCharge({ receipt: { meta: { note: 'geyser repair' }, fee: Charge.feeOf('invoice', GROSS_CENTS, FEE_PCT) } }),
      why: /no provider_user_id/,
      logs: true,
    },
    {
      name: 'a payee that is not an id',
      charge: invoiceCharge({ receipt: { meta: { provider_user_id: '0' }, fee: Charge.feeOf('invoice', GROSS_CENTS, FEE_PCT) } }),
      why: /no provider_user_id/,
      logs: true,
    },
    {
      name: 'no fee trail',
      charge: invoiceCharge({ receipt: { meta: { provider_user_id: PROVIDER } } }),
      why: /no fee trail/,
      logs: true,
    },
    { name: 'a rent charge', charge: invoiceCharge({ kind: 'rent' }), why: /not an invoice/, logs: false },
    { name: 'a charge with no id', charge: invoiceCharge({ id: null }), why: /no id/, logs: false },
  ];

  for (const testCase of cases) {
    const payouts = fakePayouts();
    const ledger = fakeLedger();
    const errors = [];
    const out = await payoutService({ payouts, ledger, errors }).createFromCharge({}, { chargeRow: testCase.charge });

    assert.equal(out.created, false, `${testCase.name}: no payout row`);
    assert.equal(out.already, false, `${testCase.name}: and none found either`);
    assert.equal(out.row, null, `${testCase.name}: nothing to report`);
    assert.match(out.skipped, testCase.why, `${testCase.name}: says why`);
    assert.equal(payouts.calls.insertAttempts, 0, `${testCase.name}: the insert never happened`);
    assert.equal(ledger.writes.history.length, 0, `${testCase.name}: no trail for money that does not exist`);
    assert.equal(ledger.writes.events.length, 0, `${testCase.name}: no event either`);
    if (testCase.logs) {
      assert.equal(errors.length, 1, `${testCase.name}: logged once`);
      assert.match(errors[0], /nothing was paid out/, `${testCase.name}: the log says the provider went unpaid`);
    } else {
      assert.equal(errors.length, 0, `${testCase.name}: not an alarm, this charge was never meant to fund one`);
    }
  }
});

test('a redelivered payment reports the payout that exists and writes nothing new', async () => {
  const payouts = fakePayouts();
  const ledger = fakeLedger();
  const service = payoutService({ payouts, ledger });

  const first = await service.createFromCharge({}, { chargeRow: invoiceCharge() });
  const second = await service.createFromCharge({}, { chargeRow: invoiceCharge() });

  assert.equal(first.created, true);
  assert.equal(second.created, false, 'the second delivery creates nothing');
  assert.equal(second.already, true, 'and says which one it found');
  assert.equal(Number(second.row.id), Number(first.row.id), 'the same payout, both times');
  assert.equal(second.net_cents, 90000, 'read back off the existing row, not recomputed');
  assert.deepEqual(payouts.calls.findByCharge, [41, 41], 'both deliveries asked the same question');
  assert.equal(payouts.calls.insertAttempts, 1, 'and the pre-read is what kept the second one from writing');
  assert.equal(payouts.rows.size, 1, 'one row');
  assert.equal(ledger.writes.history.length, 1, 'a duplicate writes no second trail');
  assert.equal(ledger.writes.events.length, 1, 'and no second event');
});

test('an insert that loses the race to the unique index reports the winner', async () => {
  // Both deliveries read "no payout yet" — a snapshot taken before the other committed — so the pre-read
  // cannot be the guard. This is the case the index exists for.
  const payouts = fakePayouts({ staleReads: 2 });
  const service = payoutService({ payouts });
  const first = await service.createFromCharge({}, { chargeRow: invoiceCharge() });
  const second = await service.createFromCharge({}, { chargeRow: invoiceCharge() });

  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.already, true);
  assert.equal(second.payee_user_id, PROVIDER);
  assert.ok(second.row, 'found the row the index left behind');
  assert.equal(Number(second.row.id), Number(first.row.id));
  assert.equal(payouts.calls.insertAttempts, 2, 'both really tried');
  assert.equal(payouts.rows.size, 1, 'and only one exists');
});

test('a payout row that exists but cannot be read back is said, not assumed', async () => {
  // The index stops the insert, and every read misses — the row belongs to a transaction that has not
  // committed yet. `already: true` would tell ops "this payment is paid out" off a row nobody can see.
  const payouts = fakePayouts({ staleReads: 99 });
  payouts.prime({
    id: 91, user_id: PROVIDER, charge_id: 41, amount_zar: '1000.00', status: 'pending', note: '',
  });
  const out = await payoutService({ payouts }).createFromCharge({}, { chargeRow: invoiceCharge() });

  assert.equal(out.created, false);
  assert.equal(out.already, false, 'it did not find one, so it cannot claim to have');
  assert.equal(out.row, null);
  assert.match(out.skipped, /disappeared/);
  assert.equal(payouts.calls.insertAttempts, 1, 'the insert was still attempted, and still stopped');
});

// ------------------------------------------------------------------ the webhook branch

/**
 * `ingest()` for real, over fakes: the delivery walks `pending → auth → paid` (two hops, because a
 * `charge.success` that arrives while the row is still `pending` must survive the missing `auth` webhook)
 * and then decides what the money bought.
 */
function webhookDrive({ chargeRow, payoutSvc = null, rentSvc = null, errors = [] }) {
  const service = new WebhookService({
    db: { withTransaction: async (fn) => fn({}) },
    config: { platformFeePct: FEE_PCT, currency: 'ZAR' },
    logger: { info() {}, warn() {}, error(message) { errors.push(message); }, child() { return this; } },
    gateway: {
      name: 'stub',
      verifyWebhook: () => ({ valid: true }),
      normalizeEvent: (body) => ({ type: body.event, event_id: body.id, source: 'stub', data: body.data }),
    },
    charges: {
      find: async () => chargeRow,
      byGatewayRef: async () => null,
      byGatewayTxn: async () => null,
      mergeReceipt: async () => chargeRow,
      transition: async (target, { chargeId, to }) => ({ ...chargeRow, id: chargeId, status: to }),
    },
    payouts: {},
    subscriptions: {},
    ledger: {
      recordEvent: async () => ({ duplicate: false, id: 1 }),
      insertHistory: async () => {},
      insertEvent: async () => ({ id: 1 }),
    },
    subscriptionsSvc: {},
    payoutSvc,
    rent: rentSvc,
  });
  return { service, errors };
}

const successDelivery = {
  event: 'charge.success',
  id: 'evt_1',
  data: { metadata: { charge_id: 41 }, reference: 'CFCH41', amount: GROSS_CENTS, status: 'success' },
};

test('a paid invoice charge queues exactly one payout, inside the delivery', async () => {
  const seen = [];
  const { service } = webhookDrive({
    chargeRow: invoiceCharge(),
    payoutSvc: {
      createFromCharge: async (target, { chargeRow, actor }) => {
        seen.push({ kind: chargeRow.kind, status: chargeRow.status, actor });
        return {
          created: true, already: false, net_cents: 90000, trail: null, payee_user_id: PROVIDER, skipped: null,
          row: { id: 91, user_id: PROVIDER, status: 'pending', charge_id: 41, note: '' },
        };
      },
    },
  });

  const out = await service.ingest({ body: successDelivery, internalTokenMatches: true });

  assert.equal(seen.length, 1, 'the invoice branch ran once');
  assert.equal(seen[0].kind, 'invoice');
  assert.equal(seen[0].status, 'paid', 'after the charge itself was paid');
  assert.match(seen[0].actor, /webhook/, 'the trail says the gateway said so');

  const payoutChange = out.changes.find((c) => c.table === 'payout');
  assert.ok(payoutChange, 'the delivery report names the payout it queued');
  assert.equal(payoutChange.id, 91);
  assert.equal(payoutChange.from, null, 'a brand-new payout has no from-state');
  assert.equal(payoutChange.to, 'pending');
});

test('a payout that was already there is reported as the payout this payment funded', async () => {
  const { service } = webhookDrive({
    chargeRow: invoiceCharge(),
    payoutSvc: {
      createFromCharge: async () => ({
        created: false, already: true, net_cents: 90000, trail: null, payee_user_id: PROVIDER, skipped: null,
        row: { id: 91, user_id: PROVIDER, status: 'in_transit', charge_id: 41, note: '' },
      }),
    },
  });
  const out = await service.ingest({ body: successDelivery, internalTokenMatches: true });
  const payoutChange = out.changes.find((c) => c.table === 'payout');
  assert.equal(payoutChange.from, 'in_transit', 'a redelivery shows the state the payout is actually in');
  assert.equal(payoutChange.to, 'in_transit');
});

test('a paid rent charge settles a bill and funds no payout', async () => {
  let rentCalls = 0;
  let payoutCalls = 0;
  const { service } = webhookDrive({
    chargeRow: invoiceCharge({
      kind: 'rent',
      receipt: { meta: { provider_user_id: PROVIDER }, fee: Charge.feeOf('rent', GROSS_CENTS, FEE_PCT) },
    }),
    rentSvc: {
      settleCharge: async () => { rentCalls += 1; return { bill_id: 12, from: 'open', to: 'paid' }; },
    },
    payoutSvc: { createFromCharge: async () => { payoutCalls += 1; return PayoutService.noPayout('unreachable', null); } },
  });

  const out = await service.ingest({ body: successDelivery, internalTokenMatches: true });

  assert.equal(rentCalls, 1, 'rent goes to the obligation rail');
  assert.equal(payoutCalls, 0, 'and never reaches the provider payout branch');
  assert.ok(out.changes.some((c) => c.table === 'bill'), 'the bill move is what the delivery reports');
});

test('a paid invoice with no payout rail wired is an error, not a silent hole', async () => {
  const { service, errors } = webhookDrive({ chargeRow: invoiceCharge(), payoutSvc: null });
  const out = await service.ingest({ body: successDelivery, internalTokenMatches: true });

  assert.equal(out.changes.some((c) => c.table === 'payout'), false);
  assert.equal(errors.length, 1, 'the log says the platform kept its fee and nobody was paid');
  assert.match(errors[0], /no payout rail wired/);
});

test('a skipped payout is warned about as well as put in the delivery report', async () => {
  const warnings = [];
  const service = new WebhookService({
    db: { withTransaction: async (fn) => fn({}) },
    config: { platformFeePct: FEE_PCT, currency: 'ZAR' },
    logger: {
      info() {}, warn(message) { warnings.push(message); }, error() {}, child() { return this; },
    },
    gateway: {
      name: 'stub',
      verifyWebhook: () => ({ valid: true }),
      normalizeEvent: (body) => ({ type: body.event, event_id: body.id, source: 'stub', data: body.data }),
    },
    charges: {
      find: async () => invoiceCharge(),
      byGatewayRef: async () => null,
      byGatewayTxn: async () => null,
      mergeReceipt: async () => invoiceCharge(),
      transition: async (target, { chargeId, to }) => ({ ...invoiceCharge(), id: chargeId, status: to }),
    },
    payouts: {},
    subscriptions: {},
    ledger: { recordEvent: async () => ({ duplicate: false, id: 1 }), insertHistory: async () => {}, insertEvent: async () => ({ id: 1 }) },
    subscriptionsSvc: {},
    rent: null,
    payoutSvc: {
      createFromCharge: async () => PayoutService.noPayout('charge #41 records no provider_user_id in its receipt meta', null),
    },
  });

  const out = await service.ingest({ body: successDelivery, internalTokenMatches: true });
  assert.equal(out.changes.some((c) => c.table === 'payout'), false, 'nothing was queued, so nothing is claimed');
  assert.equal(warnings.length, 1, 'and the delivery says it did not do it');
  assert.match(warnings[0], /funded no payout/);
});

// ------------------------------------------------------------------ the shape + the schema

test('PayoutRepo reads and writes charge_id, because ON CONFLICT can only name what it inserts', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'repositories', 'PayoutRepo.js'), 'utf8');
  const columns = /const PAYOUT_COLUMNS = `([^`]*)`/.exec(source);
  assert.ok(columns, 'PayoutRepo declares its column list once');
  assert.match(columns[1], /\bcharge_id\b/, 'charge_id is selected — otherwise every read returns it as undefined');
  assert.match(source, /INSERT INTO payments\.payout \([^)]*charge_id[^)]*\)/s, 'and inserted');
  assert.match(source, /ON CONFLICT \(charge_id\) WHERE charge_id IS NOT NULL DO NOTHING/, 'a duplicate charge_id is a null row, not a thrown delivery');
  assert.match(source, /async findByCharge/, 'the pre-read exists');
});

test('the database, not the code, is what guarantees one payout per charge', () => {
  const sql = fs.readFileSync(SCHEMA, 'utf8');
  assert.match(
    sql,
    /CREATE UNIQUE INDEX IF NOT EXISTS payout_one_per_charge\s*\n?\s*ON payments\.payout \(charge_id\) WHERE charge_id IS NOT NULL/,
    'the partial unique index the insert arbitrates against'
  );
  assert.match(sql, /ALTER TABLE payments\.payout\s+ADD COLUMN IF NOT EXISTS charge_id BIGINT/);
  // Partial on purpose: a payout a peer raised directly has no charge, and must not collide with another.
  assert.doesNotMatch(sql, /CREATE UNIQUE INDEX[^)]*ON payments\.payout \(charge_id\)(?! WHERE)/s);
});

test('the payout API shape carries charge_id, and a peer-raised payout says it has none', () => {
  const row = {
    id: 91, user_id: PROVIDER, amount_zar: '1000.00', status: 'pending', charge_id: 41,
    note: `job #${JOB} · gross R1000.00 · platform fee R100.00 (10%) · net paid R900.00`,
    bank_ref: null, gateway_ref: null,
    created_at: '2026-10-01T09:00:00.000Z', updated_at: '2026-10-01T09:00:00.000Z',
  };
  const json = Payout.fromRow(row);
  assert.equal(json.charge_id, 41);
  assert.equal(json.fee.net_zar, '900.00');
  assert.equal(json.can_move_to.join(','), 'in_transit');

  assert.equal(Payout.fromRow({ ...row, charge_id: null }).charge_id, null);
  assert.equal(Payout.fromRow({ ...row, charge_id: undefined }).charge_id, null, 'pg giving no column is not a 0');
});

test('noteOf is the only writer of the commission sentence, and split() goes through it', () => {
  const split = Payout.split({ grossCents: GROSS_CENTS, feePct: FEE_PCT, request_id: JOB, note: 'from a peer' });
  const copied = Payout.fromChargeFee({
    fee: Charge.feeOf('invoice', GROSS_CENTS, FEE_PCT),
    grossCents: GROSS_CENTS,
    request_id: JOB,
    note: 'from a peer',
  });
  assert.equal(copied.note, split.note, 'both paths write the same sentence in the same order');
  assert.deepEqual(copied.trail, split.trail, 'and the same numbers, when the percentage has not moved');
});
