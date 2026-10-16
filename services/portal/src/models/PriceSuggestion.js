'use strict';

/**
 * PriceSuggestion — brief §6's landlord-side suggestion tool, as arithmetic somebody can read.
 *
 * §6 is one sentence long and says four things: *"Suggested price = base rent adjusted for demand
 * (views, saves, applications), vacancy time and season, clamped between the landlord's floor and
 * cap, with a maximum change per week."* Every word of that is a decision this file has to make
 * visible, because §7 is the sentence that governs it: *"Show how every price was worked out."* A
 * number a landlord cannot interrogate is the surge the brief says seekers must never watch happen,
 * wearing the clothes of advice.
 *
 * Four rules shape what is a *suggestion* here rather than a pricing engine:
 *
 * - **The tool proposes; nobody's rent moves.** Nothing in this file writes anything, and the service
 *   that calls it hands the landlord a button they press. §6's "not a surge" is enforced by there
 *   being no code path from a signal to `listings.listing.rent_zar` without a click.
 * - **Every figure is a documented table, and the table is printed.** `DEMAND`, `VACANCY` and `SEASON`
 *   are the whole knowledge — no model, no peer set, nothing learned. `lines()` says which band each
 *   signal fell in and what it cost or earned, so a landlord who disagrees with +3% for October can
 *   see that October is what moved the number.
 * - **The clamp order is fixed, and each clamp that bites is named.** Tier uplift ceiling first (a
 *   Budget tier's `maxUpliftPct: 0` means no demand signal may ever suggest a rise, whatever it sees),
 *   then the landlord's cap, then the maximum change per week, then their floor. Floor last because it
 *   is the landlord's own last word: a suggestion that wanted to go below it stops at it, and says so.
 * - **A quiet unit is not a signal.** Demand here only counts signed-in seekers — `listing_demand_event`
 *   has `user_id NOT NULL` precisely so a refresh does not look like interest (see
 *   `services/web/src/services/DemandService.js`). With no views, saves or applications in the window
 *   the honest answer is "not enough signal", which is why `signal` is part of the result and why the
 *   empty case keeps the current rent instead of inventing a vacancy discount nobody asked for.
 *
 * The percentages themselves are the brief's where it gives one ("maximum change per week", "up to the
 * cap") and a rounded reading of its language where it does not. The season table is a Western Cape
 * student-letting calendar — the market the brief describes in §10 — written down in one place so
 * changing a month is one edit that every page and every test sees at once.
 */
class PriceSuggestion {
  /** §6's demand window. Twenty-eight days is a month of a seeker's search, and a lease is monthly. */
  static WINDOW_DAYS = 28;

  /** §6's "a maximum change per week", as a share of the rent that stood a week ago. */
  static MAX_WEEKLY_CHANGE_PCT = 10;

  /** Rounding a person can type: no suggestion ends in R 6 387. */
  static STEP = 50;

  /**
   * How much each kind of attention is worth, and what the total buys.
   *
   * `weights` are relative, not calibrated: a save is somebody keeping the place in mind, and an
   * application is somebody about to sign, so each is worth several views. The bands then say what
   * the platform is prepared to call high demand — and the highest band is deliberately *below* what
   * a Premium tier's ceiling allows, so the cap that bites is usually the landlord's own `maxUpliftPct`
   * rather than a cliff this file invented.
   */
  static DEMAND = {
    weights: { view: 1, save: 3, application: 8 },
    bands: [
      { min: 120, pct: 5, words: 'very high interest' },
      { min: 70, pct: 4, words: 'high interest' },
      { min: 40, pct: 3, words: 'good interest' },
      { min: 20, pct: 2, words: 'some interest' },
      { min: 8, pct: 1, words: 'a little interest' },
    ],
  };

  /**
   * How long the unit has been standing empty, and what that is worth off. A place nobody can move
   * into for a month is not vacant yet — `vacantDays` is only ever counted from `available_from`, and
   * the bands start where a landlord would start worrying.
   */
  static VACANCY = [
    { min: 60, pct: -8, words: 'empty for two months or more' },
    { min: 30, pct: -5, words: 'empty for a month' },
    { min: 14, pct: -3, words: 'empty for two weeks' },
    { min: 7, pct: -1, words: 'empty for a week' },
  ];

  /**
   * The Western Cape student-letting year, by month number. October is the peak because that is when
   * the following academic year gets arranged; May is the trough because the next class has not begun
   * looking and the last one has already moved in.
   */
  static SEASON = {
    1: { pct: 2, words: 'the academic year starts, and late arrivals look' },
    2: { pct: 0, words: 'the tail of first-term moving-in' },
    3: { pct: -1, words: 'term is settled; nobody is hunting' },
    4: { pct: -1, words: 'mid-year quiet' },
    5: { pct: -2, words: 'the year\u2019s low point for student letting' },
    6: { pct: -1, words: 'mid-year quiet, next year\u2019s search has not opened' },
    7: { pct: 0, words: 'the search starts, slowly' },
    8: { pct: 1, words: 'next year\u2019s arrangements open' },
    9: { pct: 2, words: 'next year\u2019s arrangements are running' },
    10: { pct: 3, words: 'the peak month for the next academic year' },
    11: { pct: 2, words: 'the tail of that peak' },
    // No month name in the sentence: `of()` already prints it in front of every season line, and
    // "December: December: …" is the sort of wording a landlord reads as the tool not knowing.
    12: { pct: -2, words: 'people move for the holidays, not for a lease' },
  };

  static MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];

  /** The band a value falls in, from a list sorted high first. Null when it reaches none of them. */
  static band(bands, value) {
    for (const entry of bands) {
      if (Number(value) >= entry.min) return entry;
    }
    return null;
  }

  /**
   * The demand score: each signal counted once, weighted, in the window.
   *
   * `views` arrive already deduplicated per seeker per day (the partial unique index on
   * `listing_demand_event`), so this is "how many seeker-days of attention", not page hits.
   */
  static score({ views = 0, saves = 0, applications = 0 } = {}) {
    const w = PriceSuggestion.DEMAND.weights;
    return Math.max(0, Number(views) || 0) * w.view
      + Math.max(0, Number(saves) || 0) * w.save
      + Math.max(0, Number(applications) || 0) * w.application;
  }

  /** Days the unit has stood empty, from its own `available_from`. Never negative. */
  static vacantDays(availableFrom, today = PriceSuggestion.today()) {
    if (!availableFrom) return 0;
    const from = new Date(availableFrom);
    if (Number.isNaN(from.getTime())) return 0;
    const now = today instanceof Date ? today : new Date(today);
    return Math.max(0, Math.floor((now.getTime() - from.getTime()) / 86400000));
  }

  /** §6's season factor for a month number, or the middle of the year for anything unrecognised. */
  static season(month) {
    const n = Number(month);
    return PriceSuggestion.SEASON[Number.isInteger(n) && n >= 1 && n <= 12 ? n : PriceSuggestion.today().getMonth() + 1];
  }

  /** Round to the step a landlord types, and never below one step. */
  static round(value, { step = PriceSuggestion.STEP } = {}) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.max(step, Math.round(n / step) * step);
  }

  /**
   * The step at or below a ceiling. `round()` would take a suggestion *through* a clamp it just
   * promised not to cross: a tier limit of R 6 825 must yield R 6 800, not R 6 850, or the page says
   * "stops at 6 825" while the button writes a higher number than that.
   */
  static stepDown(value, { step = PriceSuggestion.STEP } = {}) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.max(step, Math.floor(n / step) * step);
  }

  /** The step at or above a floor — the same rule read from the other side. */
  static stepUp(value, { step = PriceSuggestion.STEP } = {}) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.ceil(n / step) * step;
  }

  /**
   * The day a suggestion is measured from, when no caller named one. A method rather than a `new Date()`
   * spread through this file because the demand window, the vacancy count and the season all have to
   * agree on one day — and because it is the one place a test can put a fixed date, the same way
   * `AvailabilityService.today` is pinned, instead of an assertion that quietly changes meaning in May.
   */
  static today() {
    return new Date();
  }

  /** §3's ceiling on an upward move, from the tier the unit is on. */
  static upliftCeiling(tier) {
    // Required lazily so this model stays loadable from a test that never touches the tier table.
    // eslint-disable-next-line global-require
    const { PricingTier } = require('./PricingTier');
    return PricingTier.maxUpliftPct(tier);
  }

  /**
   * The suggestion, and its whole working.
   *
   * @param {object} input
   * @param {number} input.rent            the rent the unit is asking now (the base §6 starts from)
   * @param {number} [input.views]         distinct seeker-days that looked at it in the window
   * @param {number} [input.saves]         saves held right now
   * @param {number} [input.applications]  applications filed in the window
   * @param {number|string|Date} [input.availableFrom] the unit's own earliest move-in date
   * @param {Date}   [input.today]         the day the window and the vacancy are measured against;
   *                                       defaults to `PriceSuggestion.today()`
   * @param {number} [input.month]         1-12; defaults to `today`'s month
   * @param {number|null} [input.floor]    the landlord's private floor (clamp 4, printed only to them)
   * @param {number|null} [input.cap]      the landlord's advertised ceiling (clamp 2)
   * @param {string} [input.tier]          the unit's pricing tier, for `maxUpliftPct` (clamp 1)
   * @param {number|null} [input.weekAgoRent] the rent that stood seven days ago, for clamp 3
   * @param {boolean} [input.vacant]       is this unit empty at all? A let place has no vacancy factor
   * @returns {{current: number, suggested: number, changed: boolean, percent: number,
   *            factors: Array, clamps: Array, lines: Array, signal: string, inputs: object,
   *            band: {lower: number, upper: number, lower_raw: number|null, upper_raw: number|null}}}
   *   `band` is what §6's clamp actually resolved to: the step-safe figures the suggestion is held
   *   inside, plus the landlord's own un-rounded floor and cap beside them, so a caller that wants to
   *   say "this is as high as your cap allows" can name the right one of the two numbers.
   */
  static of(input = {}) {
    const rent = Number(input.rent);
    const today = input.today instanceof Date ? input.today : new Date(input.today || PriceSuggestion.today());
    const base = {
      current: Number.isFinite(rent) && rent > 0 ? rent : 0,
      suggested: Number.isFinite(rent) && rent > 0 ? PriceSuggestion.round(rent) : 0,
      changed: false, percent: 0, factors: [], clamps: [], lines: [], signal: '', inputs: {}, band: null,
    };
    // A unit with no rent has no base to adjust, and every factor below would be arithmetic on zero.
    if (!base.current) {
      base.signal = 'none';
      base.lines.push('This unit has no asking price yet, so there is nothing to work a suggestion from.');
      base.suggested = 0;
      return base;
    }

    const views = Math.max(0, Number(input.views) || 0);
    const saves = Math.max(0, Number(input.saves) || 0);
    const applications = Math.max(0, Number(input.applications) || 0);
    const month = Number(input.month) || today.getMonth() + 1;
    const vacant = input.vacant === undefined ? true : !!input.vacant;
    const vacancyDays = vacant ? PriceSuggestion.vacantDays(input.availableFrom, today) : 0;
    const score = PriceSuggestion.score({ views, saves, applications });

    base.signal = score > 0 ? 'recorded' : 'quiet';
    base.inputs = {
      window_days: PriceSuggestion.WINDOW_DAYS, views, saves, applications, score,
      vacant, vacancy_days: vacancyDays, month, month_name: PriceSuggestion.MONTH_NAMES[month - 1],
      tier: input.tier || 'standard', floor_zar: input.floor === undefined ? null : Number(input.floor),
      cap_zar: input.cap === undefined ? null : Number(input.cap),
      // `null` stays `null`: a unit whose price is newer than the rule's window has no week-ago rent,
      // and an answer that reads "R 0" would be a number the trail then has to explain.
      week_ago_rent_zar: input.weekAgoRent === undefined || input.weekAgoRent === null
        ? null : Number(input.weekAgoRent),
    };

    // ---- the three factors §6 names, each with the sentence that explains it
    const demandBand = PriceSuggestion.band(PriceSuggestion.DEMAND.bands, score);
    const demandPct = demandBand ? demandBand.pct : 0;
    base.factors.push({
      kind: 'demand', pct: demandPct,
      words: demandBand
        ? `${views} view-day(s), ${saves} save(s) and ${applications} application(s) in the last `
          + `${PriceSuggestion.WINDOW_DAYS} days score ${score}: ${demandBand.words}`
        : `${views} view-day(s), ${saves} save(s) and ${applications} application(s) in the last `
          + `${PriceSuggestion.WINDOW_DAYS} days score ${score}: not enough interest to move a price`,
    });

    const vacancyBand = PriceSuggestion.band(PriceSuggestion.VACANCY.map((b) => ({ ...b })).sort((a, b) => b.min - a.min), vacancyDays);
    base.factors.push({
      kind: 'vacancy', pct: vacancyBand ? vacancyBand.pct : 0,
      words: !vacant
        ? 'The unit is let, so vacancy says nothing about its price'
        : !input.availableFrom
          ? 'This unit has no move-in date recorded, so vacancy says nothing'
          : vacancyDays === 0
            ? 'Its move-in date has not passed yet, so vacancy says nothing'
            : (vacancyBand
              ? `Available since ${base.inputs.vacancy_days} day(s) ago: ${vacancyBand.words}`
              : `Empty for ${base.inputs.vacancy_days} day(s), which is not long enough to count`),
    });

    const season = PriceSuggestion.season(month);
    base.factors.push({
      kind: 'season', pct: season.pct,
      words: `${base.inputs.month_name}: ${season.words}`,
    });

    let percent = base.factors.reduce((sum, factor) => sum + factor.pct, 0);

    // §6's demand clause read as a refusal: with nothing recorded in the window, the calendar on its
    // own does not get to propose a rise. A *drop* is still allowed — vacancy earned that, and a unit
    // nobody looked at while standing empty is the case the landlord most needs telling about.
    if (base.signal === 'quiet' && percent > 0) {
      for (const factor of base.factors) if (factor.pct > 0) factor.pct = 0;
      percent = 0;
      base.clamps.push({
        kind: 'no_demand', at: base.current,
        words: 'Nothing has been recorded from any signed-in seeker on this unit in the last '
          + `${PriceSuggestion.WINDOW_DAYS} days, so the season alone is not allowed to propose a rise. `
          + 'The figures stay as they are',
      });
    }

    base.percent = percent;
    let want = base.current * (1 + percent / 100);

    base.lines.push(
      `Base rent ${PriceSuggestion.money(base.current)}. `
      + base.factors.map((f) => `${f.pct > 0 ? '+' : ''}${f.pct}% ${f.kind}`).join(', ')
      + ` = ${percent > 0 ? '+' : ''}${percent}%`,
    );
    for (const factor of base.factors) base.lines.push(`${factor.pct > 0 ? '+' : ''}${factor.pct}% ${factor.kind}: ${factor.words}`);

    // ---- the clamps, in the order §6 lists them, each one named if it bit
    //
    // The two boundaries are kept as the *raw* numbers the rules produced, and the final rounding is
    // measured against them: a suggestion that rounds up through a landlord's own cap — R 6 825 to
    // R 6 850 — would make the sentence printed about that cap untrue. Each clamp prints the step-safe
    // figure a suggestion can actually land on, so the page never shows two answers to one question.
    let upper = null;
    let lower = null;

    // 1. the tier's ceiling on an upward move — and, because the tiers say "no uplift", a Budget or
    //    Flexible unit may never be suggested *up* at all, however busy it looks.
    const ceilingPct = PriceSuggestion.upliftCeiling(base.inputs.tier);
    const upLimit = base.current * (1 + Math.max(0, ceilingPct) / 100);
    upper = PriceSuggestion.stepDown(upLimit);
    if (want > upLimit) {
      want = upLimit;
      base.clamps.push({
        kind: 'tier_uplift', at: upper,
        words: `Your ${PriceSuggestion.tierLabel(base.inputs.tier)} tier caps a demand rise at `
          + `${ceilingPct}%, so the suggestion stops at ${PriceSuggestion.money(upper)} `
          + 'however strong the interest looks',
      });
    }

    // 2. the landlord's own advertised ceiling.
    const cap = Number(input.cap);
    if (Number.isFinite(cap) && cap > 0) {
      const capAt = PriceSuggestion.stepDown(cap);
      if (capAt < upper) upper = capAt;
      if (want > cap) {
        want = cap;
        base.clamps.push({
          kind: 'cap', at: upper,
          words: `You set a cap of ${PriceSuggestion.money(cap)} on this unit, and a suggestion `
            + `does not go above the price you said you would advertise up to — it stops at `
            + `${PriceSuggestion.money(upper)}`,
        });
      }
    }

    // 3. §6's maximum change per week, measured against the rent that actually stood seven days ago.
    //
    // A limiter, never a maker. A week-ago rent of R 7 600 puts that rule's floor at R 6 840, which is
    // *above* a current rent of R 6 500 — applying it would turn "hold the drop back" into "raise the
    // landlord's asking price", which is not a suggestion anyone asked for. So a bound that sits on the
    // far side of what the unit asks now is ignored, and said to be ignored, rather than obeyed.
    const weekAgo = Number(input.weekAgoRent);
    if (Number.isFinite(weekAgo) && weekAgo > 0) {
      const limit = PriceSuggestion.MAX_WEEKLY_CHANGE_PCT;
      const high = PriceSuggestion.stepDown(weekAgo * (1 + limit / 100));
      const low = PriceSuggestion.stepUp(weekAgo * (1 - limit / 100));
      const highWorks = high >= base.current;
      const lowWorks = low <= base.current;
      if (want > high && highWorks) {
        want = high;
        if (upper === null || high < upper) upper = high;
        base.clamps.push({
          kind: 'weekly_change', at: upper,
          words: `A rent may move at most ${limit}% a week from the ${PriceSuggestion.money(weekAgo)} `
            + `that stood here seven days ago, so the rise is held back to ${PriceSuggestion.money(high)}`,
        });
      } else if (want < low && lowWorks) {
        want = low;
        if (lower === null || low > lower) lower = low;
        base.clamps.push({
          kind: 'weekly_change', at: lower,
          words: `A rent may move at most ${limit}% a week down from the `
            + `${PriceSuggestion.money(weekAgo)} that stood here seven days ago, so the drop is held `
            + `back to ${PriceSuggestion.money(low)}`,
        });
      } else {
        if (highWorks && (upper === null || high < upper)) upper = high;
        if (lowWorks && (lower === null || low > lower)) lower = low;
        if ((want > high && !highWorks) || (want < low && !lowWorks)) {
          base.clamps.push({
            kind: 'weekly_change_ignored', at: PriceSuggestion.round(base.current),
            words: `Seven days ago this unit stood at ${PriceSuggestion.money(weekAgo)}, so the `
              + `${limit}% weekly rule would put a bound at ${PriceSuggestion.money(want > high ? high : low)} `
              + `— on the far side of the ${PriceSuggestion.money(base.current)} it asks today. That rule `
              + 'limits how far a price may move in a week; it is not a reason to move it back, so it is '
              + 'not applied here',
          });
        }
      }
    }

    // 4. the floor, last: it is the landlord's own number and it wins.
    const floor = Number(input.floor);
    if (Number.isFinite(floor) && floor > 0) {
      if (want < floor) {
        want = floor;
        base.clamps.push({
          kind: 'floor', at: floor,
          words: `Your private floor is ${PriceSuggestion.money(floor)}, and a suggestion stops there `
            + 'rather than telling you to advertise a price you said you would not take',
        });
      }
      if (lower === null || floor > lower) lower = floor;
    }

    // No whole step between the two bounds means the landlord's floor is above the highest figure the
    // tier and the cap allow. No price satisfies both, and this tool does not get to pick a side of
    // somebody's own contradiction: the asking price stands and the clash is named.
    const emptyBand = lower !== null && upper !== null && lower > upper;
    let suggested;
    if (emptyBand) {
      suggested = PriceSuggestion.round(base.current);
      base.clamps.push({
        kind: 'contradictory_band', at: suggested,
        words: `Your floor of ${PriceSuggestion.money(lower)} is above the highest this unit's rules `
          + `allow a suggestion to reach (${PriceSuggestion.money(upper)}), so there is no figure that `
          + 'satisfies both. The asking price stands — raise the cap, lower the floor, or leave it here',
      });
    } else {
      suggested = PriceSuggestion.round(want);
      if (upper !== null && suggested > upper) suggested = upper;
      if (lower !== null && suggested < lower) suggested = PriceSuggestion.stepUp(lower);
    }
    base.band = {
      lower: lower === null ? suggested : lower,
      upper: upper === null ? suggested : upper,
      lower_raw: Number.isFinite(floor) && floor > 0 ? floor : null,
      upper_raw: Number.isFinite(cap) && cap > 0 ? cap : null,
      empty: emptyBand,
    };
    base.suggested = suggested;
    base.changed = suggested !== PriceSuggestion.round(base.current);

    if (emptyBand) {
      base.lines.push(`Nothing is proposed: the asking price stays ${PriceSuggestion.money(base.current)}.`);
    } else if (base.signal === 'quiet' && base.percent <= 0 && !base.changed) {
      base.lines.push('Not enough recorded interest to suggest a change; the asking price stands.');
    } else if (suggested !== want) {
      base.lines.push(`${PriceSuggestion.money(base.current)} → ${PriceSuggestion.money(suggested)} `
        + `(the arithmetic gives ${PriceSuggestion.money(want)}, rounded to the nearest `
        + `${PriceSuggestion.money(PriceSuggestion.STEP)} and held inside your own band).`);
    } else {
      base.lines.push(`${PriceSuggestion.money(base.current)} → ${PriceSuggestion.money(suggested)} `
        + `(rounded to the nearest ${PriceSuggestion.money(PriceSuggestion.STEP)}).`);
    }
    for (const entry of base.clamps) base.lines.push(`Clamped: ${entry.words}.`);
    if (!base.changed && !emptyBand) base.lines.push('That is the same figure the unit already asks, so there is nothing to apply.');
    return base;
  }

  /** Tier labels are `PricingTier`'s job; this only keeps the sentence readable when it is absent. */
  static tierLabel(tier) {
    // eslint-disable-next-line global-require
    const { PricingTier } = require('./PricingTier');
    return PricingTier.label(tier);
  }

  /** R 6 500, the way the rest of the platform writes money. */
  static money(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '—';
    return `R ${Math.round(n).toLocaleString('en-ZA').replace(/\u00a0/g, ' ')}`;
  }

  /**
   * §7's disclosure, as one sentence per line, in the order the arithmetic happened.
   *
   * Kept as a method rather than folded into `of()` because the page and the JSON answer both print
   * it, and a landlord's own words about how their price was worked out must not have two versions.
   */
  static explain(result) {
    return (result && result.lines) || [];
  }
}

module.exports = { PriceSuggestion };
