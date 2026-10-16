'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Lease } = require('../src/models/Lease');

/**
 * The lease calendar is the one part of the rent rail that is pure maths, so it is the part that can be
 * proven without a database — and the part that must be, because a wrong boundary is not a crash, it is a
 * guest being charged for a month they did not stay in, or a host quietly losing a period of rent.
 *
 * Every case below is written as the sentence a user would recognise: "moved in on the 17th, host bills on
 * the 1st, what does the first bill look like".
 */
const MONTH = { period: 'month', base_rent_zar: '5800.00' };

const leaseOf = (over) => ({ ...MONTH, billing_day: 1, start_date: '2026-01-17', ...over });

test('boundary 0 is move-in day, and the first real boundary is the host\'s billing day', () => {
  const lease = leaseOf({ billing_day: 5 });
  assert.equal(Lease.boundary(lease, 0), '2026-01-17', 'the stay starts the day the guest moved in');
  assert.equal(Lease.boundary(lease, 1), '2026-02-05', 'Jan 5 is already gone, so the next 5th is Feb 5');
  assert.equal(Lease.boundary(lease, 2), '2026-03-05');
  assert.equal(Lease.boundary(lease, 13), '2027-02-05', 'month counting rolls the year over without drift');
});

test('a billing day still ahead of move-in is used in the SAME month', () => {
  const lease = leaseOf({ billing_day: 28 });
  assert.equal(Lease.boundary(lease, 1), '2026-01-28', '11 days of rent, not 42 — a period must not outlive a month');
  assert.equal(Lease.boundary(lease, 2), '2026-02-28');
});

test('moving in ON the billing day produces no partial period at all', () => {
  const lease = leaseOf({ start_date: '2026-01-28', billing_day: 28 });
  assert.equal(Lease.boundary(lease, 1), '2026-02-28', 'the day itself belongs to period 0, so period 1 is next month');
  const period = Lease.periodFor(lease, 0);
  assert.equal(Lease.rentFor(lease, period), 580000, 'a whole January-to-February month is billed at full rent');
});

test('a 31 January move-in with a 1 February period never skips February', () => {
  const lease = leaseOf({ start_date: '2026-01-31', billing_day: 2 });
  assert.equal(Lease.boundary(lease, 1), '2026-02-02');
  assert.equal(Lease.boundary(lease, 2), '2026-03-02');
  assert.equal(Lease.periodFor(lease, 0).to, '2026-02-01', 'the short first period ends the day before the boundary');
});

test('addMonths clamps to the end of the target month instead of rolling into March', () => {
  assert.equal(Lease.addMonths('2026-01-31', 1), '2026-02-28', 'a naive rollover lands on 3 March and deletes February');
  assert.equal(Lease.addMonths('2024-01-31', 1), '2024-02-29', 'and the leap year has a 29th');
  assert.equal(Lease.addMonths('2026-11-15', 2), '2027-01-15', 'nonth math crosses the year');
  assert.equal(Lease.addMonths('2026-03-10', -2), '2026-01-10', 'backwards too, because a catch-up may ask');
});

test('a week lease ignores billing_day and steps in sevens', () => {
  const lease = leaseOf({ period: 'week', billing_day: 28, start_date: '2026-01-17' });
  assert.equal(Lease.boundary(lease, 1), '2026-01-24');
  assert.equal(Lease.boundary(lease, 4), '2026-02-14');
  const period = Lease.periodFor(lease, 2);
  assert.deepEqual([period.from, period.to, period.due], ['2026-01-31', '2026-02-06', '2026-01-31']);
  assert.equal(Lease.rentFor(lease, period), 580000, 'every weekly period is whole, so nothing is pro-rated');
});

test('only the short first period is pro-rated, on days over the days of that month', () => {
  const lease = leaseOf({ billing_day: 10, start_date: '2026-03-05' });
  const first = Lease.periodFor(lease, 0);
  assert.equal(Lease.lengthDays(first.from, first.exclusive_to), 5, '5 March to 9 March inclusive');
  assert.equal(Lease.rentFor(lease, first), Math.round((580000 * 5) / 31), '5/31 of R 5 800.00');
  const second = Lease.periodFor(lease, 1);
  assert.equal(Lease.lengthDays(second.from, second.exclusive_to), 31);
  assert.equal(Lease.rentFor(lease, second), 580000, 'from 10 March the rent is the agreed monthly figure again');
});

test('a rent of zero is a rent of zero, not NaN', () => {
  const lease = leaseOf({ base_rent_zar: '0.00', billing_day: 10, start_date: '2026-03-05' });
  assert.equal(Lease.rentFor(lease, Lease.periodFor(lease, 0)), 0);
});

test('periodsDue lists every bill the pass should have written, oldest first, and repeats nothing', () => {
  const lease = leaseOf({ billing_day: 1, start_date: '2026-01-17' });
  const due = Lease.periodsDue(lease, { today: '2026-02-25', lead: 5 });
  assert.deepEqual(due.map((p) => p.index), [0, 1, 2], 'Jan 17, Feb 1 and Mar 1 are all within 5 days of 25 Feb');
  const froms = due.map((p) => p.from);
  assert.deepEqual(froms, ['2026-01-17', '2026-02-01', '2026-03-01']);
  assert.ok(froms.every((f, i) => i === 0 || f > froms[i - 1]), 'strictly increasing, so the unique key cannot collide');
  assert.deepEqual(Lease.periodsDue(lease, { today: '2026-02-25', lead: 5, startAt: 2 }).map((p) => p.index), [2],
    'the caller says where it got to, so a catch-up only ever walks forward');
});

test('a pass run on the same day asks for the same bills, which is the whole idempotence argument', () => {
  const lease = leaseOf({ billing_day: 15 });
  const once = Lease.periodsDue(lease, { today: '2026-06-12', lead: 5 }).map((p) => p.from);
  const twice = Lease.periodsDue(lease, { today: '2026-06-12', lead: 5 }).map((p) => p.from);
  assert.deepEqual(once, twice);
  assert.equal(new Set(twice).size, twice.length, 'no period can appear twice in one list');
});

test('nothing is due before the lead window opens', () => {
  const lease = leaseOf({ billing_day: 1, start_date: '2026-05-20' });
  assert.deepEqual(Lease.periodsDue(lease, { today: '2026-05-14', lead: 5 }), [], 'the lease has not started yet');
  assert.deepEqual(Lease.periodsDue(lease, { today: '2026-05-15', lead: 5 }).map((p) => p.index), [0],
    'five days early is exactly when the first bill may be raised');
});

test('a lease that has ended stops producing periods', () => {
  const lease = leaseOf({ billing_day: 28, start_date: '2026-01-17', end_date: '2026-06-30' });
  assert.equal(Lease.coversPeriod(lease, Lease.periodFor(lease, 6)), true, '28 June is still inside the stay');
  assert.equal(Lease.coversPeriod(lease, Lease.periodFor(lease, 7)), false, 'a period starting 28 July is not');
  const due = Lease.periodsDue(lease, { today: '2026-12-01', lead: 5 });
  assert.equal(due[due.length - 1].from, '2026-06-28', 'the last bill the pass will ever write for this lease');
  assert.ok(due.every((p) => Lease.coversPeriod(lease, p)));
});

test('bad input returns null instead of a confident wrong date', () => {
  assert.equal(Lease.boundary(leaseOf({ start_date: '' }), 1), null);
  assert.equal(Lease.boundary(leaseOf({ start_date: 'not a date' }), 1), null);
  assert.equal(Lease.boundary(leaseOf({}), -1), null);
  assert.equal(Lease.periodFor(leaseOf({}), -3), null);
  assert.equal(Lease.day('2026-02-30'), null, 'a real calendar, not whatever Date.UTC would roll to');
  assert.equal(Lease.day('2026-13-01'), null);
});

test('billing_day is clamped even if a row escaped the CHECK', () => {
  const late = leaseOf({ start_date: '2026-01-31', billing_day: 31 });
  assert.equal(Lease.boundary(late, 1), '2026-02-28', '1..28 is the schema rule; the maths agrees');
  assert.equal(Lease.boundary(leaseOf({ billing_day: 0 }), 1), '2026-02-01', 'a zero falls back to the 1st');
});

test('fromRow shapes a lease and hands the UI the states it may still move to', () => {
  const row = {
    id: 7,
    listing_id: 41,
    resident_user_id: 12,
    host_user_id: 3,
    negotiation_id: 88,
    base_rent_zar: '5800.00',
    period: 'month',
    billing_day: 1,
    start_date: '2026-01-17',
    end_date: null,
    collect: 'manual',
    status: 'active',
    created_at: '2026-01-10T08:00:00.000Z',
    updated_at: new Date('2026-01-17T09:30:00Z'),
  };
  const json = Lease.fromRow(row);
  assert.equal(json.base_rent_zar, '5800.00');
  assert.equal(json.start_date, '2026-01-17');
  assert.equal(json.end_date, null);
  assert.equal(json.negotiation_id, 88);
  assert.equal(json.updated_at, '2026-01-17T09:30:00.000Z');
  assert.deepEqual(json.can_move_to, ['paused', 'ended', 'canceled']);
  assert.deepEqual(Lease.fromRow(null), null);
});

test('a lease can pause and resume, but a ended lease is not reopened by a webhook', () => {
  assert.equal(Lease.machine.allows('active', 'paused'), true);
  assert.equal(Lease.machine.allows('paused', 'active'), true);
  assert.equal(Lease.machine.path('active', 'ended').length, 1);
  assert.equal(Lease.machine.path('ended', 'active'), null, 'a new stay is a new lease, not a resurrection');
  assert.equal(Lease.isBillable('paused'), false, 'pausing stops NEW bills…');
  assert.equal(Lease.machine.isTerminal('canceled'), true);
});

test('money_history can name these rows, which is what the widened CHECK is for', () => {
  assert.deepEqual(Lease.STATUSES, ['active', 'paused', 'ended', 'canceled']);
  assert.deepEqual(Lease.PERIODS, ['month', 'week']);
  assert.deepEqual(Lease.COLLECT, ['mandate', 'manual']);
  assert.ok(Lease.DEFAULT_LEAD >= 3, 'DebiCheck needs three business days of notice, so the lead cannot be shorter');
});
