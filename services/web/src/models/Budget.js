'use strict';

const Money = require('./Money');

/**
 * Budget — the ZAR rent bands shown as chips on the home sidebar and in the
 * /search filter panel. South African long-term market: a room in a share is
 * R2–R4.5k, a 1-bed apartment R5–R9k, nicer areas R12k+.
 *
 * Chips are links (not JS state) so the filters survive without JavaScript.
 */
class Budget {
  static RANGES = [
    { slug: '0-3500', min: 0, max: 3500 },
    { slug: '3500-7000', min: 3500, max: 7000 },
    { slug: '7000-15000', min: 7000, max: 15000 },
    { slug: '15000-any', min: 15000, max: null },
  ];

  /** @returns {{slug:string,min:number|null,max:number|null,label:string,hrefParams:{min:number,max:number}}[]} */
  static chips() {
    return Budget.RANGES.map((r) => ({
      ...r,
      label: Money.range(r.min, r.max),
      hrefParams: { min: r.min, max: r.max === null ? '' : r.max },
    }));
  }

  static find(slug) {
    return Budget.RANGES.find((r) => r.slug === String(slug || '')) || null;
  }

  static paramsFor(slug) {
    const range = Budget.find(slug);
    if (!range) return {};
    return { min: range.min, max: range.max === null ? '' : range.max };
  }

  /** Which chip (if any) matches the current min/max, for the `selected` style. */
  static matchSlug(min, max) {
    const a = Money.parse(min);
    const b = Money.parse(max);
    if (a === null && b === null) return '';
    const hit = Budget.RANGES.find((r) => r.min === a && (r.max === b || (r.max === null && (b === null || b === ''))));
    return hit ? hit.slug : '';
  }
}

module.exports = Budget;
