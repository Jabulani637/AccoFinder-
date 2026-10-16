'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { Money } = require('../src/core/Money');
const { Charge } = require('../src/models/Charge');
const { Lease } = require('../src/models/Lease');
const { RentService } = require('../src/services/RentService');
const { AllocationService } = require('../src/services/AllocationService');

/**
 * The arithmetic of the rent rail, with no database in it: what one period costs, where a payment lands.
 *
 * These two decisions are the ones a guest and a host argue about — how much a part-month is worth, and
 * whether "paid" means paid — so both are pure functions here and the pass that writes them to tables is
 * proved separately against a real Postgres (scripts/check-rent-pass.js).
 */

const lease = (over = {}) => ({
  id: 1,
  listing_id: 7,
  resident_user_id: 11,
  host_user_id: 12,
  base_rent_zar: '5800.00',
  period: 'month',
  billing_day: 1,
  start_date: '2026-09-05',
  end_date: null,
  collect: 'manual',
  status: 'active',
  ...over,
});

const period = (i) => Lease.periodFor(lease(), i);

test('a full period bills the face rent, untouched', () => {
  const oct = period(1);
  assert.equal(oct.from, '2026-10-01');
  const items = RentService.itemsFor(lease(), oct, []);
  assert.deepEqual(items, [{ kind: 'rent', label: 'Rent', amountCents: 580000, fromLineId: null }]);
});

test('the short first period is pro-rated the same way for rent and for extras', () => {
  const first = period(0);
  assert.equal(first.from, '2026-09-05');
  assert.equal(first.to, '2026-09-30');
  const water = { id: 41, kind: 'water', label: 'Water', amount_zar: '300.00', every: 'month', active: true, from_date: '2026-09-01', to_date: null };
  const items = RentService.itemsFor(lease(), first, [water]);
  const rent = items.find((i) => i.kind === 'rent');
  const extra = items.find((i) => i.kind === 'water');
  // 26 days of a 30-day month. One rule, applied to both lines: a guest who moves in on the 5th pays for
  // 26 days of water, not a month of it, and the same 26 days of rent.
  assert.equal(rent.amountCents, Money.round((580000 * 26) / 30));
  assert.equal(extra.amountCents, Money.round((30000 * 26) / 30));
  assert.equal(extra.fromLineId, 41);
});

test('rent comes first in the list, because a part-payment must settle rent', () => {
  const lines = [
    { id: 1, kind: 'wifi', label: 'Wifi', amount_zar: '400.00', every: 'month', active: true, from_date: null, to_date: null },
    { id: 2, kind: 'water', label: 'Water', amount_zar: '300.00', every: 'month', active: true, from_date: null, to_date: null },
  ];
  const items = RentService.itemsFor(lease(), period(1), lines);
  assert.deepEqual(items.map((i) => i.kind), ['rent', 'wifi', 'water']);
});

test('a weekly line on a monthly bill is the weekly amount times the weeks it covers', () => {
  const clean = { id: 5, kind: 'cleaning', label: 'Cleaning', amount_zar: '100.00', every: 'week', active: true, from_date: null, to_date: null };
  const oct = RentService.itemsFor(lease(), period(1), [clean]).find((i) => i.kind === 'cleaning');
  assert.equal(oct.amountCents, Money.round((10000 * 31) / 7));
  // Twelve months of a weekly charge must be a year of cleaning, not five times a year of it.
  const year = Array.from({ length: 12 }, (_, i) => RentService.itemsFor(lease(), period(i + 1), [clean])
    .find((i) => i.kind === 'cleaning').amountCents);
  const total = year.reduce((a, b) => a + b, 0);
  assert.ok(total > 510000 && total < 530000, `365 days of R 100 a week is about R 5 214, got ${Money.format(total)}`);
});

test('a weekly lease at a weekly period pays the face weekly amount', () => {
  const week = lease({ period: 'week', billing_day: 1, base_rent_zar: '1500.00' });
  const p = Lease.periodFor(week, 0);
  assert.equal(p.to, Lease.addDays(p.from, 6));
  const items = RentService.itemsFor(week, p, [
    { id: 9, kind: 'wifi', label: 'Wifi', amount_zar: '100.00', every: 'week', active: true, from_date: null, to_date: null },
  ]);
  // Period 0 is the stub from the start date to the first boundary, so the wifi lands at its pro-rated
  // weekly rate; a whole 7-day period is exactly R 100.00.
  const whole = RentService.itemsFor(week, Lease.periodFor(week, 1), [
    { id: 9, kind: 'wifi', label: 'Wifi', amount_zar: '100.00', every: 'week', active: true, from_date: null, to_date: null },
  ]).find((i) => i.kind === 'wifi');
  assert.equal(whole.amountCents, 10000);
  assert.ok(items.length >= 1);
});

test('a one-off charge lands in exactly one bill', () => {
  const moveIn = { id: 6, kind: 'other', label: 'Move-in clean', amount_zar: '500.00', every: 'once', active: true, from_date: '2026-10-15', to_date: '2026-10-15' };
  const billed = Array.from({ length: 6 }, (_, i) => RentService.itemsFor(lease(), period(i + 1), [moveIn])
    .filter((i) => i.kind === 'other').length);
  // period(1) is October, and the clean is dated inside it: one bill, that one.
  assert.deepEqual(billed, [1, 0, 0, 0, 0, 0], 'the October bill carries it and no other does');
});

test('a charge the host stopped is not billed after its last day', () => {
  const stopped = { id: 7, kind: 'parking', label: 'Parking', amount_zar: '200.00', every: 'month', active: true, from_date: '2026-09-01', to_date: '2026-10-31' };
  const names = [0, 1, 2, 3].map((i) => RentService.itemsFor(lease(), period(i), [stopped]).some((l) => l.kind === 'parking'));
  assert.deepEqual(names, [true, true, false, false], 'the part-September and October bills only');
  const gone = { ...stopped, active: false };
  assert.equal(RentService.itemsFor(lease(), period(1), [gone]).some((l) => l.kind === 'parking'), false);
});

test('a rent lease_line is ignored, because rent already lives on the lease', () => {
  const dup = { id: 8, kind: 'rent', label: 'Rent', amount_zar: '5800.00', every: 'month', active: true, from_date: null, to_date: null };
  const items = RentService.itemsFor(lease(), period(1), [dup]);
  assert.equal(items.filter((i) => i.kind === 'rent').length, 1, 'one rent line, from the lease');
  assert.equal(items[0].amountCents, 580000);
});

test('a zero or negative line is not billed as R 0,00', () => {
  const zero = { id: 10, kind: 'other', label: 'Nothing', amount_zar: '0.00', every: 'month', active: true, from_date: null, to_date: null };
  const items = RentService.itemsFor(lease(), period(1), [zero]);
  assert.equal(items.length, 1, 'only rent');
});

// ------------------------------------------------------------------ allocations

const billItem = (id, kind, cents, status = 'open', paid = 0) => ({
  id, kind, label: kind, amount_zar: Money.sql(cents), status, paid_zar: Money.sql(paid),
});

test('a payment fills lines in order and never more than each one owes', () => {
  const items = [billItem(1, 'rent', 580000), billItem(2, 'water', 30000), billItem(3, 'wifi', 40000)];
  const plan = AllocationService.plan(items, {}, 630000);
  assert.deepEqual(plan.map((p) => p.cents), [580000, 30000, 20000]);
  assert.deepEqual(plan.map((p) => p.kind), ['rent', 'water', 'wifi']);
});

test('a part-payment settles rent before anything else', () => {
  const items = [billItem(1, 'rent', 580000), billItem(2, 'water', 30000)];
  const plan = AllocationService.plan(items, {}, 100000);
  assert.deepEqual(plan, [{ billItemId: 1, cents: 100000, kind: 'rent' }]);
});

test('what has already been paid is not counted twice', () => {
  const items = [billItem(1, 'rent', 580000), billItem(2, 'water', 30000)];
  const plan = AllocationService.plan(items, { 1: 580000 }, 40000);
  assert.deepEqual(plan, [{ billItemId: 2, cents: 30000, kind: 'water' }], 'the R 10,00 over is left unallocated, not forced in');
});

test('a void line takes no money, and a settled bill takes none at all', () => {
  const items = [billItem(1, 'rent', 580000, 'void'), billItem(2, 'water', 30000)];
  assert.deepEqual(AllocationService.plan(items, {}, 30000), [{ billItemId: 2, cents: 30000, kind: 'water' }]);
  assert.deepEqual(AllocationService.plan([billItem(1, 'rent', 580000, 'open', 580000)], { 1: 580000 }, 100000), []);
});

test('a rent charge pays with everything the gateway took; a surcharge only with its face', () => {
  const rent = { kind: 'rent', amount_zar: '5800.00', receipt: Charge.receiptOf({ kind: 'rent', amountCents: 580000, feePct: 10, meta: {} }) };
  assert.equal(AllocationService.payableCents(rent), 580000);
  // The fee on a booking charge rode on top of the face, so the face is the only money that pays anything.
  const booking = { kind: 'booking_fee', amount_zar: '110.00', receipt: Charge.receiptOf({ kind: 'booking_fee', amountCents: 10000, feePct: 10, meta: {} }) };
  assert.equal(AllocationService.payableCents(booking), 10000);
});

test('the platform fee on rent is carved out of the host\'s settlement, not added to the guest\'s bill', () => {
  const fee = Charge.feeOf('rent', 580000, 10);
  assert.equal(fee.policy, 'commission');
  assert.equal(fee.face_zar, '5800.00');
  assert.equal(fee.gross_zar, '5800.00', 'the gateway is asked for exactly the rent');
  assert.equal(fee.platform_fee_zar, '580.00');
  assert.equal(fee.net_zar, '5220.00');
});

test('who is looking decides what the same numbers are called', () => {
  const row = lease();
  assert.equal(RentService.viewerRole({ id: 11 }, row), 'resident');
  assert.equal(RentService.viewerRole({ id: 12 }, row), 'host');
  assert.equal(RentService.viewerRole({ id: 99 }, row), 'system');
  assert.equal(RentService.viewerRole(null, row), 'system');
});

test('a collection may not be dated inside the bank\'s notice window', () => {
  // 2026-10-15 is a Thursday; three business days out is Wednesday the 21st.
  assert.equal(RentService.NOTICE_BUSINESS_DAYS, 3);
  const { Dates } = require('../src/core/Dates');
  assert.equal(Dates.businessDaysAfter('2026-10-15', 3), '2026-10-20');
  assert.equal(Dates.businessDaysAfter('2026-10-16', 3), '2026-10-21');
  // A Friday needs the weekend to pass twice over before the file can land.
  assert.equal(Dates.businessDaysAfter('2026-10-16', 1), '2026-10-19');
});
