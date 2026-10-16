'use strict';

const Money = require('./Money');

/**
 * Compare — brief §5's "how seekers compare places", built only out of what this platform can prove.
 *
 * §5 lists five things a card should show: the price, a rating, house condition, location and "ETA",
 * and it says ETA means earliest move-in date, landlord reply time, next viewing slot and commute
 * time. It also says the ranking weights must be disclosed and that there is to be no hidden paid
 * placement. Read against the schema, that sentence divides into two kinds of thing: four signals the
 * rows can answer, and three they cannot. This file ranks the four, prints the weights beside the
 * score, and names the three absences on the page rather than leaving a seeker to assume the tool
 * forgot them.
 *
 * Five rules:
 *
 * - **A signal enters the score only when a row said it.** No star average is invented from offer
 *   counts, no "condition" is guessed from a listing's own description, and no viewing slot is
 *   estimated from how recently a seeker messaged. A gap in the record is shown as a gap in the
 *   record — §7's "show how every price was worked out" applied to the ranking around a price.
 * - **The score is a comparison of the picked set, not a rating of a place.** Every signal is
 *   normalised across the units on this page, so the best of four is 100 whether or not it would be
 *   anyone's first choice in the city. That is printed on the page and in `NOTE` below, because a
 *   number that a seeker reads as an absolute verdict is worse than no number.
 * - **Weights are the whole of the ranking, and they are shown.** Four numbers that add to 100, each
 *   with the reason it carries that much, and each row prints which of them could be measured for it
 *   and out of what total. A page that hid the arithmetic would be the paid placement §5 forbids, with
 *   the money replaced by a mystery.
 * - **Nothing about the person is an input.** The rent is the figure every seeker is shown for that
 *   unit (list, promo, or discount — `Listing.shownRentZar`), not a number derived from who is looking.
 *   §7's ban on personalised pricing is why this file takes a `listing` and a `place` and no profile.
 * - **A thin count is not a rate.** §5's reply time is a habit, and a habit needs instances: below
 *   `MIN_REPLY_ANSWERS` answered offers the row prints what actually happened ("1 of 4 answered") and
 *   the signal is left out of the score, rather than one person's Tuesday standing in for a landlord.
 *
 * The arithmetic is all in one place on purpose. The comparison page and a future mobile view both
 * need "how soon could you move in" and "what did the trip cost in minutes", and two implementations
 * of a normalisation are two answers to one question.
 */
class Compare {
  /** §5's comparison is a handful of places side by side; four columns is what a screen can hold. */
  static MAX_UNITS = 4;

  /** Answered offers before "how long this landlord takes" is a habit rather than one person's day. */
  static MIN_REPLY_ANSWERS = 3;

  /** The weights sum to this, so a seeker can check the arithmetic the score was made of. */
  static WEIGHT_TOTAL = 100;

  /**
   * The four signals, their weights, and why each carries that much. `better` is the direction that
   * counts as good, because "lower" means different things for a rent and a date — what is common is
   * that a smaller number always wins.
   */
  static WEIGHTS = [
    {
      key: 'rent', label: 'What it costs each month', weight: 40, better: 'lower',
      why: 'The rent is paid every month of the stay, so it is weighted heavier than anything paid once.',
    },
    {
      key: 'move_in', label: 'How soon you could move in', weight: 20, better: 'lower',
      why: 'A room available from the 1st and one available in March are different answers to the same need.',
    },
    {
      key: 'reply', label: 'How fast this landlord answers an offer', weight: 20, better: 'lower',
      why: 'Measured from every seeker who has ever offered on this unit, from their first number to '
        + 'the landlord\u2019s first own move. An automatic accept or refuse line answers in seconds and '
        + 'counts as an answer, because it is the landlord\u2019s own setting.',
    },
    {
      key: 'commute', label: 'The trip to the place you travel to', weight: 20, better: 'lower',
      why: 'Car minutes from this unit to the destination you chose. Walking is shown when it answers, '
        + 'and a unit with no map pin cannot be measured at all.',
    },
  ];

  /**
   * The three §5 asks for that no row can answer, each with the reason it is absent — so the page
   * prints them as gaps in the record rather than as a silence a seeker fills with a guess.
   */
  static ABSENT = [
    {
      signal: 'Rating',
      because: 'No table on this platform holds a rating of a place, a landlord or a seeker. Nothing '
        + 'here is estimated from how their offers went, either — an average of a silence is still a silence.',
    },
    {
      signal: 'House condition',
      because: '§5 asks for a landlord checklist, verified photos, a staff inspection badge and tenant '
        + 'reviews. `listings.review_log` is staff moderation of a listing\u2019s own text, which is a '
        + 'different thing, and no table holds a condition report or an inspection result.',
    },
    {
      signal: 'Next viewing slot',
      because: 'Viewings are arranged in chat, and no table records an appointment, so there is no '
        + 'earliest slot to compare — not for these four places and not for any other.',
    },
  ];

  /** The sentence that keeps a score honest about what it is. */
  static NOTE = 'This ranks the places you picked against each other. The best of these four scores 100 '
    + 'whether or not it would be anybody\u2019s first choice in the city, and a place is scored only on '
    + 'what could be measured about it.';

  /** What §5's disclosure promise looks like in one line, printed beside the weights. */
  static GUARDRAIL = 'No landlord can buy a place in this list: the ranking is arithmetic over the four '
    + 'signals above and nothing else, and the price used is the one every seeker is shown for that '
    + 'unit — not a figure worked out from who is looking.';

  /**
   * The comparison, in the order to print it.
   *
   * @param {object} input
   * @param {Array<{listing: object, reply?: object|null, commute?: object|null, saved_at?: any}>} input.units
   *   `listing` is what `Listing.shownRentZar`/`availableFrom`/`hasCoordinates` come from; `reply` is
   *   portal's `/internal/response-times` row, or `null` when the peer did not answer; `commute` is
   *   `{minutes, km, mode}` or `null`.
   * @param {{label?: string}|null} [input.place] the destination the trips were measured to
   * @param {Date|string} [input.today]
   */
  static of({ units = [], place = null, today = Compare.today() } = {}) {
    const rows = units.slice(0, Compare.MAX_UNITS).map((unit, index) => Compare.rowOf(unit, { today, index }));
    const spread = Compare.spreadOf(rows);
    const scored = rows.map((row) => Compare.scoreOf(row, spread));
    scored.sort((a, b) => Compare.rankScore(b) - Compare.rankScore(a)
      || Compare.rankRent(a) - Compare.rankRent(b)
      || Number(a.listing_id) - Number(b.listing_id)
      // The last tie-break is the seeker's own list: two places the arithmetic cannot separate stay in
      // the order they were saved, rather than in whatever order Postgres handed the rows over.
      || a.order - b.order);
    return {
      today: Compare.dayOf(today),
      place: place ? { label: String(place.label || 'the place you chose') } : null,
      weights: Compare.WEIGHTS,
      absent: Compare.ABSENT,
      note: Compare.NOTE,
      guardrail: Compare.GUARDRAIL,
      units: scored.map((row, rank) => ({ ...row, rank: rank + 1 })),
      // Which signals were measured for anything at all: a page where no trip could be routed says so
      // once, rather than printing four rows that each explain the same outage.
      measured: Compare.WEIGHTS.filter((w) => scored.some((row) => row.signals[w.key].measured))
        .map((w) => w.key),
      unmeasured: Compare.WEIGHTS.filter((w) => !scored.some((row) => row.signals[w.key].measured))
        .map((w) => w.key),
      words: Compare.wordsOf(scored, { place }),
    };
  }

  /**
   * One unit's signals, before any of them is compared to anything.
   *
   * Every signal answers with `{measured, value, text, words}` and nothing else, so the normalisation
   * below has one shape to read and the page has one shape to print. `value` is the raw number in the
   * direction the weight says is good — days until move-in, not the date; car minutes, not the label —
   * because a ranking cannot be built out of strings.
   */
  static rowOf({ listing = {}, reply = null, commute = null, saved_at = null } = {}, { today, index }) {
    // Read as a number that may not have arrived: `Number(null)` is 0, and a 0 here would make a
    // price-on-application unit the cheapest place on the page and win every tie-break against the
    // units that do have a rent.
    const rent = Compare.number(listing.shownRentZar);
    const days = Compare.daysUntil(listing.availableFrom, today);
    const per = Money.shortPeriod(listing.period);
    const signals = {
      rent: rent !== null && rent > 0
        ? {
          measured: true, value: rent,
          text: `${Money.format(rent)} ${per}`,
          words: `${Money.format(rent)} ${per} — the figure a seeker is shown for this unit, `
            + 'discount included while its window runs.',
        }
        : {
          measured: false, value: null, text: 'POA',
          words: 'This unit is priced on application, so there is no monthly figure to compare.',
        },
      move_in: days === null
        ? {
          measured: false, value: null, text: 'No date',
          words: 'No move-in date is on this listing, so how soon you could get in is not something '
            + 'this page can compare it on.',
        }
        : {
          measured: true, value: days,
          text: days === 0 ? 'Move-in ready' : `${days} day(s)`,
          words: days === 0
            ? `Advertised as available from ${Compare.dayText(listing.availableFrom)}, which has passed.`
            : `Advertised as available from ${Compare.dayText(listing.availableFrom)} — ${days} day(s) away.`,
        },
      reply: Compare.replySignal(reply),
      commute: Compare.commuteSignal(commute),
    };
    return {
      listing_id: listing.id === undefined ? null : String(listing.id),
      title: String(listing.title || ''),
      area: String(listing.locationLabel || listing.city || ''),
      rent_zar: rent,
      // No URL here: every link a view emits is made by UrlBuilder, and a second spelling of
      // `/listing/:id` inside a model is how two pages end up disagreeing about their own site.
      saved_at,
      // The seeker's own order, kept as a number: `of()` re-ranks by score, and the last tie-break is
      // this, so two places the arithmetic cannot separate stay in the order they were saved.
      order: index,
      signals,
    };
  }

  /**
   * §5's reply time, or the honest sentence about why there isn't one.
   *
   * `null` (the peer did not answer) and "this unit has no offers yet" are different absences and print
   * different words: the first is AccoFinder's problem for this page-load, the second is a fact about
   * the unit that a seeker may want to weigh for itself — an untouched unit and a unit four seekers
   * have been ignored by are not the same place. `CompareService.NO_THREADS` is what turns "not in
   * portal's map" into the second sentence rather than the first.
   */
  static replySignal(reply) {
    if (!reply) {
      return {
        measured: false, value: null, text: '—', state: 'unreadable',
        words: 'The answer times for this unit could not be read just now, so it is not scored on them.',
      };
    }
    const asked = Number(reply.asked) || 0;
    const answered = Number(reply.answered) || 0;
    const awaiting = Number(reply.awaiting) || 0;
    // `Number(null)` is 0, and 0 is a real answer here: a median of nil hours means every seeker got a
    // reply the moment they sent one, which is the fastest landlord on the page. A median that did not
    // arrive must not be read as that, so the two are kept apart before anything is compared.
    const median = Compare.number(reply.median_hours);
    const facts = `${answered} of ${asked} offer(s) answered`
      + `${awaiting ? `, ${awaiting} still waiting` : ''}`;
    // Four different replies fail to produce a habit, and they are four different sentences: an
    // untouched unit, a unit every seeker was ignored by, a unit with too few answers to call a pattern,
    // and a unit whose answers arrived without a time that could be read. Printing one of them over
    // another would be a claim about a landlord the count does not support.
    const gap = (state, words) => ({
      measured: false, value: null, text: asked ? `${answered}/${asked}` : '—', state, words,
    });
    if (!asked) {
      return gap('none', 'Nobody has made an offer on this unit yet, so there is no answer time to '
        + `compare — ${facts}.`);
    }
    if (!answered) {
      return gap('silent', `${asked} offer(s) have been made here and none has had an answer yet, so this `
        + 'unit is not scored on reply time — and that is a fact a seeker may want to weigh.');
    }
    if (answered < Compare.MIN_REPLY_ANSWERS) {
      return gap('thin', `${facts}, which is under ${Compare.MIN_REPLY_ANSWERS} answers — the count is `
        + 'shown, but it is too small to call a habit and it is left out of the score.');
    }
    if (median === null) {
      return gap('unmeasured', `${facts}, but the time between an offer and its answer could not be read `
        + 'for any of them, so the speed this landlord answers at is not something this page can measure '
        + '— it is left out of the score rather than guessed at.');
    }
    // Portal rounds hours to two decimals, so a median of nil means the answer came inside the rounding:
    // "0 min" would read as a stopwatch artifact, and "seconds" is the figure the data actually supports.
    const speed = median > 0 ? Compare.hours(median) : 'seconds';
    return {
      measured: true, value: median,
      text: speed,
      state: 'measured',
      words: `Half the offers made on this unit got their first answer within ${speed} — `
        + `${facts}. A landlord\u2019s auto-accept or refuse line counts as an answer, because it is the `
        + 'landlord\u2019s own rule.',
    };
  }

  /**
   * The trip, as measured to the destination this seeker chose.
   *
   * Four different things stop a trip being measured and they print four different sentences, which is
   * why the reasons are read from `commute.reason` rather than folded into one dash: a seeker who has
   * not picked a destination can fix that on the page, a unit with no pin cannot be fixed by anyone,
   * and a map service that did not answer will probably answer next load.
   */
  static commuteSignal(commute) {
    const minutes = commute ? Number(commute.minutes) : null;
    const km = commute ? Number(commute.km) : null;
    const mode = commute && commute.mode ? String(commute.mode) : '';
    if (Number.isFinite(minutes) && minutes > 0) {
      const distance = Number.isFinite(km) && km > 0 ? ` (${km} km)` : '';
      return {
        measured: true, value: minutes,
        text: `${Math.round(minutes)} min${distance}`,
        state: 'measured',
        words: `About ${Math.round(minutes)} minutes by ${mode || 'car'}${distance ? ` — ${km} km` : ''},`
          + ' measured by the map service rather than guessed from a straight line.',
      };
    }
    // No object at all means the page never asked for a trip, which is the `no_place` case. An object
    // that carries no minutes is an answer that did not produce one, and its own reason says which of
    // the three that was — defaulting it to `no_place` would tell a seeker to pick a destination they
    // had already picked.
    const reason = commute ? (commute.reason || 'no_route') : 'no_place';
    const words = {
      no_place: 'No destination was chosen, so trips cannot be measured. Pick the place you travel to '
        + 'and this row will be scored on it.',
      no_pin: 'This unit has no map pin, so a route to it cannot be drawn.',
      no_route: 'The map service could not find a route between these two points just now.',
      unreachable: 'The map service did not answer, so the trip is not measured for any of these places.',
    }[reason] || 'The trip could not be measured, so it is left out of the score.';
    return { measured: false, value: null, text: '—', state: reason, words };
  }

  // ============================================================ the ranking

  /** The best and worst of each signal across the units that could be measured on it. */
  static spreadOf(rows) {
    const out = {};
    for (const { key } of Compare.WEIGHTS) {
      const values = rows.map((row) => row.signals[key]).filter((s) => s.measured).map((s) => s.value);
      out[key] = values.length
        ? { min: Math.min(...values), max: Math.max(...values) }
        : null;
    }
    return out;
  }

  /**
   * One row's score: the weighted average of the signals that could be measured for *it*.
   *
   * A signal normalises to 1 for the best value on the page and 0 for the worst, and every value in
   * between lands in proportion. Three cases are handled rather than fudged:
   *
   * - one unit measured on a signal → it is the best available answer, so it scores 1 on it;
   * - every unit equal → nobody gains or loses points over a tie, so all of them score 1;
   * - this unit unmeasurable → its weight is removed from its own denominator, and the page prints
   *   "scored out of 60" beside a score worked out of 100, so the difference is visible rather than
   *   silently favourable.
   *
   * The points a signal earns are rounded to whole weight points on the way in, because they are the
   * numbers the page prints beside the row and the numbers the score is divided by. Rounding at the end
   * instead would let a seeker add four printed figures to a total the page does not show.
   */
  static scoreOf(row, spread) {
    const signals = {};
    let earned = 0;
    let used = 0;
    for (const spec of Compare.WEIGHTS) {
      const signal = row.signals[spec.key];
      const bounds = spread[spec.key];
      if (!signal.measured || !bounds) {
        signals[spec.key] = {
          ...signal, points: null, part: null, share_text: 'not scored',
          weight: spec.weight, best: false,
        };
        continue;
      }
      const x = bounds.max === bounds.min
        ? 1
        : (bounds.max - signal.value) / (bounds.max - bounds.min);
      const points = Math.round(x * 100) / 100;
      const part = Math.round(points * spec.weight);
      signals[spec.key] = {
        ...signal, points, part, weight: spec.weight,
        // Printed rather than computed by the page: "13/20" in a cell and the same 13 in the sum below
        // are one arithmetic, and a template that multiplies for itself is where the two would part.
        share_text: `${part}/${spec.weight}`,
        best: points === 1 && bounds.max > bounds.min,
      };
      earned += part;
      used += spec.weight;
    }
    const score = used ? Math.round((earned / used) * 100) : null;
    return {
      ...row,
      signals,
      score,
      score_text: score === null ? '—' : String(score),
      weight_used: used,
      weight_total: Compare.WEIGHT_TOTAL,
      partial: used < Compare.WEIGHT_TOTAL,
      // The arithmetic in one line, so the page can show the sum a score is rather than only its total.
      score_line: Compare.scoreLine(signals, { earned, used, score }),
    };
  }

  /**
   * One row's score as the sum it actually is: the points each signal earned, the weights that were
   * added to the denominator, and the fact that an unmeasured signal was removed from both.
   *
   * This is the sentence §5's disclosure rule asks for. A seeker who sees "100" beside a place that was
   * never scored on the trip needs to be able to check *why* 100 is 100 out of 80, and the page cannot
   * make them add up four numbers to find out.
   */
  static scoreLine(signals, { earned, used, score }) {
    if (score === null) {
      return 'Nothing about this place could be measured on the four signals, so it has no score.';
    }
    const parts = Compare.WEIGHTS.map((spec) => {
      const signal = signals[spec.key];
      const name = spec.label.toLowerCase();
      // The cell's own fraction, printed again: the sum and the row must add up to the same numbers.
      if (!signal.measured) return `${name} not scored`;
      return `${name} ${signal.share_text}`;
    });
    const missing = Compare.WEIGHT_TOTAL - used;
    const tail = missing > 0
      ? ` — the average is over the ${used} weight points that could be measured, not the full `
        + `${Compare.WEIGHT_TOTAL}, so ${missing} point(s) of weight are left out of both halves of this`
        + ' sum rather than scored as though they were won'
      : ` — every signal was measured, so the average is over the full ${Compare.WEIGHT_TOTAL}`;
    return `${parts.join('; ')} = ${earned}/${used} → ${score}${tail}.`;
  }

  static wordsOf(rows, { place }) {
    if (!rows.length) {
      return 'Nothing here to compare yet. Save a place with the heart on a card and it appears on '
        + 'this page.';
    }
    const top = rows[0];
    const best = (key) => rows.find((row) => row.signals[key] && row.signals[key].best);
    const leads = Compare.WEIGHTS
      .map((spec) => {
        const winner = best(spec.key);
        return winner ? `${spec.label.toLowerCase()} — ${winner.title || `Place ${winner.listing_id}`}` : null;
      })
      .filter(Boolean);
    const placeLine = place && place.label
      ? ` Trips are measured to ${place.label}.`
      : ' No destination is chosen, so the trip is not measured yet.';
    const head = rows.length === 1
      ? `One place is not a ranking: ${top.title || top.listing_id} is shown with what could be `
        + 'measured about it, and there is nothing here it is being compared against.'
      : top.score === null
        // No row has a score at all, so the page must not claim that one of them leads.
        ? `None of these ${rows.length} could be measured on any of the four signals, so there is no `
          + 'ranking here — each row below says what could not be read about it.'
        : `${top.title || `Place ${top.listing_id}`} leads these ${rows.length} on the weighted score`
          + `${top.partial ? ', scored out of ' + top.weight_used + ' weight points rather than the full '
            + Compare.WEIGHT_TOTAL : ''}.`;
    return `${head}${placeLine}${leads.length ? ` It is the best of the set on ${leads.join('; ')}.` : ''}`;
  }

  // ============================================================ small arithmetic, in one place

  /** Whole days from today until a 'YYYY-MM-DD' move-in date, or null when there is no date. */
  static daysUntil(value, today = Compare.today()) {
    const from = Compare.dayOf(value);
    const now = Compare.dayOf(today);
    if (!from || !now) return null;
    const DAY = 86400000;
    const days = Math.round((Date.UTC(from[0], from[1] - 1, from[2]) - Date.UTC(now[0], now[1] - 1, now[2])) / DAY);
    return days > 0 ? days : 0;
  }

  /** The three numbers of a date, from a Date, a 'YYYY-MM-DD' string, or nothing at all. */
  static dayOf(value) {
    if (value instanceof Date) {
      if (Number.isNaN(value.getTime())) return null;
      return [value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate()];
    }
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value || ''));
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  }

  /** "1 Nov" from a date column — the same spelling the cards and the offer form already use. */
  static dayText(value) {
    const parts = Compare.dayOf(value);
    if (!parts) return 'an unknown date';
    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `${parts[2]} ${MONTHS[parts[1] - 1]}`;
  }

  /**
   * The rent a tie-break compares, with the absent one pushed to the back.
   *
   * `null` coerces to 0 in a subtraction, and 0 is the *best* rent on this page: a place priced on
   * application would win a tie against a R1 room. Infinity loses every tie instead, and loses it in
   * the same direction whatever the other number is.
   */
  static rankRent(row) {
    return row.rent_zar === null ? Number.POSITIVE_INFINITY : row.rent_zar;
  }

  /** The score a sort compares, with the unmeasured one pushed to the back — `null` coerces to 0, which would tie it to a genuinely nil score. */
  static rankScore(row) {
    return row.score === null ? -1 : row.score;
  }

  /** A number that arrived, or `null` for the one that did not — `Number(null)` is 0, which is a figure. */
  static number(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  /** Hours as a person would say them: "40 min", "3 h", "2 days". */
  static hours(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n < 1) return `${Math.round(n * 60)} min`;
    if (n < 48) return `${Math.round(n * 10) / 10} h`;
    return `${Math.round(n / 24)} days`;
  }

  static today() { return new Date(); }
}

module.exports = Compare;
