'use strict';

/**
 * Promotion — brief §3's "scheduled promotions: move-in specials, long-vacancy discounts,
 * student-season deals", and the rule that keeps one of them honest.
 *
 * A promotion is a *window over the asking price*, not a change to it: `listings.listing.rent_zar`
 * stays what the landlord asks, and the promotion says "for these dates, R X less". That choice is
 * the whole reason §3's other sentence can be enforced at all — "a struck-through price is only shown
 * if it was genuinely charged before". If a promotion could move the asking price, the crossed-out
 * figure would be a number the landlord invented for the occasion, and the cheapest way to fake a
 * discount (raise the rent on Monday, promote on Tuesday) would be free.
 *
 * So this model does three things and refuses a fourth:
 *
 * - **Derives its own state from the dates**, never from a stored status. Scheduled / live / over are
 *   questions about today, and Phase 1 settled the doctrine for the feature — expiry is evaluated on
 *   read, because this deployment is one sleeping B1 instance with no cron. Only `cancelled_at` is
 *   stored, because cancelling is something a person did.
 * - **Computes one price.** A row holds either `off_zar` or `off_pct` (a table CHECK makes it exactly
 *   one), so the figure a seeker reads never depends on the order two numbers were applied.
 * - **Proves the struck figure**, out of `listings.listing_price_history`, and says why when it cannot.
 *
 * The fourth thing it will not do is let a discount fall below the landlord's own private floor. That
 * floor is the least they said they would take in a negotiation; a promotion that undercut it would
 * advertise a price the platform's other rules refuse to accept, and a seeker who applied at it would
 * be told, after the fact, that the number on the page was not real.
 */
class Promotion {
  /** The four kinds §3 names, plus `custom` for a discount that is none of them. */
  static KINDS = ['move_in', 'vacancy', 'student_season', 'custom'];

  /**
   * How long a price must have stood before it may be crossed out. Seven days is the shortest window
   * that separates "this was the price" from "this was the price for one afternoon", and it is
   * deliberately not a percentage of the discount: a 2% strike over a one-day-old rent is as much a
   * lie as a 40% one.
   */
  static GENUINE_MIN_DAYS = 7;

  /** The percentage cap the table's CHECK enforces, kept here so the validator can say it in words. */
  static MAX_OFF_PCT = 50;

  static LABELS = {
    move_in: 'Move-in special',
    vacancy: 'Long-vacancy discount',
    student_season: 'Student-season deal',
    custom: 'Discount',
  };

  /** @returns {Date} today at 00:00, in the machine's terms — the day the window is measured on. */
  static today() {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }

  /** A DATE column comes back as a Date, a bound string comes back as a string: both mean one day. */
  static day(value) {
    if (value === null || value === undefined || value === '') return null;
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return new Date(value.getFullYear(), value.getMonth(), value.getDate());
    }
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
    if (!m) return null;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  /** Whole calendar days between two dates, positive when `to` is later. */
  static daysBetween(from, to) {
    const a = Promotion.day(from);
    const b = Promotion.day(to);
    if (!a || !b) return null;
    return Math.round((b.getTime() - a.getTime()) / 86400000);
  }

  /**
   * `scheduled` / `live` / `ended`, or `cancelled` whatever the dates say.
   *
   * Cancelled wins over a live window because it is a human act with a date of its own: a landlord who
   * cancels a promotion while it runs means it stops, and a rule that kept honouring the window would
   * be selling a discount the landlord took back.
   */
  static state(row, { today = Promotion.today() } = {}) {
    if (!row) return 'none';
    if (row.cancelled_at) return 'cancelled';
    const starts = Promotion.day(row.starts_on);
    const ends = Promotion.day(row.ends_on);
    const day = Promotion.day(today) || Promotion.today();
    if (!starts || !ends) return 'scheduled';
    if (day < starts) return 'scheduled';
    if (day > ends) return 'ended';
    return 'live';
  }

  static isLive(row, options) {
    return Promotion.state(row, options) === 'live';
  }

  /**
   * The one promotion in force on this day, out of everything the listing has ever had.
   *
   * `services/portal/src/services/PromotionService.js` refuses overlapping windows, so at most one row
   * can be live; this still picks deterministically (earliest start, then earliest id) because a
   * listing must not be able to show two prices because two rows arrived from a hand-edited database.
   */
  static activeOf(rows = [], options) {
    const live = rows.filter((r) => Promotion.isLive(r, options));
    if (!live.length) return null;
    return live.slice().sort((a, b) => {
      const byStart = Promotion.day(a.starts_on) - Promotion.day(b.starts_on);
      return byStart !== 0 ? byStart : Number(a.id) - Number(b.id);
    })[0];
  }

  /** The discount, in rands, or `null` when the row cannot say one. */
  static off(row, asking) {
    const rent = Number(asking);
    if (!row || !Number.isFinite(rent) || rent <= 0) return null;
    const offZar = Number(row.off_zar);
    if (Number.isFinite(offZar) && offZar > 0) return Math.min(offZar, rent);
    const offPct = Number(row.off_pct);
    if (!Number.isFinite(offPct) || offPct <= 0) return null;
    return rent * Math.min(offPct, Promotion.MAX_OFF_PCT) / 100;
  }

  /**
   * The price a seeker is shown while this row is live, or `null` when no discount may be advertised.
   *
   * `floor` is the landlord's private minimum, and it decides this: a promotion that would take the
   * advertised figure below it returns `null` rather than a number, which makes the card fall back to
   * the plain asking price instead of advertising a rent the negotiation rules will refuse.
   */
  static price(row, { asking, floor = null, today } = {}) {
    if (!Promotion.isLive(row, { today })) return null;
    const rent = Number(asking);
    const off = Promotion.off(row, rent);
    if (off === null || off <= 0) return null;
    const price = Math.round((rent - off) * 100) / 100;
    if (price <= 0) return null;
    if (floor !== null && floor !== undefined && price < Number(floor)) return null;
    return { price, off, label: Promotion.labelOf(row) };
  }

  /**
   * Whether a struck-through figure may be drawn, and what it says.
   *
   * Three facts have to hold, all of them about the landlord's own price rather than about the
   * promotion: the figure crossed out must be the listing's asking rent (`was === asking`, because a
   * strike over any other number is a comparison with something nobody was charged), the rent must be
   * above the promo price (a "was" that equals the price is not a discount), and `listing_price_history`
   * must show that rent standing since at least `GENUINE_MIN_DAYS` before the window opened.
   *
   * @param {object} row the promotion
   * @param {{asking: number, price: number, since: string|Date|null}} facts
   *   `since` is the `valid_from` of the open price-history row — the moment this rent became the price.
   *   The private floor is not one of them, and does not belong here: `PromotionService.save()` refuses a
   *   window whose figure would advertise below the floor before any row reaches this decision, so a
   *   struck price is never the place that rule is re-checked.
   * @returns {{show: boolean, was: number|null, reason: string}} `reason` is written for a landlord,
   *   because it is printed on their promotions page when the answer is no.
   */
  static strike(row, { asking, price, since } = {}) {
    const rent = Number(asking);
    const promo = Number(price);
    if (!row || !Number.isFinite(rent) || rent <= 0) {
      return { show: false, was: null, reason: 'No asking price to compare a discount with.' };
    }
    if (!Number.isFinite(promo) || promo >= rent) {
      return { show: false, was: null, reason: 'The discounted figure is not below your asking price, so there is nothing to strike through.' };
    }
    const start = Promotion.day(row.starts_on);
    const born = Promotion.day(since);
    if (!born) {
      return { show: false, was: null, reason: 'AccoFinder has no record of when this rent became the price, so it will not claim the old one was charged.' };
    }
    const days = start ? Promotion.daysBetween(born, start) : Promotion.daysBetween(born, Promotion.today());
    if (days === null || days < Promotion.GENUINE_MIN_DAYS) {
      return {
        show: false, was: null,
        reason: `This rent has only stood for ${days === null ? 'less than a day' : `${days} day${days === 1 ? '' : 's'}`} — a struck price needs ${Promotion.GENUINE_MIN_DAYS} days of being the real price first, or it is a discount invented for the occasion.`,
      };
    }
    return { show: true, was: rent, reason: '' };
  }

  static labelOf(row) {
    if (!row) return '';
    const typed = String(row.label || '').trim();
    if (typed) return typed;
    return Promotion.LABELS[String(row.kind || 'custom')] || Promotion.LABELS.custom;
  }

  /**
   * The claim a `vacancy` kind makes about the unit, checked against the unit's own date.
   *
   * §3 lists "long-vacancy discounts" as a real reason for a real discount, so the kind is not
   * decoration: it asserts this place has been standing empty. `available_from` is the date the
   * landlord put on the listing, so the assertion is testable — and a vacancy promo on a unit that is
   * advertised from next month is describing something that has not happened.
   *
   * @returns {{days: number|null, ok: boolean, message: string}}
   */
  static vacancy(row, { availableFrom, today = Promotion.today() } = {}) {
    if (String(row && row.kind) !== 'vacancy') return { days: null, ok: true, message: '' };
    const from = Promotion.day(availableFrom);
    if (!from) return { days: null, ok: false, message: 'A long-vacancy discount needs an advertised-from date on the listing to point at.' };
    const days = Promotion.daysBetween(from, Promotion.day(today) || today);
    if (days < 0) {
      return { days, ok: false, message: `This unit is advertised from a date ${-days} day${-days === 1 ? '' : 's'} ahead, so it has not stood empty long enough to be called a vacancy discount.` };
    }
    if (days < Promotion.MIN_VACANCY_DAYS) {
      return {
        days, ok: false,
        message: `A vacancy discount claims a unit nobody has moved into: this one has been advertised for ${days} day${days === 1 ? '' : 's'}, and the kind asks for at least ${Promotion.MIN_VACANCY_DAYS}.`,
      };
    }
    return { days, ok: true, message: '' };
  }

  /** How long a unit has to have stood empty before `vacancy` is a fact rather than a guess. */
  static MIN_VACANCY_DAYS = 30;

  /** §4's "48 hours and choose the best" is a style; the kind here is a discount reason. */
  static studentSeasonMonths = [1, 6, 7, 8, 9];

  /**
   * Whether a `student_season` row is describing the season it names, by month.
   *
   * South African student intakes land in January and in the June–September run-up to the second
   * semester, so the claim is checkable against a calendar. This is a warning, not a refusal: a
   * landlord who calls a July deal a student-season deal in March is late, not dishonest, and the
   * page says so while still letting them save.
   */
  static seasonNote(row, { today = Promotion.today() } = {}) {
    if (String(row && row.kind) !== 'student_season') return '';
    const start = Promotion.day(row.starts_on);
    const month = (start || Promotion.day(today) || today).getMonth() + 1;
    if (Promotion.studentSeasonMonths.includes(month)) return '';
    return `'Student-season deal' names the January and June–September intakes; this window opens in month ${month}. Save it if that is what you mean, or call it a Discount.`;
  }

  /** Dates a landlord may legitimately schedule: ends after it starts, and the window is not absurd. */
  static MAX_WINDOW_DAYS = 180;

  static checkWindow({ startsOn, endsOn }) {
    const starts = Promotion.day(startsOn);
    const ends = Promotion.day(endsOn);
    if (!starts || !ends) return { ok: false, message: 'A promotion needs a start date and an end date.' };
    const span = Promotion.daysBetween(starts, ends);
    if (span <= 0) return { ok: false, message: 'A promotion has to end after the day it starts.' };
    if (span > Promotion.MAX_WINDOW_DAYS) {
      return { ok: false, message: `A discount that runs for ${span} days is the price, not a promotion. Keep a window under ${Promotion.MAX_WINDOW_DAYS} days.` };
    }
    return { ok: true, message: '', span };
  }
}

module.exports = { Promotion };
