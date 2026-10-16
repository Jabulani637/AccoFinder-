'use strict';
const { StateMachine } = require('./StateMachine');
const { Money } = require('../core/Money');
const { Dates } = require('../core/Dates');

/**
 * Lease — the agreement a rent debt exists under, and the calendar that debt follows.
 *
 * A charge answers "what moved". A lease answers "what is owed, by whom, to whom, on what day, and can
 * we pull it from a bank account". Nothing above `payments.charge` could answer that before this file,
 * which is why a host's outstanding balance used to be a subtraction somebody had to get right in their
 * head.
 *
 * Dates here are calendar days — `YYYY-MM-DD`, produced by `core/Dates.js` — and the arithmetic between
 * them is done in UTC day numbers so it cannot drift. That matters more here than anywhere else in the
 * service: a billing day that means one thing to a Cape Town server and another to a browser in
 * Johannesburg is a rent dispute waiting for a screenshot, and pg's default DATE parsing does exactly that
 * on a +02:00 machine.
 */
const DAY_MS = 86400000;

class Lease {
  /** @returns {StateMachine} active ⇄ paused → ended | canceled */
  static get machine() {
    if (!Lease._machine) {
      Lease._machine = new StateMachine({
        name: 'lease',
        label: 'Lease',
        states: ['active', 'paused', 'ended', 'canceled'],
        edges: {
          active: ['paused', 'ended', 'canceled'],
          paused: ['active', 'ended', 'canceled'],
          ended: [],
          canceled: [],
        },
      });
    }
    return Lease._machine;
  }

  static get STATUSES() { return Lease.machine.states; }
  static get PERIODS() { return ['month', 'week']; }
  static get COLLECT() { return ['mandate', 'manual']; }

  /** How far ahead of the due date a bill may be raised, in days. */
  static get DEFAULT_LEAD() { return 5; }

  /**
   * The billable states. `paused` is deliberately excluded: a paused lease stops NEW bills being issued,
   * but a bill already issued stays open and collectable, because pausing a lease is not forgiving rent.
   */
  static isBillable(status) {
    return String(status) === 'active';
  }

  // ------------------------------------------------------------------ date arithmetic

  /** A calendar day — string, Date, or timestamp — → a UTC-anchored day number. null when invalid. */
  static day(value) {
    const text = Dates.of(value);
    if (!text) return null;
    const [y, mo, d] = text.split('-').map(Number);
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
    return Math.floor(dt.getTime() / DAY_MS);
  }

  static iso(dayNumber) {
    return new Date(dayNumber * DAY_MS).toISOString().slice(0, 10);
  }

  /** Today on the server's calendar; `offsetDays` is how the lead window is expressed. */
  static today(offsetDays = 0) {
    return Dates.today(offsetDays);
  }

  /** `daysInMonth(2026, 2)` → 28. Month is 1-based, because that is how people write dates. */
  static daysInMonth(year, monthOneBased) {
    return new Date(Date.UTC(year, monthOneBased, 0)).getUTCDate();
  }

  /** The day number for `year-month-day`, with the day clamped into the month. null when invalid. */
  static monthDate(year, monthOneBased, dayOfMonth) {
    const last = Lease.daysInMonth(year, monthOneBased);
    const wanted = Math.min(Math.max(1, Number(dayOfMonth) || 1), last);
    return Lease.day(`${year}-${String(monthOneBased).padStart(2, '0')}-${String(wanted).padStart(2, '0')}`);
  }

  /**
   * `from` + n months, with the day CLAMPED to the end of the target month. Clamping is not cosmetic:
   * `2026-01-31 + 1 month` has no such date, and a naive rollover would land on 3 March, silently
   * skipping a whole February billing period.
   */
  static addMonths(from, n) {
    const d = Lease.day(from);
    if (d === null) return null;
    const start = new Date(d * DAY_MS);
    const month = start.getUTCMonth() + 1 + n;          // may run past 12 or below 1
    const year = start.getUTCFullYear() + Math.floor((month - 1) / 12);
    const normMonth = ((month - 1) % 12 + 12) % 12 + 1;
    const dn = Lease.monthDate(year, normMonth, start.getUTCDate());
    return dn === null ? null : Lease.iso(dn);
  }

  static addDays(from, n) {
    const d = Lease.day(from);
    return d === null ? null : Lease.iso(d + n);
  }

  /** Whole days from `a` to `b`, inclusive of `a` and exclusive of `b` — a period's length. */
  static lengthDays(a, b) {
    const [x, y] = [Lease.day(a), Lease.day(b)];
    if (x === null || y === null) return null;
    return y - x;
  }

  // --------------------------------------------------------------------- the calendar

  /**
   * The first `billing_day` strictly after `start`: the day the first real month begins. A lease whose
   * guest moved in on the 17th is billed from the host's chosen day, and the days from the 17th to that
   * day are the short first period.
   */
  static firstBillingDay(start, dayOfMonth) {
    const d = Lease.day(start);
    if (d === null) return null;
    const dt = new Date(d * DAY_MS);
    const [y, m] = [dt.getUTCFullYear(), dt.getUTCMonth() + 1];
    const sameMonth = Lease.monthDate(y, m, dayOfMonth);
    if (sameMonth === null) return null;
    if (sameMonth > d) return Lease.iso(sameMonth);
    return Lease.iso(Lease.monthDate(m === 12 ? y + 1 : y, m === 12 ? 1 : m + 1, dayOfMonth));
  }

  /**
   * The k-th billing boundary after the lease starts, as a date string.
   *
   * Boundary 0 is `start_date` itself — the day the guest moved in, which may be the 17th. Boundaries
   * 1, 2, 3 … land on `billing_day`, so a lease that starts mid-month gets ONE short (pro-rated) first
   * period and every period after that is a whole month on the day the host chose. For a WEEK lease the
   * cadence is the start date itself and `billing_day` is ignored — a week has no "1st".
   *
   * `billing_day` is constrained 1..28 by the schema, so a month boundary always exists; the clamp in
   * `monthDate()` is there for a row written before that constraint, not for February.
   */
  static boundary(lease, k) {
    const start = Lease.isoDate(lease && lease.start_date);
    if (!start || k < 0) return null;
    if (k === 0) return start;
    if (lease.period === 'week') return Lease.addDays(start, 7 * k);
    const day = Math.min(Math.max(1, Number(lease.billing_day) || 1), 28);
    const anchor = Lease.firstBillingDay(start, day);
    return anchor === null ? null : Lease.addMonths(anchor, k - 1);
  }

  /**
   * The i-th billing period: `[from, to)` with the due date at its start, because rent in advance is what
   * a lease is — the money for October is owed on 1 October, not on 31 October.
   * `to` is inclusive (a DATE column a guest reads as "until 31 October"), while arithmetic uses
   * `exclusive_to`.
   */
  static periodFor(lease, i) {
    const idx = Number(i);
    if (!Number.isFinite(idx) || idx < 0) return null;
    const from = Lease.boundary(lease, idx);
    const next = Lease.boundary(lease, idx + 1);
    if (!from || !next) return null;
    return { index: idx, from, to: Lease.addDays(next, -1), due: from, exclusive_to: next };
  }

  /**
   * The periods whose bills should exist by `today`, oldest first: every period whose due date is within
   * `lead` days of `today`, starting at `startAt` (the caller passes "one past the newest bill I already
   * have", so a catch-up after an outage can only ever walk forward).
   *
   * Returning a LIST rather than "the" period is what makes the monthly pass idempotent without a
   * scheduler that never misses: if the run is skipped, the next run asks for the same list, and
   * `bill UNIQUE (lease_id, period_from)` turns the already-issued ones into no-ops.
   */
  static periodsDue(lease, { today = Lease.today(), lead = Lease.DEFAULT_LEAD, startAt = 0, max = 24 } = {}) {
    const now = Lease.day(today);
    if (now === null) return [];
    const window = Math.max(0, Number(lead) || 0);
    const limit = Math.min(120, Math.max(1, Number(max) || 1));
    const out = [];
    for (let i = Math.max(0, Number(startAt) || 0), guard = 0; guard < 600; guard += 1, i += 1) {
      const period = Lease.periodFor(lease, i);
      if (!period) break;
      const raiseOn = Lease.day(Lease.addDays(period.due, -window));
      if (raiseOn === null || now < raiseOn) break;
      if (!Lease.coversPeriod(lease, period)) break;
      out.push(period);
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * Rent for a period, in cents. A full period returns the face rent untouched — pro-rating a full month
   * is how a host ends up with R 5 799.35 of a R 5 800 rent and no explanation for the difference.
   * Only the short first period is pro-rated, on days over the days in the month it starts in.
   */
  static rentFor(lease, period) {
    const face = Money.centsOf(lease && lease.base_rent_zar);
    const span = Lease.lengthDays(period.from, period.exclusive_to);
    if (!span || span <= 0) return face;
    const whole = Lease.fullPeriodDays(lease, period.from);
    if (span >= whole) return face;
    const d = Lease.day(period.from);
    const dt = new Date(d * DAY_MS);
    return Money.round((face * span) / Lease.daysInMonth(dt.getUTCFullYear(), dt.getUTCMonth() + 1));
  }

  /**
   * How long a FULL period is when it starts on `from`: 7 for a week lease, otherwise the days to the
   * same day-of-month next month. Compared against a real span this is how the short first period is
   * recognised without storing a flag.
   */
  static fullPeriodDays(lease, from) {
    if (lease && lease.period === 'week') return 7;
    const next = Lease.addMonths(from, 1);
    return Lease.lengthDays(from, next) || 30;
  }

  /**
   * Does this lease still reach this period? A stay that ended on 30 June must not be billed for a
   * period that starts in July. `end_date` is the last day the guest occupies, so a period may START on
   * it but not after it.
   */
  static coversPeriod(lease, period) {
    const end = Lease.day(lease && lease.end_date);
    if (end === null) return true;                       // no end date = open-ended
    const from = Lease.day(period && period.from);
    if (from === null) return false;
    return from <= end;
  }

  // ------------------------------------------------------------------------- shaping

  static fromRow(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      listing_id: Number(row.listing_id),
      resident_user_id: Number(row.resident_user_id),
      host_user_id: Number(row.host_user_id),
      negotiation_id: row.negotiation_id === null || row.negotiation_id === undefined ? null : Number(row.negotiation_id),
      base_rent_zar: Money.decimal(Money.centsOf(row.base_rent_zar)),
      period: row.period,
      billing_day: Number(row.billing_day),
      start_date: Lease.isoDate(row.start_date),
      end_date: row.end_date ? Lease.isoDate(row.end_date) : null,
      collect: row.collect,
      status: row.status,
      can_move_to: Lease.machine.nextStates(row.status),
      created_at: isoTime(row.created_at),
      updated_at: isoTime(row.updated_at),
    };
  }

  /** pg DATE, a Date, or a 'YYYY-MM-DD' string — all of them mean the same day here. */
  static isoDate(value) {
    return Dates.of(value);
  }
}

/** Timestamps are shaped exactly like every other model's; the name says what it does. */
function isoTime(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

module.exports = { Lease };
