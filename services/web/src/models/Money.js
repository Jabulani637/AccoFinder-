'use strict';

/**
 * Money — South African rand formatting for a ZAR market.
 *
 * `listings.rent_zar` arrives as a numeric string from pg, so parsing lives here
 * too: every listing/application model funnels amounts through Money instead of
 * sprinkling Number() calls across views.
 */
class Money {
  /** @param {number|string|null} amount */
  static parse(amount) {
    if (amount === null || amount === undefined || amount === '') return null;
    const n = Number(String(amount).replace(/[^0-9.\-]/g, ''));
    return Number.isFinite(n) ? n : null;
  }

  /** Whole rand, space thousands separator: 4500 -> "R4 500". */
  static format(amount) {
    const n = Money.parse(amount);
    if (n === null) return 'POA';
    const rounded = Math.round(n * 100) / 100;
    const negative = rounded < 0;
    const abs = Math.abs(rounded);
    const [intPart, frac] = String(abs % 1 === 0 ? abs : abs.toFixed(2)).split('.');
    const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return `${negative ? '-' : ''}R${grouped}${frac ? `.${frac}` : ''}`;
  }

  /** "R4 500" + "/mo" style suffix used on cards. */
  static perPeriod(amount, period = 'month') {
    const n = Money.parse(amount);
    if (!n) return 'POA';
    return `${Money.format(n)} p.m.`;
  }

  static shortPeriod(period) {
    return { month: 'p.m.', week: 'p.w.', year: 'p.a.' }[period] || 'p.m.';
  }

  /** Budget chip label, e.g. range([0,3500]) -> "R0 – R3 500". */
  static range(min, max) {
    const a = Money.parse(min);
    const b = Money.parse(max);
    if (a !== null && b !== null) return `${Money.format(a)} – ${Money.format(b)}`;
    if (a !== null) return `${Money.format(a)}+`;
    if (b !== null) return `Up to ${Money.format(b)}`;
    return 'Any budget';
  }

  static toJSON(amount) {
    const n = Money.parse(amount);
    return n === null ? null : Math.round(n * 100) / 100;
  }
}

module.exports = Money;
