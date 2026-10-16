'use strict';

/**
 * `holding_fee` is only first-class if EVERY list of kinds says so. The one place a kind is
 * decided is `Charge.KINDS`, and three others read it or shadow it: the db CHECK that portal's
 * charge must survive, the rejection message a caller is given, the billing lens a seeker is
 * shown (docs/hybrid-pricing-brief.md §7 — "show all fees up front" is a promise about the
 * page as much as the row), and the notice that goes out when the gateway confirms it.
 *
 * A kind added to the model and forgotten in one of those four reads as a charge that exists
 * in the ledger and nowhere a human can see it. `holding-fee-charge.test.js` drives the
 * internal path itself; this file keeps the four lists in step with it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { Charge } = require('../src/models/Charge');
const { Validators } = require('../src/core/Validators');
const { GatewayAdapter } = require('../src/gateways/GatewayAdapter');
const { ChargeService } = require('../src/services/ChargeService');
const { BillingService } = require('../src/services/BillingService');
const { WebhookService } = require('../src/services/WebhookService');

/** Exactly the body portal posts the moment one side accepts a price. */
const PORTAL_BODY = {
  user_id: 12,
  kind: 'holding_fee',
  amount_zar: 500,
  listing_id: 3,
  request_id: null,
  metadata: { negotiation_id: 4, application_id: 12, agreed_rent_zar: 6200 },
  initiate: true,
};

test('the model kind list is the schema CHECK list, in the same order', () => {
  const file = path.join(__dirname, '..', '..', '..', 'db', 'schema.sql');
  const named = fs.readFileSync(file, 'utf8')
    .match(/ADD CONSTRAINT charge_kind_check\s*\n?\s*CHECK \(kind IN \(([^)]*)\)\)/);
  assert.ok(named, 'schema.sql re-adds charge_kind_check by name');
  const fromSchema = named[1].split(',').map((k) => k.trim().replace(/'/g, ''));
  assert.deepEqual(Charge.KINDS, fromSchema, 'a kind the database allows and the model refuses is a charge no caller can raise');
});

test('a kind outside the list is refused, and the refusal names holding_fee', () => {
  const { errors } = Validators.internalCharge(PORTAL_BODY);
  assert.deepEqual(errors, {}, 'the internal path is the one documented path where a caller names the amount');
  // `booking_fee` was this test's example of a kind outside the list until it became a real kind
  // (docs/rent-payments-brief.md); the rule it guards is unchanged, so the example moved to
  // `maintenance_fee`, which stays unknown because a completed job is billed as `invoice`.
  const rejected = Validators.internalCharge({ ...PORTAL_BODY, kind: 'maintenance_fee' });
  assert.match(rejected.errors.kind, /must be one of/i);
  assert.match(rejected.errors.kind, /holding_fee/, 'the message we show a caller is the list the database enforces');
});

test('the held policy is shared with a deposit and not with an earned fee', () => {
  assert.equal(Charge.feePolicy('holding_fee'), 'none');
  assert.equal(Charge.isHeld('holding_fee'), true);
  assert.deepEqual(Charge.feeOf('holding_fee', 50000, 10), Charge.feeOf('deposit', 50000, 10),
    'both held kinds book no commission and no revenue');
  assert.equal(Charge.feeOf('application_fee', 50000, 10).platform_revenue_zar, '500.00',
    'held is not the default for a seeker payment — an application fee IS earned');
  assert.equal(Charge.feeOf('maintenance_fee', 50000, 10), null, 'an unknown kind has no policy at all');
});

test('a holding fee has its own gateway reference tag', () => {
  assert.equal(GatewayAdapter.referenceFor('holding_fee', 17, 'salt1234'), 'CFHF17SALT1234');
  assert.notEqual(GatewayAdapter.referenceFor('holding_fee', 17, 'salt1234'),
    GatewayAdapter.referenceFor('deposit', 17, 'salt1234'), 'a dashboard search for the fee must not find the deposit');
});

test('the seeker billing lens shows the holding fee it is being charged', () => {
  const lens = BillingService.roleLens({ id: 12, role: 'seeker' });
  assert.deepEqual(lens.primary_kinds, ['rent', 'application_fee', 'holding_fee', 'deposit']);
  assert.match(lens.blurb, /holding fee/i, '§7: the fee is named where the fee is listed');
  assert.equal(lens.show_rent, true, 'the guest side of the obligation rail is what this page is for');
  assert.equal(lens.rent_as, 'owing', 'a seeker sees rent as a balance to settle, never as income');
  const landlord = BillingService.roleLens({ id: 3, role: 'landlord' });
  assert.deepEqual(landlord.primary_kinds, ['plan', 'invoice', 'usage'],
    'a holding fee is a seeker charge, so it does not join the landlord lens');
  assert.equal(landlord.rent_as, 'collected', 'the same statements read from the other side');
  assert.equal(BillingService.roleLens({ id: 9, role: 'provider' }).show_rent, false,
    'a provider is neither billed rent nor owed it');
  assert.equal(BillingService.roleLens({ id: 1, role: 'staff' }).rent_as, 'both',
    'staff read the same ledger, so they see both directions of their own account');
  assert.equal(BillingService.roleLens({ id: 1, role: 'no_such_role' }).show_rent, false,
    'an unknown role gets no rent section rather than a guessed one');
});

test('a paid holding fee is announced as a holding fee, never as a deposit', () => {
  const row = {
    id: 7, user_id: 12, kind: 'holding_fee', amount_zar: '500.00', status: 'paid', listing_id: 3, receipt: {},
  };
  const notice = WebhookService.chargeNotice(row, 'paid');
  // The sentence is notify's to write (§53), so what this service guarantees is the kind and the facts
  // behind it: `payment.holding.paid` is the catalog entry whose copy says holding fee, and nothing in
  // this notice could make the engine call the money a deposit.
  assert.equal(notice.kind, 'payment.holding.paid');
  assert.equal(notice.vars.label, 'Holding fee');
  assert.doesNotMatch(JSON.stringify(notice), /deposit/i);
  assert.equal(notice.link, '/invoices/7');
  assert.ok(!notice.title && !notice.body, 'a title written here would override the catalog copy');
});

test('create refuses a kind the model does not know before any row exists', async () => {
  const seen = [];
  const service = new ChargeService({
    db: { withTransaction: async (fn) => fn({}) },
    config: { platformFeePct: 10, currency: 'ZAR' },
    logger: { info() {}, warn() {}, error() {}, child() { return this; } },
    gateway: { name: 'stub' },
    charges: { insert: async (target, values) => { seen.push(values); return { id: 7, ...values }; } },
    ledger: { insertHistory: async () => {}, insertEvent: async () => {} },
    payers: { ensure: async () => ({}) },
  });
  // This fixture used `booking_fee` as its "a kind we do not know", and `booking_fee` is a real kind
  // now (docs/rent-payments-brief.md), so the example moved rather than the rule: an unknown kind is
  // still refused before a row exists. `maintenance_fee` is the plausible-next-request that stays
  // unknown — money for a job is the `invoice` kind, and a second kind for the same flow would be a
  // second ledger of the same promise.
  await assert.rejects(
    service.create({ userId: 12, kind: 'maintenance_fee', amountCents: 50000, initiate: false }),
    /kind must be one of/,
  );
  assert.deepEqual(seen, [], 'a kind we cannot describe is never written to the ledger');
});
