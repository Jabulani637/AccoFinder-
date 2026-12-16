'use strict';

/**
 * The service fee, by payment type (docs/rent-payments-brief.md).
 *
 * "AccoFinder takes a fee when any payment goes through, on top of checkout" is one sentence that hides
 * two opposite mechanisms, and the difference is whose money moves:
 *
 *   commission — the fee is carved OUT of the amount that was already owed. The payer pays the face,
 *               the payee settles short. Used for `rent` and `invoice`, because a guest's rent payment
 *               must be exactly their rent and a host pays us for the privilege of collecting it.
 *   surcharge  — the fee is ADDED ON TOP of the face and both lines are shown before anyone confirms.
 *               Used for `booking_fee`, because the money belongs to the host and taking our cut out of
 *               it would silently shrink what they agreed to receive.
 *
 * These tests exist to keep those two from being confused — the mistake is one argument away and shows
 * up as somebody's money being the wrong number, which is the one class of bug a rental platform gets
 * argued about. `Charge.collectCents()` is the only place the decision is made, so this file tests it
 * there, then tests that the row written by `ChargeService.create()` agrees with it.
 */

const test = require('node:test');
const assert = require('node:assert');

const { Money } = require('../src/core/Money');
const { Charge } = require('../src/models/Charge');
const { ChargeService } = require('../src/services/ChargeService');
const { GatewayAdapter } = require('../src/gateways/GatewayAdapter');

const PCT = 10;

/** A ChargeService with everything but the maths stubbed: it records what `insert` was handed. */
function service(seen = []) {
  return new ChargeService({
    db: { withTransaction: async (fn) => fn({}) },
    config: { platformFeePct: PCT, currency: 'ZAR' },
    logger: { info() {}, warn() {}, error() {}, child() { return this; } },
    gateway: { name: 'stub' },
    charges: { insert: async (target, values) => { seen.push(values); return { id: 7, ...values }; } },
    ledger: { insertHistory: async () => {}, insertEvent: async () => {} },
    payers: { ensure: async () => ({}) },
  });
}

// ------------------------------------------------------------------- the two mechanisms

test('the fee comes OUT of rent and ON TOP of a booking — never the other way round', () => {
  const rent = Charge.feeOf('rent', Money.cents('5800.00'), PCT);
  assert.equal(rent.policy, 'commission');
  assert.equal(rent.face_zar, '5800.00', 'the guest was told 5 800 and the guest is charged 5 800');
  assert.equal(rent.gross_zar, '5800.00');
  assert.equal(rent.platform_fee_zar, '580.00');
  assert.equal(rent.net_zar, '5220.00', 'the host settles the rent less our share');

  const booking = Charge.feeOf('booking_fee', Money.cents('5800.00'), PCT);
  assert.equal(booking.policy, 'surcharge');
  assert.equal(booking.face_zar, '5800.00', 'the host still receives the 5 800 they agreed to');
  assert.equal(booking.gross_zar, '6380.00', 'the guest pays the fee as a second line, not as less rent');
  assert.equal(booking.platform_fee_zar, '580.00');
  assert.equal(booking.net_zar, '5800.00');

  // Same fee number, opposite direction — and each receipt is arithmetically self-describing, which is
  // what lets the receipt, the API and the outbox event print one breakdown instead of three guesses.
  for (const one of [rent, booking]) {
    assert.equal(
      Money.cents(one.net_zar) + Money.cents(one.platform_fee_zar),
      Money.cents(one.gross_zar),
      'what the payee receives plus what we keep is always what was collected'
    );
  }
});

test('collectCents asks the gateway for the face, except on a surcharge kind', () => {
  assert.equal(Charge.collectCents('rent', 580000, PCT), 580000);
  assert.equal(Charge.collectCents('invoice', 150000, PCT), 150000);
  assert.equal(Charge.collectCents('holding_fee', 50000, PCT), 50000, 'a held amount is never inflated');
  assert.equal(Charge.collectCents('deposit', 1200000, PCT), 1200000);
  assert.equal(Charge.collectCents('plan', 19900, PCT), 19900);
  assert.equal(Charge.collectCents('booking_fee', 580000, PCT), 638000);
});

test('a fee added on top is added once: the maths is pure and the stored number is the gate', async () => {
  const seen = [];
  const svc = service(seen);
  const face = Money.cents('2000.00');
  const first = await svc.create({ userId: 12, kind: 'booking_fee', amountCents: face, initiate: false });
  const second = await svc.create({ userId: 12, kind: 'booking_fee', amountCents: face, initiate: false });

  assert.equal(first.row.amountCents, 220000, 'R 2 000 + R 200');
  assert.equal(second.row.amountCents, 220000, 'a retry cannot compound the fee into R 2 420');
  assert.equal(Charge.receiptOfJson(first.row).fee.face_zar, '2000.00', 'the obligation is still on the receipt');

  // And the reference is deterministic per kind+id, which is what makes an outbound retry re-use one
  // gateway transaction instead of starting a second.
  assert.equal(
    ChargeService.referenceFor('booking_fee', 7),
    ChargeService.referenceFor('booking_fee', 7),
  );
  assert.match(ChargeService.referenceFor('booking_fee', 7), /^CFBK7/);
  assert.match(ChargeService.referenceFor('rent', 7), /^CFRT7/);
});

test('the row stores the collected amount and the receipt keeps both numbers', async () => {
  const seen = [];
  await service(seen).create({ userId: 12, kind: 'booking_fee', amountCents: 580000, initiate: false });
  const inserted = seen[0];
  assert.equal(inserted.amountCents, 638000, 'amount_zar is what the gateway holds, so webhook and refund read it');

  const fee = Charge.receiptOfJson({ receipt: inserted.receipt }).fee;
  assert.equal(fee.face_zar, '5800.00');
  assert.equal(fee.gross_zar, '6380.00');
  assert.equal(fee.policy, 'surcharge');

  // Shaping the stored row must not re-derive a second, different fee.
  const shaped = Charge.fromRow({
    id: 7, user_id: 12, kind: 'booking_fee', amount_zar: '6380.00', status: 'pending', receipt: inserted.receipt,
  });
  assert.equal(shaped.fee.face_zar, '5800.00', 'the stored receipt is the source of truth, not a re-run');
});

test('a rent payment never carries a surcharge the guest has to read', async () => {
  const seen = [];
  await service(seen).create({ userId: 12, kind: 'rent', amountCents: 580000, initiate: false });
  const fee = Charge.receiptOfJson({ receipt: seen[0].receipt }).fee;
  assert.equal(seen[0].amountCents, 580000);
  assert.equal(fee.gross_zar, fee.face_zar, 'the guest\'s number is the rent, full stop');
  assert.notEqual(fee.platform_fee_zar, '0.00', 'and we are still paid — out of the host\'s settlement');
});

// ------------------------------------------------------------------------ boundaries

test('fee maths is cents-exact, half-up, and zero-fee honest', () => {
  assert.deepEqual(Money.surcharge(3333, 10), { face_cents: 3333, fee_cents: 333, gross_cents: 3666, fee_pct: 10 });
  assert.equal(Money.surcharge(3335, 10).fee_cents, 334, 'half-up away from zero, never banker\'s');
  assert.equal(Charge.feeOf('booking_fee', 3333, 0).platform_fee_zar, '0.00');
  assert.equal(Charge.collectCents('booking_fee', 3333, 0), 3333, 'a zero percent fee changes nothing');
  assert.equal(Charge.collectCents('booking_fee', 3333, NaN), 3333, 'a broken config value cannot invent a fee');
});

test('an unknown kind has no policy at all, so nothing can be charged for it', () => {
  assert.equal(Charge.feePolicy('maintenance_fee'), null);
  assert.equal(Charge.feeOf('maintenance_fee', 1000, PCT), null);
  assert.equal(Charge.collectCents('maintenance_fee', 1000, PCT), 1000, 'and the face is returned untouched');
});

test('every fee-bearing kind is a kind the database will accept', () => {
  // A policy naming a kind outside KINDS is a charge no caller can ever raise: `charge_kind_check`
  // rejects the row before the fee maths matters. This is the parity test that keeps the three lists
  // (schema CHECK, KINDS, policy lists) from drifting apart one feature at a time.
  for (const kind of [...Charge.COMMISSION_KINDS, ...Charge.SURCHARGE_KINDS]) {
    assert.ok(Charge.KINDS.includes(kind), `${kind} has a fee policy but is not a charge kind`);
  }
  assert.deepEqual(
    Charge.KINDS.filter((k) => Charge.feePolicy(k) === 'none').sort(),
    ['application_fee', 'deposit', 'holding_fee', 'plan', 'usage', 'hosting_fee'].sort(),
    'the kinds with no fee are exactly the ones whose face is already platform money or held money'
  );
});

test('the held kinds still book no revenue, and joining fee lists did not change that', () => {
  for (const kind of ['deposit', 'holding_fee']) {
    const fee = Charge.feeOf(kind, 50000, PCT);
    assert.equal(fee.policy, 'none');
    assert.equal(fee.platform_fee_zar, '0.00');
    assert.equal(fee.platform_revenue_zar, '0.00', 'money we are looking after is not money we have earned');
    assert.equal(fee.net_zar, '500.00', 'and none of it is taken away');
  }
  // application_fee stays fee-free for the same reason in the other direction: its whole face amount is
  // the platform's charge, so a fee "on top" would be charging twice for one act.
  assert.equal(Charge.feeOf('application_fee', 15000, PCT).platform_fee_zar, '0.00');
});

test('a gateway reference is not ambiguous between a rent charge and a job invoice', () => {
  const kinds = Charge.KINDS.map((k) => GatewayAdapter.referenceFor(k, 1, 'samesalt12'));
  assert.equal(new Set(kinds).size, kinds.length, 'two kinds sharing a prefix would make a dashboard search lie');
});
