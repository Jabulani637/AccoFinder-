'use strict';

/**
 * Brief §8 phase 4's comparison view — §5's "how seekers compare places", and the page is only as
 * wide as what the rows can answer.
 *
 * Three things are pinned here, and they are the three ways this feature could quietly become a lie:
 *
 *   - **the arithmetic** (§5's "disclose the ranking weights"): four signals, weights that add to 100,
 *     a score that is the weighted average of only the signals *that row* could be measured on, and the
 *     printed fractions adding up to the printed total. A row scored out of 60 that reads as a 100-out-
 *     of-100 verdict is the hidden weighting §5 forbids, just with an absent number instead of a paid
 *     one;
 *   - **the absences**: §5 asks for a rating, house condition and a next viewing slot that no table on
 *     this platform holds, so the model names them instead of the page inventing them, and five replies
 *     and four trips each say which of their own causes they are — "the peer did not answer" and "nobody
 *     has offered here yet" are different sentences about different things;
 *   - **the readers degrading to a gap, never a figure**: portal silent, the map service down, a saved
 *     place withdrawn, a row that will not hydrate. Each has to cost the seeker one visible gap and not
 *     a wrong score, and a read that *failed* must not be printed as a seeker who saved nothing.
 *
 * `Compare` is exercised as the pure model it is (fixed `today`, hand-made signals), `CompareService`
 * against stubs of the three readers with the shapes `PortalClient.responseTimes()` and
 * `MapsClient.route()` actually answer with, and the page through the real `Template`, `RequestLocals`
 * and `CompareController` — because the thing under test is what a seeker's browser is sent.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const Config = require('../src/core/Config');
const Template = require('../src/core/Template');
const UrlBuilder = require('../src/core/UrlBuilder');
const FlashStore = require('../src/core/FlashStore');
const RequestLocals = require('../src/middleware/RequestLocals');
const Listing = require('../src/models/Listing');
const Compare = require('../src/models/Compare');
const CompareService = require('../src/services/CompareService');
const CompareController = require('../src/controllers/CompareController');

const viewsDir = path.join(__dirname, '..', 'views');
const template = new Template({ viewsDir });

/** Every test says what "today" is: a move-in date 16 days away is the score, and a clock is not. */
const TODAY = '2026-10-16';

const SEEKER = { id: 7, role: 'seeker', isSeeker: true, canApply: true };

// ============================================================ the fixtures

/**
 * A live row, as every listing page has it. `id` 7 is the cheapest answer on two signals at once,
 * which is what the tie-break tests need.
 */
const listingRow = (over = {}) => Listing.fromRow({
  id: 7, title: 'Bright flat in Woodstock', description: 'Two rooms, own entrance.',
  city: 'Cape Town', suburb: 'Woodstock', rent_zar: '6500.00', deposit_zar: '6500.00',
  period: 'month', available_from: '2026-11-01', landlord_id: 3, pricing_mode: 'negotiable',
  lat: -33.9249, lng: 18.4241, ...over,
});

/** Portal's `/internal/response-times` row, as `NegotiationRepository.responseTimes()` shapes it. */
const replyRow = (over = {}) => ({
  threads: 0, asked: 0, answered: 0, awaiting: 0, median_hours: null, avg_hours: null, ...over,
});

/** `CompareService.tripOf()`'s own answer, so a model test never has to read a provider payload. */
const trip = (minutes, km = null, mode = 'car') => ({ minutes, km, mode });

const DEST = { lat: -33.93, lng: 18.56, label: 'CPUT City Campus' };

/**
 * The three places the model tests rank.
 *
 * R6 500 / 16 days / 4 h / 20 min · R5 000 / 46 days / 30 h / 40 min · R8 000 / move-in ready / portal
 * silent / no pin. That is 73, 40 and 33 out of 100, 60 and 60 — the best, the cheapest, and the row
 * whose own denominator is not the page's.
 */
const unitSet = () => [
  {
    listing: listingRow(),
    reply: replyRow({ threads: 6, asked: 6, answered: 5, awaiting: 1, median_hours: 4 }),
    commute: trip(20, 5), saved_at: '2026-10-15T10:00:00.000Z',
  },
  {
    listing: listingRow({ id: 8, title: 'Room in Observatory', suburb: 'Observatory',
      rent_zar: '5000.00', available_from: '2026-12-01' }),
    reply: replyRow({ threads: 3, asked: 3, answered: 3, median_hours: 30 }),
    commute: trip(40, 9.5), saved_at: '2026-10-14T10:00:00.000Z',
  },
  {
    listing: listingRow({ id: 9, title: 'Studio with no pin', suburb: 'De Bloem',
      rent_zar: '8000.00', available_from: '2026-10-10', lat: null, lng: null }),
    reply: null, commute: { reason: 'no_pin' }, saved_at: '2026-10-13T10:00:00.000Z',
  },
];

const rank = (over = {}) => Compare.of({ units: unitSet(), place: DEST, today: TODAY, ...over });

// ============================================================ the four signals, and the weights between them

test('the weights are four numbers that add to the total the page prints', () => {
  const sum = Compare.WEIGHTS.reduce((total, spec) => total + spec.weight, 0);
  assert.equal(sum, Compare.WEIGHT_TOTAL);
  assert.equal(Compare.WEIGHTS.length, 4);
  assert.deepEqual(Compare.WEIGHTS.map((s) => s.key), ['rent', 'move_in', 'reply', 'commute']);
  for (const spec of Compare.WEIGHTS) {
    assert.ok(spec.label.length > 8, `${spec.key} has a name a seeker reads, not a column name`);
    assert.ok(spec.why.length > 40, `${spec.key} says why it carries that much (§5's disclosure)`);
    assert.equal(spec.better, 'lower', 'every signal is smaller-is-better, so one normalisation fits');
  }
});

test('the rent outweighs everything paid once', () => {
  const weight = (key) => Compare.WEIGHTS.find((s) => s.key === key).weight;
  assert.ok(weight('rent') > weight('move_in'), '§5: rent is paid every month of the stay');
  assert.equal(weight('move_in'), weight('reply'));
  assert.equal(weight('reply'), weight('commute'));
});

test('the three §5 asks no table holds are named with the reason each is absent', () => {
  assert.deepEqual(Compare.ABSENT.map((gap) => gap.signal),
    ['Rating', 'House condition', 'Next viewing slot']);
  for (const gap of Compare.ABSENT) {
    assert.ok(gap.because.length > 60, `${gap.signal} is not dismissed with a dash`);
    // The reason is a fact about the schema, not a slur on the people in it: the sentence has to name
    // the record that is missing, and it must not put the absence down to anybody's behaviour.
    // ("invented" and "estimated" do appear in this copy — in the promise that we will not do it.)
    assert.match(gap.because, /\btable\b/, `${gap.signal} says which record is missing`);
    assert.equal(/\b(fault|blame|refus|ignor|lazy)\w*/i.test(gap.because), false,
      `${gap.signal} explains the record, it does not accuse anybody`);
  }
});

test('a signal is only ever in the score or in the absences, never both', () => {
  const scored = Compare.WEIGHTS.map((s) => s.key);
  const named = Compare.ABSENT.map((g) => g.signal.toLowerCase());
  for (const word of ['rating', 'condition', 'viewing']) {
    assert.equal(scored.some((key) => key.includes(word)), false, `${word} is not scored`);
    assert.equal(named.some((s) => s.includes(word)), true, `${word} is named on the page`);
  }
});

test('nothing about the person is an input, and nothing about the landlord either', () => {
  const clean = Compare.of({ units: [{ listing: listingRow(), reply: replyRow({ asked: 4, answered: 4,
    awaiting: 0, median_hours: 4 }), commute: trip(20, 5) }], place: DEST, today: TODAY });
  // The same unit with the private columns a landlord sets and a seeker types still has one score:
  // §7's ban on personalised pricing is a shape rule, and this is the shape that proves it.
  const loaded = Compare.of({
    units: [{
      listing: listingRow({
        price_floor_zar: 5200, auto_accept_zar: 6300, monthly_income: 90000, applicant_id: 99,
        disclosure_token: 'tok-secret', email: 'seeker@example.test',
        landlord: { id: 3, email: 'landlord@example.test' },
      }),
      reply: replyRow({ asked: 4, answered: 4, awaiting: 0, median_hours: 4, landlord_email: 'x@y.z' }),
      commute: trip(20, 5),
    }],
    place: DEST, today: TODAY,
  });
  assert.equal(loaded.units[0].score, clean.units[0].score,
    'the same place, the same signals, the same score — whatever else the row carries');
  assert.equal(JSON.stringify(loaded).includes('tok-secret'), false);
  assert.equal(JSON.stringify(loaded).includes('90000'), false);
  assert.equal(JSON.stringify(loaded).includes('price_floor'), false,
    'the model output is the page input, so a private column cannot ride along');
});

test('the score is built from the four signals and nothing else', () => {
  const out = rank();
  assert.deepEqual(Object.keys(out.units[0].signals).sort(), ['commute', 'move_in', 'rent', 'reply']);
  assert.match(out.guardrail, /No landlord can buy a place/, '§5: no hidden paid placement');
  assert.match(out.guardrail, /not a figure worked out from who is looking/);
});

// ============================================================ the arithmetic

test('the best of the set scores full marks on a signal and the worst scores none', () => {
  const out = rank();
  const byId = new Map(out.units.map((u) => [u.listing_id, u]));
  assert.equal(byId.get('8').signals.rent.share_text, '40/40', 'R5 000 is the cheapest here');
  assert.equal(byId.get('8').signals.rent.best, true);
  assert.equal(byId.get('9').signals.rent.share_text, '0/40', 'and R8 000 the dearest');
  assert.equal(byId.get('9').signals.rent.best, false);
  assert.equal(byId.get('7').signals.reply.share_text, '20/20');
  assert.equal(byId.get('8').signals.reply.share_text, '0/20');
});

test('the score is the weighted average it prints, in the order a seeker reads it', () => {
  const out = rank();
  assert.deepEqual(out.units.map((u) => [u.rank, u.listing_id, u.score]),
    [[1, '7', 73], [2, '8', 40], [3, '9', 33]]);
  assert.equal(out.units[1].weight_used, 100);
  assert.equal(out.units[1].partial, false);
  // 20 + 13 + 20 + 20 over 100 for the leader, and nothing else went into it.
  assert.deepEqual(Object.values(out.units[0].signals).map((s) => s.part), [20, 13, 20, 20]);
});

test('a row missing two signals is scored out of its own denominator and says so', () => {
  const gap = rank().units.find((u) => u.listing_id === '9');
  assert.equal(gap.weight_used, 60, 'the rent and the date, and nothing else could be read');
  assert.equal(gap.weight_total, 100);
  assert.equal(gap.partial, true);
  assert.equal(gap.score, 33, '20 of 60 is a third, not a third of a hundred');
  assert.match(gap.score_line, /= 20\/60 → 33/);
  assert.match(gap.score_line, /the average is over the 60 weight points that could be measured/);
  assert.match(gap.score_line, /40 point\(s\) of weight are left out of both halves/);
  assert.match(gap.signals.reply.share_text, /^not scored$/);
  assert.match(gap.signals.commute.share_text, /^not scored$/);
});

test('every printed fraction adds up to the printed sum', () => {
  for (const unit of rank().units) {
    const parts = Compare.WEIGHTS
      .map((spec) => unit.signals[spec.key])
      .filter((signal) => signal.measured)
      .map((signal) => signal.part);
    const earned = parts.reduce((total, part) => total + part, 0);
    const printed = /=\s*(\d+)\/(\d+)/.exec(unit.score_line);
    assert.equal(Number(printed[1]), earned, unit.title);
    assert.equal(Number(printed[2]), unit.weight_used, unit.title);
    assert.equal(unit.score, Math.round((earned / unit.weight_used) * 100), unit.title);
    for (const spec of Compare.WEIGHTS) {
      const signal = unit.signals[spec.key];
      if (!signal.measured) continue;
      assert.equal(signal.share_text, `${signal.part}/${spec.weight}`, spec.key);
      assert.ok(unit.score_line.includes(signal.share_text), `${spec.key} is in the sum it is in`);
    }
  }
});

test('a tie gives nobody points: every unit equal is every unit at full marks', () => {
  const out = Compare.of({
    units: [
      { listing: listingRow(), reply: replyRow({ asked: 4, answered: 4, median_hours: 5 }), commute: trip(10, 2) },
      { listing: listingRow({ id: 11 }), reply: replyRow({ asked: 4, answered: 4, median_hours: 5 }), commute: trip(10, 2) },
    ],
    place: DEST, today: TODAY,
  });
  assert.deepEqual(out.units.map((u) => u.score), [100, 100]);
  assert.equal(out.units.every((u) => Object.values(u.signals).every((s) => s.best === false)), true,
    'and no chip claims one of them is the best of a set that is identical');
});

test('one place is the best answer available to itself, and is not called a ranking', () => {
  const out = Compare.of({ units: unitSet().slice(0, 1), place: DEST, today: TODAY });
  assert.equal(out.units.length, 1);
  assert.equal(out.units[0].score, 100, 'a single measured row is not penalised for having no company');
  assert.match(out.words, /^One place is not a ranking/);
  assert.equal(out.units[0].signals.rent.best, false, 'bounds.max equals bounds.min, so nothing is won');
});

test('four places is the most the page ranks, and it ranks them from what fits', () => {
  const six = [7, 8, 9, 10, 11, 12].map((id) => ({
    listing: listingRow({ id, rent_zar: String(5000 + id) }),
    reply: replyRow({ asked: 4, answered: 4, median_hours: id }),
    commute: trip(id),
  }));
  const out = Compare.of({ units: six, place: DEST, today: TODAY });
  assert.equal(out.units.length, Compare.MAX_UNITS);
  assert.deepEqual(out.units.map((u) => u.listing_id), ['7', '8', '9', '10']);
  // The rows keep the ids the shortlist handed over, which are numbers straight out of Postgres; the
  // model turns them into strings only for its own printed `listing_id`.
  assert.deepEqual(six.slice(0, 4).map((u) => u.listing.id), [7, 8, 9, 10],
    'the first four the seeker saved, which is the slice CompareService hands it');
});

test('a place with nothing measurable has no score rather than a zero', () => {
  const out = Compare.of({
    units: [{ listing: listingRow({ rent_zar: null, available_from: null }), reply: null, commute: null }],
    today: TODAY,
  });
  assert.equal(out.units[0].score, null);
  assert.equal(out.units[0].score_text, '—', 'a dash, not 0: zero would be a verdict about the place');
  assert.equal(out.units[0].weight_used, 0);
  assert.equal(out.units[0].partial, true,
    '0 weight points out of 100 is still a partial row — the view prints "nothing measured" here '
    + 'rather than the fraction, so the cell never says "out of 0"');
  assert.match(out.units[0].score_line, /^Nothing about this place could be measured/);
  assert.equal(out.units[0].signals.rent.text, 'POA');
  assert.equal(out.units[0].signals.move_in.text, 'No date');
});

test('price on application is not a rent of zero, and does not win the tie', () => {
  const out = Compare.of({
    units: [
      { listing: listingRow({ id: 1, rent_zar: null }), reply: null, commute: null },
      { listing: listingRow({ id: 2, rent_zar: '1.00' }), reply: null, commute: null },
    ],
    today: TODAY,
  });
  assert.equal(out.units.find((u) => u.listing_id === '1').signals.rent.measured, false);
  assert.equal(out.units.find((u) => u.listing_id === '2').signals.rent.value, 1);
  // Both rows scored out of the same 60 with the same date, so the tie-break decides the order.
  assert.equal(out.units[0].rent_zar, 1, 'the R1 place is first; a POA unit has no price to be cheapest with');
});

test('a set nobody could measure is not said to be led by anybody', () => {
  const out = Compare.of({
    units: [
      { listing: listingRow({ id: 1, rent_zar: null, available_from: null }), reply: null, commute: null },
      { listing: listingRow({ id: 2, rent_zar: null, available_from: null }), reply: null, commute: null },
    ],
    today: TODAY,
  });
  assert.deepEqual(out.units.map((u) => u.score), [null, null], 'no row has a score to be first on');
  assert.deepEqual(out.units.map((u) => u.weight_used), [0, 0]);
  assert.match(out.words, /^None of these 2 could be measured on any of the four signals/);
  assert.equal(out.words.includes('leads these'), false,
    'the sentence a seeker reads must not claim a winner out of two rows of gaps');
  // `null` is not zero: a row nobody could measure has to fall behind one that scored a single point,
  // or an unreadable place would be ranked above a place the page knows something about.
  const mixed = Compare.of({
    units: [
      { listing: listingRow({ id: 1, rent_zar: null, available_from: null }), reply: null, commute: null },
      { listing: listingRow({ id: 2, available_from: '2026-10-17' }), reply: null, commute: null },
    ],
    today: TODAY,
  });
  assert.equal(mixed.units[0].listing_id, '2', 'the place with a date in it is first');
  assert.equal(mixed.units[1].listing_id, '1');
});

test('the two numbers a score is made of are both shown, so a 100 cannot read as a verdict', () => {
  const out = rank();
  assert.match(out.note, /ranks the places you picked against each other/);
  assert.match(out.note, /what could be measured about it/);
  assert.equal(out.unmeasured.length, 0);
  assert.deepEqual(out.measured, ['rent', 'move_in', 'reply', 'commute']);
});

test('the rent is the figure every seeker is shown for that unit, discount included', () => {
  const promo = listingRow({ advertised: { price: 6000, was: 6500, off: 500,
    label: 'Move-in special', ends_on: '2026-10-31' } });
  assert.equal(promo.isDiscounted, true, 'sanity: the row really is discounted');
  const out = Compare.of({ units: [{ listing: promo }, { listing: listingRow({ id: 8, rent_zar: '6200.00' }) }],
    today: TODAY });
  const unit = out.units.find((u) => u.listing_id === '7');
  assert.equal(unit.signals.rent.value, 6000, '§6: one price at a time, and it is the advertised one');
  assert.equal(unit.signals.rent.text, 'R6 000 p.m.');
  assert.match(unit.signals.rent.words, /discount included while its window runs/);
  assert.equal(out.units.find((u) => u.listing_id === '8').signals.rent.value, 6200,
    'so the undiscounted unit is beaten by a figure a seeker really was shown');
});

test('a move-in date in the past is ready, not negative', () => {
  const out = Compare.of({
    units: [
      { listing: listingRow({ available_from: '2026-10-10' }), reply: null, commute: null },
      { listing: listingRow({ id: 8, available_from: '2026-10-16' }), reply: null, commute: null },
    ],
    today: TODAY,
  });
  assert.equal(out.units.find((u) => u.listing_id === '7').signals.move_in.value, 0);
  assert.equal(out.units.find((u) => u.listing_id === '8').signals.move_in.value, 0);
  assert.equal(out.units[0].signals.move_in.text, 'Move-in ready');
  assert.match(out.units[0].signals.move_in.words, /which has passed/);
  assert.equal(Compare.daysUntil('2026-11-01', TODAY), 16);
  assert.equal(Compare.daysUntil(null, TODAY), null, 'no date is not today');
});

test('the day a row quotes is the day on the listing, read across a leap year', () => {
  assert.equal(Compare.dayText('2026-11-01'), '1 Nov');
  assert.equal(Compare.dayText('2027-01-05'), '5 Jan', 'no month shifted by a UTC day');
  assert.equal(Compare.dayText(null), 'an unknown date');
});

// ============================================================ §5's reply time: five absences, one figure

test('a landlord who answers is scored on the median, and the counts come with it', () => {
  const fast = Compare.replySignal(replyRow({ asked: 4, answered: 3, awaiting: 1, median_hours: 6.5 }));
  assert.equal(fast.measured, true);
  assert.equal(fast.state, 'measured');
  assert.equal(fast.text, '6.5 h');
  assert.equal(fast.value, 6.5);
  assert.match(fast.words, /Half the offers made on this unit got their first answer within 6\.5 h/);
  assert.match(fast.words, /3 of 4 offer\(s\) answered, 1 still waiting/);
  assert.match(fast.words, /auto-accept or refuse line counts as an answer/);
});

test('an answer that arrived instantly is not a landlord who took nought minutes', () => {
  const instant = Compare.replySignal(replyRow({ asked: 3, answered: 3, median_hours: 0 }));
  assert.equal(instant.measured, true, '0 hours is the fastest answer there is, and portal rounds to it');
  assert.equal(instant.text, 'seconds');
  assert.match(instant.words, /within seconds/);
});

test('a missing median is missing, and is not read as nil hours', () => {
  // The bug this pins: `Number(null)` is 0, and 0 would have made an unreadable unit the quickest
  // landlord on the page. Portal sends `median_hours: null` when no answer has a measurable gap.
  const absent = Compare.replySignal(replyRow({ asked: 3, answered: 3, median_hours: null }));
  assert.equal(absent.measured, false);
  assert.equal(absent.state, 'unmeasured');
  assert.match(absent.words, /could not be read for any of them/);
  assert.equal(absent.text, '3/3', 'the count the seeker is still owed');
});

test('the peer not answering is AccoFinder\'s gap, not the landlord\'s', () => {
  const dark = Compare.replySignal(null);
  assert.equal(dark.measured, false);
  assert.equal(dark.state, 'unreadable');
  assert.equal(dark.text, '—');
  assert.match(dark.words, /could not be read just now/);
  assert.equal(dark.words.includes('landlord'), false, 'and the sentence blames nobody');
});

test('a unit nobody has offered on says so, in the same words portal\'s absence means', () => {
  const none = Compare.replySignal(CompareService.NO_THREADS);
  assert.equal(none.state, 'none');
  assert.match(none.words, /Nobody has made an offer on this unit yet/);
  assert.notEqual(none.words, Compare.replySignal(null).words,
    'the two absences are two sentences; a seeker reading the wrong one is reading a wrong fact');
});

test('offers with no answer at all are a fact worth weighing, not a slow average', () => {
  const ignored = Compare.replySignal(replyRow({ threads: 4, asked: 4, answered: 0, awaiting: 4 }));
  assert.equal(ignored.measured, false);
  assert.equal(ignored.state, 'silent');
  assert.equal(ignored.text, '0/4');
  assert.match(ignored.words, /none has had an answer yet/);
  assert.match(ignored.words, /a fact a seeker may want to weigh/);
});

test('two answers are a count, not a habit', () => {
  const thin = Compare.replySignal(replyRow({ asked: 2, answered: 2, median_hours: 3 }));
  assert.equal(thin.measured, false, '§5: MIN_REPLY_ANSWERS is what makes a median a habit');
  assert.equal(thin.state, 'thin');
  assert.equal(thin.text, '2/2');
  assert.match(thin.words, /under 3 answers/);
  assert.match(thin.words, /left out of the score/);
  assert.equal(Compare.MIN_REPLY_ANSWERS, 3);
});

// ============================================================ §5's ETA: four reasons a trip is not measured

test('a measured trip is the map service\'s minutes, not a straight line', () => {
  const driven = Compare.commuteSignal(trip(12.4, 3.5));
  assert.equal(driven.measured, true);
  assert.equal(driven.text, '12 min (3.5 km)');
  assert.equal(driven.value, 12.4, 'the score reads the unrounded number, the cell the rounded one');
  assert.match(driven.words, /About 12 minutes by car — 3\.5 km/);
  assert.match(driven.words, /rather than guessed from a straight line/);
  const walked = Compare.commuteSignal(trip(5, null, 'walking'));
  assert.equal(walked.text, '5 min');
  assert.match(walked.words, /by walking/);
});

test('the four ways a trip fails print four different sentences', () => {
  const cases = {
    no_place: 'No destination was chosen',
    no_pin: 'no map pin',
    no_route: 'could not find a route',
    unreachable: 'did not answer',
  };
  for (const [state, phrase] of Object.entries(cases)) {
    const signal = Compare.commuteSignal({ reason: state });
    assert.equal(signal.measured, false, state);
    assert.equal(signal.state, state);
    assert.match(signal.words, new RegExp(phrase), state);
    assert.equal(signal.text, '—', `${state} is a gap, not a zero-minute trip`);
  }
});

test('no object at all is the seeker not having chosen a place yet', () => {
  const none = Compare.commuteSignal(null);
  assert.equal(none.state, 'no_place');
  assert.match(none.words, /Pick the place you travel to/);
});

test('an answer with no minutes in it is a failed route, not a missing destination', () => {
  const junk = Compare.commuteSignal({ minutes: 0, km: 0 });
  assert.equal(junk.measured, false);
  assert.equal(junk.state, 'no_route', 'the page must not tell a seeker to choose a place they chose');
  const text = Compare.commuteSignal({ minutes: 'soon' });
  assert.equal(text.state, 'no_route');
});

// ============================================================ the words under the table

test('an empty list is described as an empty list, in the same words the page prints', () => {
  const out = Compare.of({ units: [], today: TODAY });
  assert.deepEqual(out.units, []);
  assert.deepEqual(out.measured, []);
  assert.match(out.words, /Nothing here to compare yet/);
});

test('the summary names the leader, the destination and who wins each signal', () => {
  const out = rank();
  assert.match(out.words, /^Bright flat in Woodstock leads these 3 on the weighted score/);
  assert.match(out.words, /Trips are measured to CPUT City Campus/);
  assert.match(out.words, /what it costs each month — Room in Observatory/);
  assert.match(out.words, /how soon you could move in — Studio with no pin/);
});

test('a partial leader says out of what it leads', () => {
  const out = Compare.of({
    units: [
      { listing: listingRow(), reply: null, commute: { reason: 'no_place' } },
      { listing: listingRow({ id: 8, rent_zar: '9000.00', available_from: '2026-12-01' }),
        reply: null, commute: { reason: 'no_place' } },
    ],
    today: TODAY,
  });
  assert.equal(out.units[0].score, 100);
  assert.equal(out.units[0].weight_used, 60);
  assert.match(out.words, /scored out of 60 weight points rather than the full 100/);
  assert.match(out.words, /No destination is chosen, so the trip is not measured yet/);
});

// ============================================================ the readers behind the page

/** The seeker's bookmarks, newest first, as `DemandService.shortlist()` answers. */
class StubDemand {
  constructor(marks = [], over = {}) {
    this.marks = marks;
    this.boom = over.boom || null;
    this.calls = 0;
  }

  async shortlist(user) {
    this.calls += 1;
    if (this.boom === 'marks') throw new Error('demand is not answering');
    return this.marks;
  }
}

/** `ListingRepository.findLiveByIds()` — deliberately unordered, because the real one is. */
class StubRepo {
  constructor(rows = [], over = {}) {
    this.rows = rows;
    this.boom = over.boom || null;
    this.asked = [];
  }

  async findLiveByIds(ids) {
    this.asked.push(ids.slice());
    if (this.boom === 'rows') throw new Error('the units could not be read');
    return this.rows;
  }
}

class StubHydrator {
  constructor(over = {}) {
    this.boom = over.boom || null;
    this.shape = over.shape || null;
    this.asked = [];
  }

  async hydrate(rows) {
    this.asked.push(rows.map((row) => row.id));
    if (this.boom === 'hydrate') throw new Error('the landlord could not be read');
    const listings = rows.map((row) => Listing.fromRow(row));
    return this.shape === 'short' ? listings.slice(0, 1) : listings;
  }
}

/** `PortalClient.responseTimes()`: a Map keyed by listing id, or `null` for a peer that did not answer. */
class StubPortal {
  constructor(rows = null, over = {}) {
    this.rows = rows;
    this.boom = over.boom || null;
    this.calls = [];
  }

  async responseTimes(ids) {
    this.calls.push(ids.slice());
    if (this.boom === 'portal') throw new Error('portal is not answering');
    if (this.rows === null) return null;
    const byId = new Map(this.rows.map((row) => [String(row.listing_id), row]));
    return new Map(ids.map((id) => String(id)).filter((id) => byId.has(id)).map((id) => [id, byId.get(id)]));
  }
}

/** `MapsClient.route()`: `{ok, routes}` — it does not throw, and neither does a 404 from the provider. */
class StubMaps {
  constructor(answer = null, over = {}) {
    this.answer = answer;
    this.boom = over.boom || null;
    this.asked = [];
  }

  async route({ from, to }) {
    this.asked.push([from.lat, from.lng, to.lat, to.lng].join(','));
    if (this.boom === 'maps') throw new Error('the map service is down');
    return this.answer;
  }
}

class StubPromotions {
  constructor(advertised = null, over = {}) {
    this.advertised = advertised;
    this.boom = over.boom || null;
    this.calls = 0;
  }

  async attach(listings) {
    this.calls += 1;
    if (this.boom === 'promo') throw new Error('portal refused the price');
    if (this.advertised) for (const listing of listings) listing.advertised = this.advertised;
  }
}

const routeAnswer = ({ driving = null, walking = null }) => ({
  ok: true,
  routes: {
    ...(driving ? { driving: { ok: true, ...driving } } : {}),
    ...(walking ? { walking: { ok: true, ...walking } } : {}),
  },
});

const service = (over = {}) => new CompareService({
  demandService: 'demandService' in over ? over.demandService : new StubDemand([
    { id: 7, saved_at: '2026-10-15T10:00:00.000Z' },
    { id: 8, saved_at: '2026-10-14T10:00:00.000Z' },
    { id: 9, saved_at: '2026-10-13T10:00:00.000Z' },
  ]),
  listingRepo: 'listingRepo' in over ? over.listingRepo : new StubRepo([
    // Out of the seeker's order on purpose: 9 first, then 8, then 7.
    { id: 9, title: 'Studio with no pin', suburb: 'De Bloem', city: 'Cape Town', rent_zar: '8000.00',
      period: 'month', available_from: '2026-10-10', landlord_id: 3, saved_at: '2026-10-13T10:00:00.000Z' },
    { id: 8, title: 'Room in Observatory', suburb: 'Observatory', city: 'Cape Town', rent_zar: '5000.00',
      period: 'month', available_from: '2026-12-01', landlord_id: 3, lat: -33.99, lng: 18.48,
      saved_at: '2026-10-14T10:00:00.000Z' },
    { id: 7, title: 'Bright flat in Woodstock', suburb: 'Woodstock', city: 'Cape Town', rent_zar: '6500.00',
      period: 'month', available_from: '2026-11-01', landlord_id: 3, lat: -33.9249, lng: 18.4241,
      saved_at: '2026-10-15T10:00:00.000Z' },
  ]),
  listingService: 'listingService' in over ? over.listingService : new StubHydrator(),
  promotionService: 'promotionService' in over ? over.promotionService : null,
  portal: 'portal' in over ? over.portal : new StubPortal([
    { listing_id: 7, ...replyRow({ threads: 6, asked: 6, answered: 5, awaiting: 1, median_hours: 4 }) },
    { listing_id: 8, ...replyRow({ threads: 3, asked: 3, answered: 3, median_hours: 30 }) },
  ]),
  maps: 'maps' in over ? over.maps : new StubMaps(routeAnswer({ driving: { minutes: 18, km: 6 } })),
  logger: over.logger || null,
});

const rowsOf = (page) => page.compare.units.map((u) => ({
  id: u.listing_id, score: u.score, reply: u.signals.reply.state, commute: u.signals.commute.state,
}));

test('the page is the seeker\'s own list, in the order they saved it, not Postgres\' order', async () => {
  const page = await service().forUser(SEEKER, { today: TODAY });
  assert.equal(page.saved, 3);
  assert.equal(page.live, 3);
  assert.equal(page.withdrawn, 0);
  assert.equal(page.read_failed, false);
  // The repository answered 9, 8, 7; the bookmarks are 7, 8, 9, so the order that reaches `Compare`
  // — and therefore the first four of a longer list — is the seeker's.
  assert.deepEqual(page.compare.units.map((u) => u.order), [0, 1, 2]);
  const byId = new Map(page.compare.units.map((u) => [u.listing_id, u]));
  assert.equal(byId.get('7').saved_at.toISOString ? byId.get('7').saved_at.toISOString()
    : String(byId.get('7').saved_at), '2026-10-15T10:00:00.000Z', 'and each row carries its own stamp');
  assert.equal(String(byId.get('9').saved_at), '2026-10-13T10:00:00.000Z');
});

test('a saved place that was taken down is counted, not dropped in silence', async () => {
  const repo = new StubRepo([{ id: 7, title: 'Bright flat in Woodstock', city: 'Cape Town',
    suburb: 'Woodstock', rent_zar: '6500.00', period: 'month', available_from: '2026-11-01' }]);
  const page = await service({ listingRepo: repo }).forUser(SEEKER, { today: TODAY });
  assert.equal(page.saved, 3, 'three bookmarks');
  assert.equal(page.live, 1, 'one of them still stands');
  assert.equal(page.withdrawn, 2, 'and the page can say what happened to the other two');
  assert.equal(page.compare.units.length, 1);
});

test('a read that failed is not a seeker who saved nothing', async () => {
  const lines = [];
  const watched = service({ listingRepo: new StubRepo([], { boom: 'rows' }),
    logger: { warn: (m, meta) => lines.push([m, meta.message]) } });
  const page = await watched.forUser(SEEKER, { today: TODAY });
  assert.equal(page.saved, 3, 'the bookmarks were read');
  assert.equal(page.live, 0, 'the units were not');
  assert.equal(page.withdrawn, 0, 'so nothing here may claim two places were withdrawn');
  assert.equal(page.read_failed, true, 'and the page says it could not read them instead');

  const same = service({ demandService: new StubDemand([], { boom: 'marks' }) });
  const empty = await same.forUser(SEEKER, { today: TODAY });
  assert.equal(empty.saved, 0);
  assert.equal(empty.read_failed, true, 'a shortlist that would not answer is also not an empty list');
  assert.deepEqual(lines, [['saved units not read', 'the units could not be read']],
    'the failure is quiet on the page and not quiet in the log');
});

test('the four saved places are asked for in one trip and the rest are not fetched', async () => {
  const repo = new StubRepo([7, 8, 9, 10, 11, 12].map((id) => ({
    id, title: `Place ${id}`, city: 'Cape Town', rent_zar: '6000.00', period: 'month',
    available_from: '2026-11-01',
  })));
  const demand = new StubDemand([7, 8, 9, 10, 11, 12].map((id) => ({ id, saved_at: '2026-10-15' })));
  const hydrator = new StubHydrator();
  const portal = new StubPortal(null);
  const page = await service({ listingRepo: repo, demandService: demand, listingService: hydrator, portal })
    .forUser(SEEKER, { today: TODAY });
  assert.deepEqual(repo.asked, [[7, 8, 9, 10, 11, 12]], 'all six asked about at once');
  assert.deepEqual(hydrator.asked, [[7, 8, 9, 10]], 'and only the four the page is allowed to show go further');
  assert.deepEqual(portal.calls, [[7, 8, 9, 10]], 'the cap is applied before the peer is asked, not after');
  assert.equal(page.compare.units.length, Compare.MAX_UNITS);
  assert.equal(page.saved, 6);
  assert.equal(page.live, 4);
  // The two places this page did not print are beyond its own limit, not off the platform. Calling them
  // withdrawn would tell the seeker that their landlord took a place down that is still for rent.
  assert.equal(page.withdrawn, 0, 'the cap is not a takedown');
  assert.equal(page.beyond, 2);
});

test('portal not answering leaves every row unscored on reply time and ranked on the rest', async () => {
  const portal = new StubPortal(null);
  const page = await service({ portal }).forUser(SEEKER, { destination: DEST, today: TODAY });
  assert.deepEqual(portal.calls, [[7, 8, 9]], 'one batch for the page');
  for (const unit of page.compare.units) {
    assert.equal(unit.signals.reply.state, 'unreadable', unit.title);
    assert.equal(unit.signals.reply.share_text, 'not scored');
  }
  assert.equal(page.compare.units[0].weight_used, 80, 'rent, date and trip still rank the places');
  assert.equal(page.compare.unmeasured.includes('reply'), true);
});

test('a unit that is not in portal\'s map has no offers, which is not the same as no answer', async () => {
  const page = await service({ portal: new StubPortal([
    { listing_id: 7, ...replyRow({ asked: 6, answered: 5, median_hours: 4 }) },
    { listing_id: 8, ...replyRow({ asked: 3, answered: 3, median_hours: 30 }) },
  ]) }).forUser(SEEKER, { today: TODAY });
  const byId = new Map(page.compare.units.map((u) => [u.listing_id, u]));
  assert.equal(byId.get('9').signals.reply.state, 'none');
  assert.match(byId.get('9').signals.reply.words, /Nobody has made an offer on this unit yet/);
  assert.equal(byId.get('7').signals.reply.state, 'measured');
});

test('a portal that throws is the same gap as a portal that says nothing', async () => {
  for (const portal of [new StubPortal(null), new StubPortal([], { boom: 'portal' }),
    new StubPortal([{ listing_id: 7, asked: 2, answered: 2, median_hours: 1 }])]) {
    const page = await service({ portal }).forUser(SEEKER, { today: TODAY });
    assert.ok(page.compare.units.length > 0, 'the page survives every one of them');
    assert.equal(page.compare.units.some((u) => u.signals.reply.measured === undefined), false);
  }
  const thin = await service({ portal: new StubPortal([{ listing_id: 7, asked: 2, answered: 2,
    median_hours: 1 }]) }).forUser(SEEKER, { today: TODAY });
  assert.equal(new Map(thin.compare.units.map((u) => [u.listing_id, u])).get('7').signals.reply.state,
    'thin', 'and a real but small count is the third answer, not an outage');
});

test('the map service answers a trip, and its outage costs the trip only', async () => {
  // The portal keeps its default answers here: an outage in one reader must cost that reader's signal
  // and nothing else, so the other three still have to be there for the assertion to mean anything.
  const down = await service({ maps: new StubMaps({ ok: false, problem: 'provider 503', routes: {} }) })
    .forUser(SEEKER, { destination: DEST, today: TODAY });
  const byId = new Map(down.compare.units.map((u) => [u.listing_id, u]));
  assert.equal(byId.get('7').signals.commute.state, 'unreachable');
  assert.match(byId.get('7').signals.commute.words, /did not answer/);
  assert.equal(byId.get('7').signals.reply.state, 'measured', 'the landlord still has a reply score');
  assert.equal(byId.get('7').weight_used, 80, 'the rent, the date and the answer time still rank them');

  const thrown = await service({ maps: new StubMaps(null, { boom: 'maps' }) })
    .forUser(SEEKER, { destination: DEST, today: TODAY });
  assert.equal(thrown.compare.units.find((u) => u.listing_id === '7').signals.commute.state,
    'unreachable', 'a client that should not throw still cannot make the page throw');
});

test('a unit with no pin is never asked about, and says it has no pin', async () => {
  const maps = new StubMaps(routeAnswer({ driving: { minutes: 20, km: 5 } }));
  const page = await service({ maps, portal: new StubPortal([]) })
    .forUser(SEEKER, { destination: DEST, today: TODAY });
  assert.equal(maps.asked.length, 2, 'two pinned units, two routes; the third is not asked for');
  assert.match(maps.asked[0], new RegExp(`${DEST.lat},${DEST.lng}$`), 'to the place the seeker chose');
  const rows = new Map(page.compare.units.map((u) => [u.listing_id, u.signals.commute]));
  assert.equal(rows.get('9').state, 'no_pin');
  assert.equal(rows.get('7').measured, true);
});

test('no destination chosen means no route is asked for at all', async () => {
  const maps = new StubMaps(routeAnswer({ driving: { minutes: 20, km: 5 } }));
  const page = await service({ maps, portal: new StubPortal([]) }).forUser(SEEKER, { today: TODAY });
  assert.deepEqual(maps.asked, []);
  assert.equal(page.compare.units.every((u) => u.signals.commute.state === 'no_place'), true);
  assert.deepEqual(page.compare.unmeasured, ['reply', 'commute'],
    'the page says which two of the four signals it could not rank on');
});

test('a car route is the trip; walking is only asked of when the road did not answer', async () => {
  assert.deepEqual(CompareService.tripOf(routeAnswer({ driving: { minutes: 18, km: 6 },
    walking: { minutes: 90, km: 6 } })), { minutes: 18, km: 6, mode: 'car' });
  assert.deepEqual(CompareService.tripOf(routeAnswer({ driving: { ok: false }, walking: { minutes: 22, km: 1.4 } })),
    { minutes: 22, km: 1.4, mode: 'walking' });
  assert.equal(CompareService.tripOf(routeAnswer({ driving: { minutes: 0, km: 0 },
    walking: { minutes: 9, km: 0.6 } })).mode, 'walking', '0 minutes is no trip, and would rank first');
  assert.deepEqual(CompareService.tripOf(routeAnswer({})), { reason: 'no_route' });
  assert.deepEqual(CompareService.tripOf({ ok: false, problem: 'down', routes: {} }),
    { reason: 'unreachable' });
  assert.deepEqual(CompareService.tripOf(null), { reason: 'unreachable' });
});

test('the advertised price is attached before the rent is ranked', async () => {
  const promotions = new StubPromotions({ price: 6000, was: 6500, off: 500, label: 'Move-in special',
    ends_on: '2026-10-31' });
  const page = await service({ promotionService: promotions, portal: new StubPortal([]) })
    .forUser(SEEKER, { today: TODAY });
  assert.equal(promotions.calls, 1, 'one batch for a page of cards, the same seam every card uses');
  const cheapest = page.compare.units.find((u) => u.listing_id === '7');
  assert.equal(cheapest.signals.rent.value, 6000, '§6: the score uses the figure the seeker was shown');
  assert.equal(cheapest.signals.rent.text, 'R6 000 p.m.');

  const refused = await service({ promotionService: new StubPromotions(null, { boom: 'promo' }),
    portal: new StubPortal([]) }).forUser(SEEKER, { today: TODAY });
  assert.equal(refused.compare.units.find((u) => u.listing_id === '7').signals.rent.value, 6500,
    'a portal that would not answer leaves the asking rent standing, and a page');
});

test('a listing that will not hydrate is still ranked on its own row', async () => {
  const page = await service({ listingService: new StubHydrator({ boom: 'hydrate' }),
    portal: new StubPortal([]) }).forUser(SEEKER, { today: TODAY });
  assert.equal(page.live, 3, 'the landlord behind the unit is not one of the four signals');
  assert.equal(page.compare.units[0].signals.rent.measured, true);

  const short = await service({ listingService: new StubHydrator({ shape: 'short' }),
    portal: new StubPortal([]) }).forUser(SEEKER, { today: TODAY });
  assert.equal(short.live, 3, 'and an answer that lost a row is not trusted with three fewer places');
});

test('a service with nothing wired answers an empty page rather than a stack', async () => {
  const bare = new CompareService();
  const page = await bare.forUser(SEEKER, { today: TODAY });
  assert.deepEqual(rowsOf(page), []);
  assert.equal(page.saved, 0);
  assert.equal(page.read_failed, false, 'no reader is not a reader that failed');
  assert.match(page.compare.words, /Nothing here to compare yet/);
});

// ============================================================ the destination, in the URL and nowhere else

test('a pin in the query is the destination; anything else is no destination', () => {
  assert.deepEqual(CompareService.destination({ to_lat: '-33.93', to_lng: '18.56',
    to_label: '  CPUT   City  Campus ' }), { lat: -33.93, lng: 18.56, label: 'CPUT City Campus' });
  assert.deepEqual(CompareService.destination({ to_lat: '-33.9', to_lng: '18.5' }),
    { lat: -33.9, lng: 18.5, label: 'the place you chose' }, 'the page still names what it measured to');
  assert.equal(CompareService.destination({}), null);
  assert.equal(CompareService.destination({ to_lat: '999', to_lng: '0' }), null,
    'the same ±90/±180 rule the find page applies to a hand-typed pin');
  assert.equal(CompareService.destination({ to_lat: 'not-a-lat', to_lng: '18.5' }), null);
  assert.equal(CompareService.destination({ to_lat: '-33.9', to_lng: '' }), null);
  assert.equal(CompareService.destination({ to_lat: '-33.9', to_lng: '18.5', to_label: 'x'.repeat(400) })
    .label.length, 120, 'a label is page copy, not a field to type into the map provider');
});

test('the label never reaches a provider call', async () => {
  const maps = new StubMaps(routeAnswer({ driving: { minutes: 12, km: 4 } }));
  const place = { ...DEST, label: '<script>alert(1)</script> Home' };
  await service({ maps, portal: new StubPortal([]) }).forUser(SEEKER, { destination: place, today: TODAY });
  assert.match(maps.asked[0], /^-33\.9249,18\.4241,-33\.93,18\.56$/, 'a route is asked for by pin alone');
});

// ============================================================ the page a seeker is sent

/**
 * The real controller over a real `CompareService` over stub readers, with `Config`, `UrlBuilder`,
 * `RequestLocals` and `Template` as production objects: the thing under test is the HTML a browser
 * gets, including whether `map.enabled` is true, which only `Config.hasBrowserMap` decides.
 */
function stack(over = {}) {
  const env = { ...(over.env || {}), CF_HYBRID_PRICING: 'true', CF_HYBRID_LANDLORD_IDS: '3' };
  if (over.mapToken !== null) env.CF_MAPBOX_ACCESS_TOKEN = over.mapToken === undefined
    ? 'pk.test-browser-token' : over.mapToken;
  const config = new Config(env, __dirname);
  const urls = new UrlBuilder({ config });
  const locals = new RequestLocals({ config, urls, flashes: new FlashStore() });
  // Only the seats a test actually named: `service()` reads its defaults off `in`, and a key passed as
  // `undefined` would switch a reader off rather than leaving it at its default.
  const seats = {};
  for (const key of ['demandService', 'listingRepo', 'listingService', 'promotionService', 'portal', 'maps']) {
    if (key in over) seats[key] = over[key];
  }
  const built = over.compareService || service(seats);
  // The controller asks the service for the page and lets `forUser` fall back to `new Date()`, which is
  // right in production and wrong here: a score of 73 is a move-in date 16 days away, and the wall clock
  // moves every day the fixture does not. `index` is the only method this harness calls.
  const compareService = { forUser: (user, opts = {}) => built.forUser(user, { ...opts, today: TODAY }) };
  const controller = new CompareController({ template, config, urls, compareService });

  const req = (opts = {}) => {
    const r = {
      params: {}, query: opts.query || {}, body: {}, headers: {}, cookies: {},
      user: 'user' in opts ? opts.user : SEEKER,
      path: '/compare', originalUrl: opts.originalUrl || '/compare',
      tokenHash: 'token-hash',
    };
    r.res = {
      locals: {}, statusCode: 200, sent: null,
      status(code) { r.res.statusCode = code; return r.res; },
      type() { return r.res; },
      send(html) { r.res.sent = html; return r.res; },
    };
    locals.middleware()(r, r.res, () => {});
    return r;
  };
  return { config, controller, req, urls };
}

const pageOf = async (opts = {}, over = {}) => {
  const h = stack(over);
  const req = h.req(opts);
  const html = await h.controller.index(req, req.res);
  return { html, req, h };
};

/** The query a seeker arrives on after picking a place, and the URL it makes. */
const DEST_REQ = {
  query: { to_lat: '-33.93', to_lng: '18.56', to_label: 'CPUT City Campus' },
  originalUrl: '/compare?to_lat=-33.93&to_lng=18.56&to_label=CPUT+City+Campus',
};

test('a seeker gets the four signals, the weights and the sum each score is', async () => {
  const { html } = await pageOf(DEST_REQ);
  assert.match(html, /<h1>Compare your saved places<\/h1>/);
  assert.match(html, /What it costs each month<\/dt>\s*<dd>40/, '§5: the weights are on the page');
  assert.match(html, /How soon you could move in<\/dt>\s*<dd>20/);
  assert.match(html, /How fast this landlord answers an offer<\/dt>\s*<dd>20/);
  assert.match(html, /The trip to the place you travel to<\/dt>\s*<dd>20/);
  assert.match(html, /The rent is paid every month of the stay/);
  assert.match(html, /No landlord can buy a place in this list/);
  assert.match(html, /ranks the places you picked against each other/);

  assert.match(html, /class="cf-compare-score-num">73</);
  assert.match(html, /= 73\/100 → 73/, 'and the arithmetic that made it');
  assert.match(html, /R8 000 p\.m\./, 'the third row prints its own rent');
  assert.match(html, /out of 60/, 'and its own denominator');
  assert.match(html, /= 20\/60 → 33/);
});

test('the three things no table holds are printed as gaps in the record', async () => {
  const { html } = await pageOf();
  assert.match(html, /Three things this page cannot tell you/);
  for (const gap of Compare.ABSENT) {
    assert.ok(html.includes(gap.signal), gap.signal);
    assert.ok(html.includes(gap.because), `${gap.signal} is absent with a reason`);
  }
  assert.match(html, /cf-insight-state-none">not recorded/);
  assert.equal(html.includes('4.6'), false, 'no star is invented to fill the gap');
});

test('a gap in one row is a chip, not an amber warning about the place', async () => {
  const { html } = await pageOf(DEST_REQ);
  assert.match(html, /class="cf-chip cf-compare-gap">not scored/);
  assert.match(html, /This unit has no map pin, so a route to it cannot be drawn\./);
  assert.match(html, /cf-compare-signal is-gap/, 'the row marks the signal as a gap for styling');
  assert.match(html, /cf-compare-signal is-measured/);
});

test('choosing a destination puts the trips in the score and the page says what it measured to', async () => {
  const { html } = await pageOf(DEST_REQ);
  assert.match(html, /Trips are measured to <strong>CPUT City Campus<\/strong>/);
  assert.match(html, /name="to_lat" value="-33\.93"/, 'a no-JS resubmit keeps the page it was given');
  assert.match(html, /name="to_lng" value="18\.56"/);
  assert.match(html, /name="to_label" value="CPUT City Campus"/);
  assert.match(html, /Trips are measured to CPUT City Campus\./, 'in the summary under the table too');
  assert.match(html, /18 min \(6 km\)/, 'and the trip cell has the provider\'s number in it');
  assert.match(html, /Rank them without the trip/);
});

test('a hand-typed pin outside the earth is dropped and the page ranks three signals', async () => {
  const { html } = await pageOf({ query: { to_lat: '999', to_lng: '0', to_label: 'Nowhere' } });
  assert.equal(html.includes('Nowhere'), false, 'the junk pin never became a destination or a sentence');
  assert.match(html, /The trip is the only signal here that needs you to say something first/);
  assert.match(html, /No destination was chosen, so trips cannot be measured/);
});

test('the map copy follows the platform, not the seeker', async () => {
  const off = await pageOf({}, { mapToken: 'sk.a-provider-secret' });
  assert.match(off.html, /No map provider is configured on this platform/);
  assert.equal(off.html.includes('sk.a-provider-secret'), false,
    'and a secret-scope token is not sent to a browser because a page wanted to know if it exists');

  const on = await pageOf();
  assert.match(on.html, /Start typing and pick one of the places offered/);
});

test('the page loads its own script and writes nothing from it', async () => {
  const { html, req } = await pageOf();
  assert.match(html, /<script src="\/assets\/js\/compare\.js\?v=[0-9a-f]{12}" defer>/,
    'and the tag is the digest of the file itself, so a deployed fix is not hidden behind an hour of caching');
  assert.match(html, /data-cf-dest-q/);
  assert.equal(req.res.statusCode, 200);
  assert.match(html, /method="get" action="\/compare"/, 'the destination is a GET to this same page');
});

test('an anonymous visitor is sent to sign in and asked for nothing else', async () => {
  const h = stack();
  const req = h.req({ user: null });
  await assert.rejects(() => h.controller.index(req, req.res), (err) => err.status === 401,
    'the route gate is `loggedIn`: a bookmark list belongs to whoever made it');
});

test('a seeker with nothing saved gets one door and no table', async () => {
  const { html } = await pageOf({}, { demandService: new StubDemand([]) });
  assert.match(html, /Nothing saved to compare yet/);
  assert.match(html, /Save a place with the heart on any card and it appears here/);
  assert.match(html, /Save a place with the heart on a card and it appears on this page/);
  assert.equal(html.includes('cf-compare-row'), false);
  assert.equal(html.includes('What the score is made of'), false, 'a page with nothing to rank shows nothing');
});

test('a list that could not be read is not called an empty list', async () => {
  const { html } = await pageOf({}, { listingRepo: new StubRepo([], { boom: 'rows' }) });
  assert.match(html, /Your saved places could not be loaded/);
  assert.match(html, /could not be read for this page just now/);
  assert.equal(html.includes('Nothing saved to compare yet'), false);
  assert.equal(html.includes('Save a place with the heart on any card'), false,
    'the seeker has saved places, and telling them otherwise is a page lying about their own list');
});

test('withdrawn places are counted in the seeker\'s own words', async () => {
  const { html } = await pageOf({}, {
    demandService: new StubDemand([
      { id: 7, saved_at: '2026-10-15T10:00:00.000Z' },
      { id: 8, saved_at: '2026-10-14T10:00:00.000Z' },
      { id: 9, saved_at: '2026-10-13T10:00:00.000Z' },
      { id: 10, saved_at: '2026-10-12T10:00:00.000Z' },
    ]),
    listingRepo: new StubRepo([
      { id: 7, title: 'Bright flat in Woodstock', suburb: 'Woodstock', city: 'Cape Town',
        rent_zar: '6500.00', period: 'month', available_from: '2026-11-01', lat: -33.9249, lng: 18.4241 },
      { id: 8, title: 'Room in Observatory', suburb: 'Observatory', city: 'Cape Town',
        rent_zar: '5000.00', period: 'month', available_from: '2026-12-01', lat: -33.99, lng: 18.48 },
    ]),
  });
  assert.match(html, /2 of your 4 saved places have since been taken down, so they are not ranked/);
  assert.equal(html.includes('1 of your'), false);
});

test('a page past its own cap blames the cap, not the landlords', async () => {
  const six = [7, 8, 9, 10, 11, 12];
  const { html } = await pageOf({}, {
    demandService: new StubDemand(six.map((id) => ({ id, saved_at: '2026-10-15T10:00:00.000Z' }))),
    listingRepo: new StubRepo(six.map((id) => ({
      id, title: `Place ${id}`, suburb: 'Woodstock', city: 'Cape Town', rent_zar: '6000.00',
      period: 'month', available_from: '2026-11-01', lat: -33.9249, lng: 18.4241,
    }))),
  });
  assert.equal(html.includes('cf-compare-row'), true);
  assert.match(html, /This page ranks four places, so 2 of your saved/, 'the cap, named as the cap');
  assert.match(html, /places are not shown/, 'and they are described as not shown, not as gone');
  assert.equal(html.includes('have since been taken down'), false,
    'the two places left off are still for rent — the page declined to print them');
});

test('every place taken down leaves an honest empty page', async () => {
  const { html } = await pageOf({}, {
    demandService: new StubDemand([
      { id: 7, saved_at: '2026-10-15T10:00:00.000Z' },
      { id: 8, saved_at: '2026-10-14T10:00:00.000Z' },
    ]),
    listingRepo: new StubRepo([]),
  });
  assert.match(html, /Your saved places have been taken down/);
  assert.match(html, /All 2 of the places you saved have since been taken down/);
  assert.equal(html.includes('Nothing saved to compare yet'), false,
    'the list is not empty, it is gone — those are different sentences about the seeker\'s own account');
});

test('a row nothing could be measured about prints a gap, never a fraction of zero', async () => {
  const bare = (id) => ({ id, title: `Place ${id}`, suburb: 'Woodstock', city: 'Cape Town',
    period: 'month' });
  const { html } = await pageOf({}, {
    demandService: new StubDemand([{ id: 7, saved_at: '2026-10-15T10:00:00.000Z' },
      { id: 8, saved_at: '2026-10-14T10:00:00.000Z' }]),
    listingRepo: new StubRepo([bare(7), bare(8)]),
    portal: new StubPortal([]),
  });
  assert.match(html, /nothing measured/);
  assert.equal(html.includes('out of 0'), false, '"out of 0" reads as a score of nil out of nothing');
  assert.equal(html.includes('cf-chip-best'), false, 'and the first row is not the best of two blanks');
  assert.match(html, /None of these 2 could be measured/);
});

test('a single saved place is not presented as a ranking', async () => {
  const { html } = await pageOf({}, {
    demandService: new StubDemand([{ id: 7, saved_at: '2026-10-15T10:00:00.000Z' }]),
    listingRepo: new StubRepo([{ id: 7, title: 'Bright flat in Woodstock', suburb: 'Woodstock',
      city: 'Cape Town', rent_zar: '6500.00', period: 'month', available_from: '2026-11-01',
      lat: -33.9249, lng: 18.4241 }]),
    portal: new StubPortal([]),
  });
  assert.match(html, /One place is not a ranking/);
  assert.equal(html.includes('cf-chip-best'), false, 'and nothing is crowned against itself');
});

test('the page links to each place through the URL builder and carries no other site\'s address', async () => {
  const { html, h } = await pageOf();
  assert.match(html, new RegExp(`href="${h.urls.listing(7)}"`));
  assert.equal(html.includes('http://127.0.0.1'), false, 'a loopback origin is not a link a browser follows');
  assert.equal(html.includes('http://localhost'), false);
});

test('what a landlord keeps private and what a seeker typed never reach the comparison', async () => {
  const privateRows = [
    { id: 7, title: 'Bright flat in Woodstock', suburb: 'Woodstock', city: 'Cape Town',
      rent_zar: '6500.00', period: 'month', available_from: '2026-11-01', lat: -33.9249, lng: 18.4241,
      landlord_id: 3, price_floor_zar: '5200.00', auto_accept_zar: '6300.00',
      landlord_email: 'landlord@example.test', landlord_phone: '0820000000',
      applicant_id: 99, disclosure_token: 'tok-secret-value' },
  ];
  const { html } = await pageOf({}, {
    demandService: new StubDemand([{ id: 7, saved_at: '2026-10-15T10:00:00.000Z' }]),
    listingRepo: new StubRepo(privateRows),
    portal: new StubPortal([{ listing_id: 7, ...replyRow({ asked: 4, answered: 4, median_hours: 6.5 }),
      applicant_id: 99, avg_hours: 9 }]),
  });
  for (const secret of ['5200', '6300', 'tok-secret-value', 'landlord@example.test', '0820000000',
    'price_floor', 'auto_accept', 'applicant_id', 'median_hours', 'avg_hours']) {
    assert.equal(html.includes(secret), false, `${secret} is not a comparison-page figure`);
  }
  assert.match(html, /Half the offers made on this unit got their first answer within 6\.5 h/,
    'the hours a seeker is owed are the ones portal sent for the count, not the columns behind it');
});

test('the comparison URL is the page a seeker saw, destination and all', () => {
  const urls = new UrlBuilder({ config: new Config({}, __dirname) });
  assert.equal(urls.compare(), '/compare');
  assert.equal(urls.compare({ to_lat: -33.93, to_lng: 18.56, to_label: 'CPUT City Campus' }),
    '/compare?to_lat=-33.93&to_lng=18.56&to_label=CPUT%20City%20Campus');
  assert.equal(urls.compare({ to_lat: null, to_lng: '', to_label: 'x' }), '/compare?to_label=x',
    'an empty pin is not a query string, so a shared link reproduces the same score');
});
