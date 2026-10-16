'use strict';

/**
 * Dates — one way to turn whatever pg hands back into the calendar day the host and the guest both read.
 *
 * pg parses a `DATE` column into a JavaScript Date at MIDNIGHT IN THE SERVER'S TIMEZONE. In South Africa
 * (+02:00 all year, no DST) that instant is 22:00 the previous evening in UTC, so `toISOString().slice(0,10)`
 * — the reflex way to print a date — moves every billing day back by one. A lease that starts on 5
 * September bills from 4 September, a period 31 days long reads as 30, and the mandate's action date is not
 * the day the guest agreed to. That is not a rounding nuisance, it is a rent dispute with a screenshot.
 *
 * So: read local calendar fields off a Date, and never let a `DATE` become an instant at all. `core/Db.js`
 * registers the type parser that keeps pg's DATE text as text; this class is the fallback for every value
 * that reaches a model from somewhere else (a JSON body, a test fixture, a timestamp).
 */
const pad = (n) => String(n).padStart(2, '0');

class Dates {
  /** Date | 'YYYY-MM-DD' | anything Date-parsable → 'YYYY-MM-DD', or null when it is none of those. */
  static of(value) {
    if (value === null || value === undefined || value === '') return null;
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) return null;
      return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
    }
    const text = String(value);
    const direct = /^\d{4}-\d{2}-\d{2}/.exec(text);
    if (direct) return direct[0];
    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? null : Dates.of(parsed);
  }

  /** Today, on the server's calendar, with an offset for "five days out". */
  static today(offsetDays = 0) {
    const now = new Date();
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    base.setDate(base.getDate() + (Number(offsetDays) || 0));
    return Dates.of(base);
  }

  /**
   * Business days strictly before `date`, skipping Saturdays and Sundays. Public holidays are not in it —
   * a caller that must clear a bank's notice period adds its own margin rather than pretending a calendar
   * knows about the 27th of April.
   */
  static businessDaysBefore(date, count) {
    const day = Dates.of(date);
    if (!day) return null;
    const parts = /^(\d{4})-(\d{2})-(\d{2})/.exec(day);
    const dt = new Date(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]));
    let left = Math.max(0, Number(count) || 0);
    let guard = 0;
    while (left > 0 && guard < 400) {
      dt.setDate(dt.getDate() - 1);
      const wd = dt.getDay();
      if (wd !== 0 && wd !== 6) left -= 1;
      guard += 1;
    }
    return guard >= 400 ? null : Dates.of(dt);
  }

  /**
   * Business days after `date`, weekends skipped — the same walk forward, and the direction the batch
   * builder actually needs: given today, what is the earliest day the bank will accept a collection for?
   * A day earlier than this has already missed its notice, so that bill goes to checkout instead.
   */
  static businessDaysAfter(date, count) {
    const day = Dates.of(date);
    if (!day) return null;
    const parts = /^(\d{4})-(\d{2})-(\d{2})/.exec(day);
    const dt = new Date(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]));
    let left = Math.max(0, Number(count) || 0);
    let guard = 0;
    while (left > 0 && guard < 400) {
      dt.setDate(dt.getDate() + 1);
      const wd = dt.getDay();
      if (wd !== 0 && wd !== 6) left -= 1;
      guard += 1;
    }
    return guard >= 400 ? null : Dates.of(dt);
  }
}

module.exports = { Dates };
