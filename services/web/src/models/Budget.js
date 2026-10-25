'use strict';

const Money = require('./Money');

/**
 * Budget — the ZAR rent bands shown as chips on the home sidebar and in the
 * /search filter panel. The three bands and their labels are the ones the hi-fi
 * home screen prints (desktop/04-home.png); the boundaries follow the South
 * African long-term market: a room in a share under R5k, a 1-bed apartment
 * R5–R10k, nicer areas and whole houses above it.
 *
 * Chips are links (not JS state) so the filters survive without JavaScript.
 */
class Budget {
  static RANGES = [
    { slug: 'under-5000', min: 0, max: 5000, label: 'Under R5k' },
    { slug: '5000-10000', min: 5000, max: 10000, label: 'R5k to R10k' },
    { slug: '10000-any', min: 10000, max: null, label: 'R10k+' },
  ];

  /** @returns {{slug:string,min:number|null,max:number|null,label:string,hrefParams:{min:number,max:number}}[]} */
  static chips() {
    return Budget.RANGES.map((r) => ({
      ...r,
      label: r.label || Money.range(r.min, r.max),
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
