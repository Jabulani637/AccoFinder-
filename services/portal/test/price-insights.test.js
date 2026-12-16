'use strict';

/**
 * Brief §9's measures, from the counts to the card on the pricing screen.
 *
 * §9 is a list of six sentences — "days a place sits vacant, offer acceptance rate, gap between final
 * and list price, application completion rate, disputes and complaints, landlord satisfaction" — and
 * Phase 4's job is to put them in front of a landlord. That is a smaller claim than it looks, so the
 * tests below are mostly about four refusals:
 *
 * - **A small count is not a rate.** Every measure has a floor, and below it `rate_pct` is `null` while
 *   the facts stay printed. A page that shows "100% accepted" from two offers invites a landlord to
 *   re-price on it, which is the opposite of what an insight is for.
 * - **A measure nobody can compute is named, not dropped.** `absent()` says there is no denominator for
 *   a completion rate and no table for disputes or satisfaction. Silence would read as "the platform
 *   checked, and nothing was wrong".
 * - **The private floor stays out.** `price_floor_zar` and the two automatic lines are on the listing row
 *   the service already holds, and never reach a sentence — the panel is the part of this screen a
 *   landlord might show somebody else.
 * - **A read that fails degrades the card, not the request.** Each of the five reads has an empty shape,
 *   and the log line is what tells an unwired peer from a broken query.
 *
 * Same convention as `price-suggestion.test.js`: no Postgres, no HTTP. Repositories are fakes that record
 * their calls, the SQL shape is checked in `negotiation-sql.test.js`, and the screen is rendered with
 * `ejs` and the portal's own formatters.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');

const { PriceInsights } = require('../src/models/PriceInsights');
const { PriceSuggestion } = require('../src/models/PriceSuggestion');
const { PriceInsightService } = require('../src/services/PriceInsightService');
const { NegotiationService } = require('../src/services/NegotiationService');
const { NegotiationController } = require('../src/controllers/NegotiationController');
const { App } = require('../src/core/App');
const { Logger } = require('../src/core/Logger');

const REAL_LOG = { info: Logger.info, warn: Logger.warn, debug: Logger.debug };
const warnLog = [];
test.before(() => {
  Logger.info = () => {};
  Logger.debug = () => {};
  Logger.warn = (message) => warnLog.push(String(message));
});
test.after(() => { Object.assign(Logger, REAL_LOG); });

const LANDLORD = 3;
const OTHER_LANDLORD = 99;
const TODAY = new Date('2026-10-15T12:00:00Z');

/** One clock for both models: `PriceInsights.today()` delegates to the suggestion's, by design. */
const REAL_TODAY = PriceSuggestion.today;
PriceSuggestion.today = () => TODAY;
test.after(() => { PriceSuggestion.today = REAL_TODAY; });

/**
 * The trail and the agreements the gap is worked out of.
 *
 * Two price ranges — R 7 000 until 1 September, R 6 500 from it — and four agreements whose day falls
 * one in each range, one today, and one before the trail begins. That is the whole point of the fixture:
 * measuring every agreement against *today's* rent would turn a landlord who repriced into a unit that
 * "always held its price".
 */
const HISTORY = [
  { rent_zar: 6500, valid_from: '2026-09-01', valid_until: null },
  { rent_zar: 7000, valid_from: '2026-08-01', valid_until: '2026-09-01' },
];
const AGREEMENTS = [
  { id: 41, accepted_at: '2026-10-01T09:00:00Z', agreed_rent_zar: 6600, quoted_rent_zar: 6500 },
  { id: 40, accepted_at: '2026-09-15T09:00:00Z', agreed_rent_zar: 6300, quoted_rent_zar: 6500 },
  { id: 39, accepted_at: '2026-08-15T09:00:00Z', agreed_rent_zar: 7000, quoted_rent_zar: 7000 },
  // Before the trail's oldest row: real, and unmeasurable.
  { id: 38, accepted_at: '2026-06-15T09:00:00Z', agreed_rent_zar: 6000, quoted_rent_zar: 6000 },
];
const SUMMARY = {
  open: 2, accepted: 1, countered: 1, rejected: 1, withdrawn: 0,
  auto_accepted: 2, auto_rejected: 0, expired: 1, decided: 6, agreed: 3, listed: 8,
};
const APPLICATIONS = {
  pending: 2, accepted: 1, declined: 1, withdrawn: 1, total: 5,
};
const DEMAND = { views: 40, saves: 6, applications: 2 };

const fullInput = (over = {}) => ({
  listing: { available_from: '2026-09-01', price_floor_zar: 6000, auto_accept_zar: 6200 },
  summary: SUMMARY,
  agreements: AGREEMENTS,
  history: HISTORY,
  applications: APPLICATIONS,
  demand: DEMAND,
  today: TODAY,
  ...over,
});

// ============================================================ the gap measure

test('each agreement is measured against the price that stood on its own day', () => {
  const gap = PriceInsights.gap(AGREEMENTS, HISTORY, TODAY);
  assert.equal(gap.state, 'measured', 'three measured agreements is the floor §9 needs');
  assert.equal(gap.agreements, 4, 'four threads reached an agreement');
  assert.equal(gap.counted, 3, 'and the trail covers three of them');
  assert.equal(gap.unknown, 1, 'the fourth is counted as unknown, not quietly dropped');
  assert.deepEqual(gap.recent.map((row) => row.listed_zar), [6500, 6500, 7000],
    'October and September against 6 500, August against the 7 000 that was open then');
  assert.deepEqual(gap.recent.map((row) => row.pct), [1.5, -3.1, 0]);
  assert.equal(gap.avg_pct, -0.5);
  assert.deepEqual(gap.spread, { min_pct: -3.1, max_pct: 1.5, avg_diff_zar: -33 });
  assert.equal(gap.holds_price, false, 'a unit nobody negotiated does not "hold its price"');
  assert.match(gap.words, /^3 agreements: on average -0\.5%/);
  assert.match(gap.words, /1 agreement\(s\) left out: no price on the trail covers their day/);
  assert.equal(gap.avg_text, '-0.5%', 'the display string travels with the measure');
  assert.deepEqual(gap.recent.map((row) => row.diff_text), ['+R 100', '−R 200', 'the same figure'],
    'an agreement at the asking price is a finding, not a R 0');
  assert.deepEqual(gap.recent.map((row) => row.pct_text), ['+1.5%', '-3.1%', '0%']);
});

test('the day a price held is a half-open range, so one day cannot be two asking prices', () => {
  assert.equal(PriceInsights.listRentOn(HISTORY, '2026-09-01T00:00:00Z'), 6500,
    'the day a new rent became the price is the new one');
  assert.equal(PriceInsights.listRentOn(HISTORY, '2026-08-31T23:59:59Z'), 7000);
  assert.equal(PriceInsights.listRentOn(HISTORY, '2026-07-01'), null, 'before the trail: nothing');
  assert.equal(PriceInsights.listRentOn(HISTORY, null), null, 'and an agreement with no date is nothing');
});

test('one agreement says it is one agreement, and an average refuses to exist', () => {
  const one = PriceInsights.gap([AGREEMENTS[1]], HISTORY, TODAY);
  assert.equal(one.state, 'thin');
  assert.equal(one.avg_pct, null, 'below the floor the page has no rate to print');
  assert.equal(one.avg_text, '—', 'and the dash is decided here, not left to each template');
  assert.equal(one.observed_pct, -3.1, 'but the figure it would have averaged is still the answer');
  assert.match(one.words, /^One agreement is not a pattern: the rent agreed here was agreed under the asking price by R 200 \(-3\.1%\)\. An average needs 3\./);

  const flat = PriceInsights.gap([
    { id: 1, accepted_at: '2026-09-15', agreed_rent_zar: 6500, quoted_rent_zar: 6500 },
  ], HISTORY, TODAY);
  assert.match(flat.words, /agreed at the asking price, R 6 500/);
  assert.equal(flat.holds_price, true, 'the one thread that was answered at the asking price is what holds price means');

  const empty = PriceInsights.gap([], HISTORY, TODAY);
  assert.equal(empty.state, 'none');
  assert.match(empty.words, /Nobody has agreed a rent on this unit through an offer yet/);
});

test('agreements with no price trail at all are counted, not averaged to nothing', () => {
  const gap = PriceInsights.gap(AGREEMENTS, [], TODAY);
  assert.equal(gap.state, 'none');
  assert.equal(gap.counted, 0);
  assert.equal(gap.unknown, 4, 'four real agreements, none of them measurable');
  assert.match(gap.words, /^4 rent\(s\) have been agreed on this unit, but the price trail does not cover/);
});

// ============================================================ the acceptance measure

test('an open offer is reported beside the rate, never inside it', () => {
  const acc = PriceInsights.acceptance(SUMMARY);
  assert.equal(acc.state, 'measured');
  assert.equal(acc.decided, 6, 'the denominator is decisions, not everything the unit ever saw');
  assert.equal(acc.agreed, 3);
  assert.equal(acc.rate_pct, 50);
  assert.equal(acc.rate_text, '50%');
  assert.equal(acc.open, 2, 'and the two still on the table are printed, not folded in');
  assert.equal(acc.by_rule, 2, 'two of the three agreements were the auto-accept line answering');
  assert.equal(acc.words, '2 still open. 3 of 6 decided offer(s) ended agreed (50%), 1 by you '
    + 'and 2 by your auto-accept rule, 1 were countered, 1 declined (1 by you, 0 by your refuse line), '
    + '1 ran out.', 'every outcome is named with its own count');
});

test('three decisions are a set of facts, not a rate', () => {
  const thin = PriceInsights.acceptance({
    open: 0, accepted: 2, auto_accepted: 1, countered: 0, rejected: 0,
    auto_rejected: 0, withdrawn: 0, expired: 0, decided: 3, agreed: 3, listed: 3,
  });
  assert.equal(thin.state, 'thin');
  assert.equal(thin.rate_pct, null, 'and a page reading `rate_pct` cannot print 100% by accident');
  assert.equal(thin.observed_pct, 100, 'the arithmetic still knows what it would have been');
  assert.match(thin.words, /under 5 decisions, this is a set of facts rather than a rate/);

  const none = PriceInsights.acceptance({});
  assert.equal(none.state, 'none');
  assert.match(none.words, /No offer has ever been made on this unit/);

  const waiting = PriceInsights.acceptance({ open: 4, decided: 0, agreed: 0, listed: 4 });
  assert.match(waiting.words, /^4 offer\(s\) are still on the table and none has reached an end/);
});

test('an unknown outcome is counted in the denominator and keeps its own name', () => {
  const acc = PriceInsights.acceptance({
    open: 0, accepted: 2, auto_accepted: 0, countered: 0, rejected: 0, auto_rejected: 0,
    withdrawn: 0, expired: 0, arbitrated: 3, decided: 5, agreed: 2, listed: 5,
  });
  assert.equal(acc.state, 'measured');
  assert.equal(acc.decided, 5, 'a new CHECK value in `offer.outcome` still counts as a decision');
  assert.equal(acc.agreed, 2, 'and not as an agreement');
  assert.equal(acc.rate_pct, 40);
});

// ============================================================ vacancy and the two other counts

test('vacancy says which of its three states it is in, with the caveat attached', () => {
  const measured = PriceInsights.vacant({ available_from: '2026-09-01' }, TODAY);
  assert.equal(measured.state, 'measured');
  assert.equal(measured.days, 44);
  assert.equal(measured.is_watch, true, 'a month is the line §9 cares about');
  assert.match(measured.words, /Advertised as available since 2026-09-01: 44 day\(s\) ago/);
  assert.match(measured.words, /the platform is not told when a place is actually let/);

  const soon = PriceInsights.vacant({ available_from: '2026-12-01' }, TODAY);
  assert.equal(soon.state, 'not_yet');
  assert.equal(soon.days, 0);
  assert.match(soon.words, /has not arrived, so it is not standing empty yet/);

  const blank = PriceInsights.vacant({}, TODAY);
  assert.equal(blank.state, 'no_date');
  assert.match(blank.words, /no move-in date recorded/);

  assert.equal(PriceInsights.vacant({ available_from: '2026-10-01' }, TODAY).is_watch, false,
    '14 days is reported and not a worry');
});

test('the application measure is the decided share, and refuses the word completion', () => {
  const d = PriceInsights.decisions(APPLICATIONS);
  assert.equal(d.state, 'measured');
  assert.equal(d.filed, 5, 'a withdrawn application still completed the form');
  assert.equal(d.decided, 2, 'accepted plus declined: pending is not a decision and withdrawn is not one either');
  assert.equal(d.rate_pct, 40);
  assert.match(d.words, /^2 of 5 filed application\(s\) are decided \(40%\), and 2 still await your answer\./);
  assert.equal(/complet/i.test(d.words), false, 'this is not §9\'s completion rate and does not call itself one');

  const thin = PriceInsights.decisions({ pending: 1, accepted: 1, total: 2 });
  assert.equal(thin.rate_pct, null);
  assert.equal(thin.state, 'thin');
  assert.match(thin.words, /shown as it is rather than as a rate/);

  const none = PriceInsights.decisions({});
  assert.equal(none.state, 'none');
  assert.match(none.words, /No application has been filed on this unit/);

  const all = PriceInsights.decisions({ pending: 0, accepted: 5, declined: 0, total: 5 });
  assert.match(all.words, /^All 5 filed application\(s\) have been decided \(100% accepted, 0 declined\)\./);
  assert.equal(all.rate_pct, 100);
});

test('interest is the same 28 window the suggestion beside it uses', () => {
  const seen = PriceInsights.interest({ ...DEMAND, offers: SUMMARY.listed });
  assert.equal(seen.window_days, PriceSuggestion.WINDOW_DAYS);
  assert.equal(seen.window_days, 28, 'one window on one page, or the two blocks disagree about a month');
  assert.equal(seen.state, 'recorded');
  assert.match(seen.words, /^In the last 28 days: 40 seeker-day\(s\) of views, 6 save\(s\), 2 application\(s\) filed, 8 offer\(s\) made\./);

  const quiet = PriceInsights.interest({});
  assert.equal(quiet.state, 'quiet');
  assert.match(quiet.words, /Nothing has been recorded from a signed-in seeker/);
  assert.match(quiet.words, /A quiet unit is not a signal/);
});

test('the three measures §9 asks for that have no rows are named with their reason', () => {
  const absent = PriceInsights.absent();
  assert.deepEqual(absent.map((row) => row.measure), [
    'Disputes and complaints', 'Landlord satisfaction', 'Application completion rate',
  ]);
  for (const row of absent) {
    assert.ok(row.because.length > 40, `${row.measure} says why, not just that it is missing`);
    assert.match(row.because, /table|row|record|denominator|survey/i);
  }
  assert.match(absent[2].because, /no denominator/);
  assert.equal(absent.some((row) => /rating/.test(row.because)), true,
    'and the page says no star average is being shown, because none exists');
});

// ============================================================ the whole answer

test('one call answers all five measures, in the order the card prints them', () => {
  const i = PriceInsights.of(fullInput());
  assert.deepEqual(Object.keys(i), ['window_days', 'today', 'vacant', 'acceptance', 'gap',
    'decisions', 'interest', 'absent', 'lines']);
  assert.equal(i.lines.length, 5, 'one sentence per measure, in this order');
  assert.equal(i.lines[0], i.vacant.words);
  assert.equal(i.lines[1], i.acceptance.words);
  assert.equal(i.lines[2], i.gap.words);
  assert.equal(i.lines[3], i.decisions.words);
  assert.equal(i.lines[4], i.interest.words);
  assert.equal(i.today, TODAY.toISOString());
  assert.deepEqual(i.absent, PriceInsights.absent());
});

test('the private floor and the two automatic lines never reach a sentence', () => {
  const i = PriceInsights.of(fullInput());
  const text = `${i.lines.join(' ')} ${JSON.stringify(i)}`;
  assert.equal(/6 200/.test(text), false, 'the auto-accept figure is nowhere in the answer');
  assert.equal(/6200/.test(text), false, 'not even as a bare number');
  assert.equal(/price_floor_zar|auto_accept_zar|auto_reject_zar/.test(text), false,
    'and none of those three columns is even carried through — `auto_accepted` above is a count of '
    + 'outcomes, which is a different word that happens to start the same way');
});

test('an empty unit answers in words, not in zeros', () => {
  const i = PriceInsights.of({ today: TODAY });
  assert.equal(i.vacant.state, 'no_date');
  assert.equal(i.acceptance.state, 'none');
  assert.equal(i.gap.state, 'none');
  assert.equal(i.decisions.state, 'none');
  assert.equal(i.interest.state, 'quiet');
  assert.equal(i.acceptance.rate_pct, null);
  assert.equal(i.gap.avg_pct, null);
  assert.equal(i.decisions.rate_pct, null);
  assert.equal(i.acceptance.words, i.lines[1], 'and the sentences are the empty-case ones');
});

test('a malformed count is read as nothing, never as NaN', () => {
  const i = PriceInsights.of({
    today: TODAY,
    summary: { decided: 'x', open: null, accepted: undefined },
    applications: { total: 'soon', accepted: 1 },
    agreements: [{ id: 1, accepted_at: 'not a day', agreed_rent_zar: null }],
    demand: { views: 'lots' },
  });
  assert.equal(i.acceptance.decided, 0);
  assert.equal(i.acceptance.rate_pct, null);
  assert.equal(i.decisions.filed, 1, 'the sum of the four statuses carries it when `total` is unusable');
  assert.equal(i.gap.counted, 0, 'an unparseable day has no asking price to be measured against');
  assert.equal(i.interest.views, 0);
  assert.equal(/NaN/.test(JSON.stringify(i)), false, 'and NaN never reaches the page');
});

test('percent is the figure or the em dash, and never a signed zero', () => {
  assert.equal(PriceInsights.percent(1.5), '+1.5%');
  assert.equal(PriceInsights.percent(-3.1), '-3.1%');
  assert.equal(PriceInsights.percent(0), '0%');
  assert.equal(PriceInsights.percent(null), '—', 'Number(null) is 0, and 0% is not "no evidence"');
  assert.equal(PriceInsights.percent('x'), '—');
  assert.equal(PriceInsights.rate(50), '50%', 'a share is never printed with a plus sign');
  assert.equal(PriceInsights.rate(100), '100%');
  assert.equal(PriceInsights.rate(null), '—');
  assert.equal(PriceInsights.rate('x'), '—');
});

// ============================================================ the service

const LISTING = {
  id: 17, landlord_id: LANDLORD, status: 'live', title: 'Flat 3, Klipfontein Court',
  description: 'Two rooms with own entrance.', address: '12 Klipfontein Rd, Cape Town',
  city: 'Cape Town', lat: -33.92, lng: 18.42, capacity: 2, rooms: 2, bathrooms: 1,
  area_sqm: 48, type_id: 3, approval_letter: null, deposit_zar: 6500, period: 'month',
  rent_zar: 6500, available_from: '2026-09-01', photo_count: 5,
  pricing_mode: 'both', pricing_tier: 'premium',
  price_floor_zar: 6000, price_cap_zar: 7000, auto_accept_zar: 6200, auto_reject_zar: 5000,
  max_offer_rounds: 3, offer_turn_hours: 24, offer_collect_hours: 48,
};

/**
 * The real service over fakes that count their calls. The recording is the test's subject: five reads,
 * each with the unit's id (not another landlord's), and no write anywhere.
 */
function world(seed = {}) {
  const listing = { ...LISTING, ...(seed.listing || {}) };
  const calls = { demand: 0, offers: 0, agreements: 0, history: 0, applications: 0, saved: 0 };
  const ids = {};
  const config = {
    pricing: { holdingFeeZar: 500 },
    hybridPricingFor: seed.hybridOff === true ? () => false : () => true,
    urls: {},
  };
  const listingService = {
    get: async (landlordId, listingId) => {
      ids.get = [landlordId, listingId];
      if (String(landlordId) !== String(listing.landlord_id)) {
        throw Object.assign(new Error('You have no listing with that id'), { status: 404 });
      }
      return { ...listing, id: Number(listingId) };
    },
    save: async () => { calls.saved += 1; return { listing, errors: {} }; },
    rentHistory: async () => ({ listing: { ...listing }, history: [] }),
  };
  const fail = (name) => {
    throw Object.assign(new Error(`${name} exploded`), { code: 'X' });
  };
  const demand = seed.demand === null ? null : {
    async forListing(id, opts) {
      calls.demand += 1; ids.demand = [id, opts];
      if (seed.demandFail) return fail('demand');
      return seed.demand || DEMAND;
    },
  };
  const negotiations = {
    async offerSummary(id) {
      calls.offers += 1; ids.offers = id;
      if (seed.offersFail) return fail('offers');
      return seed.summary === undefined ? SUMMARY : seed.summary;
    },
    async agreementsOnListing(id, opts) {
      calls.agreements += 1; ids.agreements = [id, opts];
      if (seed.agreementsFail) return fail('agreements');
      return seed.agreements === undefined ? AGREEMENTS : seed.agreements;
    },
  };
  const listings = {
    async rentHistory(id, opts) {
      calls.history += 1; ids.history = [id, opts];
      if (seed.historyFail) return fail('history');
      return seed.history === undefined ? HISTORY : seed.history;
    },
  };
  const applications = {
    async summaryForListing(landlordId, id) {
      calls.applications += 1; ids.applications = [landlordId, id];
      if (seed.applicationsFail) return fail('applications');
      return seed.applications === undefined ? APPLICATIONS : seed.applications;
    },
  };
  const svc = new PriceInsightService({
    config, demand, listings, applications, negotiations, listingService,
  });
  const negotiation = new NegotiationService({
    db: { tx: async (fn) => fn(null) },
    negotiations: { listForLandlord: async () => [] },
    applications: {}, events: { record: async () => {} },
    notify: {}, chat: {}, pay: null, identity: {}, config, listingService,
  });
  return { svc, calls, ids, config, listing, listingService, negotiation };
}

test('the five reads all go out through the unit the landlord owns', async () => {
  const w = world();
  const out = await w.svc.forListing(LANDLORD, 17, { today: TODAY });
  assert.deepEqual(w.ids.get, [LANDLORD, 17], 'ownership is checked first, by the read that checks it');
  assert.equal(w.calls.demand, 1);
  assert.equal(w.calls.offers, 1);
  assert.equal(w.calls.agreements, 1);
  assert.equal(w.calls.history, 1);
  assert.equal(w.calls.applications, 1);
  assert.deepEqual(w.ids.demand, [17, { days: 28 }], 'the suggestion window, not one of its own');
  assert.deepEqual(w.ids.agreements, [17, { limit: 50 }], 'and the trail\'s own cap, so old agreements are covered');
  assert.deepEqual(w.ids.history, [17, { limit: 50 }]);
  assert.deepEqual(w.ids.applications, [LANDLORD, 17], 'applications scope by landlord as well as unit');
  assert.equal(w.calls.saved, 0, 'nothing was written on the way');

  assert.equal(out.listing.id, 17);
  assert.equal(out.enabled, true);
  assert.equal(out.insights.gap.avg_pct, -0.5, 'the model ran over exactly what the reads returned');
});

test('a unit that is not yours answers before any count runs', async () => {
  const w = world();
  await assert.rejects(() => w.svc.forListing(OTHER_LANDLORD, 17), /no listing with that id/);
  assert.equal(w.calls.demand + w.calls.offers + w.calls.agreements + w.calls.history
    + w.calls.applications, 0, 'not one of the five reads happens for a landlord who cannot see this unit');
});

test('a failed read degrades its own measure and says so in the log', async () => {
  const w = world({ offersFail: true, historyFail: true });
  const out = await w.svc.forListing(LANDLORD, 17, { today: TODAY });
  assert.equal(out.insights.acceptance.state, 'none', 'no offers summary means nothing recorded, not an error');
  assert.equal(out.insights.acceptance.decided, 0);
  assert.equal(out.insights.gap.unknown, 4, 'the agreements still happened; the trail they are measured against did not arrive');
  assert.equal(out.insights.gap.counted, 0);
  assert.equal(out.insights.vacant.days, 44, 'the measures that did read are untouched');
  const logged = warnLog.join('\n');
  assert.match(logged, /price insights: the offers read failed/);
  assert.match(logged, /price insights: the history read failed/);
  assert.match(logged, /offers exploded/);
});

test('a peer that was never wired degrades the same way, and is logged too', async () => {
  const w = world({ demand: null, summary: {} });
  const out = await w.svc.forListing(LANDLORD, 17, { today: TODAY });
  assert.equal(out.insights.interest.state, 'quiet');
  assert.equal(out.insights.interest.views, 0);
  assert.equal(out.insights.interest.offers, 0, 'and no offers either, so the block is genuinely empty');
  assert.match(warnLog.join('\n'), /price insights: the demand read failed/);
});

test('an offer count of its own keeps the interest block recorded when nobody looked', async () => {
  const w = world({ demand: null });
  const out = await w.svc.forListing(LANDLORD, 17, { today: TODAY });
  assert.equal(out.insights.interest.views, 0, 'the missing demand read is still zero views');
  assert.equal(out.insights.interest.state, 'recorded',
    'but eight offers were made on this unit, and that is not a quiet unit');
});

test('an empty answer for one measure is that measure\'s floor, not a rate of zero', async () => {
  const w = world({
    summary: {}, agreements: [], history: [], applications: {}, demand: { views: 0, saves: 0, applications: 0 },
  });
  const out = await w.svc.forListing(LANDLORD, 17, { today: TODAY });
  const i = out.insights;
  assert.deepEqual([i.acceptance.state, i.gap.state, i.decisions.state, i.interest.state],
    ['none', 'none', 'none', 'quiet']);
  assert.deepEqual([i.acceptance.rate_pct, i.gap.avg_pct, i.decisions.rate_pct], [null, null, null]);
  assert.equal(i.lines.length, 5);
});

test('§10 rolls insights out with the same key as the rest of hybrid pricing', async () => {
  assert.equal(world().svc.enabledFor(LANDLORD), true);
  assert.equal(world({ hybridOff: true }).svc.enabledFor(LANDLORD), false);
  assert.equal(new PriceInsightService({ config: {} }).enabledFor(LANDLORD), false,
    'and a service built with no rollout key at all says off rather than throwing');
});

test('the service refuses to run without the read that checks ownership', async () => {
  const svc = new PriceInsightService({ config: {} });
  await assert.rejects(() => svc.forListing(LANDLORD, 17), /Insights are not wired/);
});

// ============================================================ the screen

const VIEW = path.join(__dirname, '..', 'src', 'views', 'pricing.ejs');
const GROUP = String.fromCharCode(0x00a0);
const plain = (value) => String(value).split(GROUP).join(' ');

function screen(seed = {}) {
  const w = world(seed);
  const rendered = {};
  const sent = {};
  const res = {
    render: (view, locals) => { rendered.view = view; Object.assign(rendered, locals); },
    status(code) { sent.status = code; return this; },
    json(body) { sent.json = body; return this; },
    redirect(url) { sent.redirect = url; return this; },
  };
  const req = (over = {}) => {
    const headers = { accept: 'text/html', ...over.headers };
    return {
      user: { id: LANDLORD, role: 'landlord', is_verified: true },
      params: { id: LISTING.id }, query: {}, body: {}, headers,
      get: (name) => headers[String(name).toLowerCase()],
      flash: () => {},
      ...over, headers,
    };
  };
  const controller = new NegotiationController({
    config: w.config, listingService: w.listingService, negotiationService: w.negotiation,
    insightService: seed.noInsights ? undefined : w.svc,
  });
  return { controller, req, res, rendered, sent, world: w };
}

function html(locals) {
  return plain(ejs.render(fs.readFileSync(VIEW, 'utf8'), {
    fmt: App.formatters(),
    me: { id: LANDLORD, full_name: 'Host Person', email: 'host@example.com', role: 'landlord' },
    selfUrl: 'http://portal.accofinder.test',
    accountUrl: 'http://account.accofinder.test',
    chatWebUrl: 'http://chat.accofinder.test',
    opsUrl: 'http://ops.accofinder.test',
    webUrl: 'http://accofinder.test',
    flashes: [],
    ...locals,
  }, { filename: VIEW }));
}

/**
 * The panel on its own, because the rest of this page prints the floor in its own section — and with
 * its runs of whitespace folded, so an assertion reads the sentence the landlord reads rather than the
 * line breaks the template happens to contain.
 */
const flat = (value) => String(value).replace(/\s+/g, ' ');
const panel = (page) => flat(page.slice(page.indexOf('data-portal="price-insights"')));
/** Just the measure grid, for counting the dashes a floorless page refuses to print. */
const grid = (card) => card.slice(card.indexOf('<dl class="cf-spec cf-insight-spec">'),
  card.indexOf('</dl>'));

test('the pricing screen prints §9\'s five measures and their floors', async () => {
  const s = screen();
  await s.controller.pricing(s.req(), s.res);
  assert.equal(s.rendered.view, 'pricing');
  assert.equal(s.rendered.insights_available, true);
  const card = panel(html(s.rendered));

  assert.match(card, /What this unit's record says/);
  assert.match(card, /Read-only · nothing here changes your rent/);
  assert.match(card, /Days vacant[\s\S]*?44 day\(s\)/);
  assert.match(card, /Offer acceptance[\s\S]*?50%/);
  assert.match(card, /3 of 6 decided · 2 still on the table/,
    'the denominator is on the card, so a rate cannot be read without its count');
  assert.match(card, /Gap to the asking price[\s\S]*?\-0\.5%/);
  assert.match(card, /3 of 4 agreement\(s\) the trail covers/);
  assert.match(card, /Applications decided[\s\S]*?40%[\s\S]*?2 of 5 filed · 2 waiting on you/);
  assert.match(card, /Resident interest[\s\S]*?40 view-day\(s\)/);
  assert.match(card, /Over 28 days · 6 save\(s\), 2 application\(s\), 8 offer\(s\)/);
  assert.match(card, /cf-insight-state-recorded">recorded</,
    'attention is "recorded", not "measured": a view count is not a rate of anything');

  assert.match(card, /Advertised as available since 2026-09-01: 44 day\(s\) ago/);
  assert.match(card, /the platform is not told when a place is actually let/);
  assert.match(card, /AccoFinder is never told who actually lives there/,
    'and the card says it in its own words as well as in the sentence');

  assert.match(card, /The agreements the gap is measured from/);
  assert.match(card, /R 6 600[\s\S]*?asked R 6 500 that day/);
  assert.match(card, /R 7 000[\s\S]*?asked R 7 000 that day/);
  assert.match(card, /1 agreement\(s\) on this unit are not listed above/);
  assert.match(card, /2 of the agreements above were made by your own\s+auto-accept line/);

  assert.match(card, /What §9 asks for that AccoFinder cannot show/);
  assert.match(card, /Disputes and complaints[\s\S]*?No table records a dispute/);
  assert.match(card, /Landlord satisfaction[\s\S]*?no score is shown here/);
  assert.match(card, /Application completion rate[\s\S]*?no denominator/);
});

test('the panel never prints the private floor or the two automatic lines', async () => {
  const s = screen();
  await s.controller.pricing(s.req(), s.res);
  const card = panel(html(s.rendered));
  assert.match(card, /R 6 500/, 'the asking price does appear, so the slice is not simply empty');
  assert.equal(/R 6 000/.test(card), false, 'the floor is not in this panel');
  assert.equal(/R 6 200/.test(card), false, 'nor the auto-accept line');
  assert.equal(/R 5 000/.test(card), false, 'nor the refuse line');
  assert.match(card, /never prints your undisclosed floor or your two automatic lines/,
    'the card says out loud what it does not quote');
  assert.match(card, /R 7 000[\s\S]*?the same figure/,
    'an agreement at the asking price is not shown as a R 0 change');
});

test('a thin count prints no rate', async () => {
  const s = screen({
    summary: {
      open: 0, accepted: 1, countered: 0, rejected: 1, withdrawn: 0, auto_accepted: 0,
      auto_rejected: 0, expired: 0, decided: 2, agreed: 1, listed: 2,
    },
    applications: { pending: 0, accepted: 1, declined: 0, withdrawn: 0, total: 1 },
  });
  await s.controller.pricing(s.req(), s.res);
  const card = panel(html(s.rendered));
  assert.match(card, /Offer acceptance[\s\S]*?<dd>[\s\S]*?—[\s\S]*?a small count/);
  assert.equal(/50%/.test(card), false, 'and the 50% two decisions would average is not printed');
  assert.match(card, /under 5 decisions, this is a set of facts rather than a rate/);
  assert.match(card, /Applications decided[\s\S]*?—[\s\S]*?a small count/);
});

test('a unit with nothing on it says so five times instead of showing five zeros', async () => {
  const s = screen({
    summary: {}, agreements: [], history: [], applications: {},
    demand: { views: 0, saves: 0, applications: 0 },
    listing: { available_from: null },
  });
  await s.controller.pricing(s.req(), s.res);
  const card = panel(html(s.rendered));
  assert.equal((grid(card).match(/—/g) || []).length, 4,
    'four rates are dashes inside the grid; vacancy has no date to count from, so it dashes too');
  assert.equal(/0 view-day\(s\)/.test(card), true, 'interest says zero because zero was recorded');
  assert.equal(/0 day\(s\)/.test(grid(card)), false, 'and never as a count of days nobody counted');
  assert.match(card, /Days vacant[\s\S]*?—[\s\S]*?no move-in date/);
  assert.match(card, /no move-in date recorded, so days-vacant has nothing to count from/);
  assert.match(card, /No offer has ever been made on this unit/);
  assert.match(card, /A quiet unit is not a signal/);
  assert.equal(/cf-insight-recent/.test(card), false, 'and there are no agreement rows to list');
});

test('without the insight module the screen says the measures are unavailable, not empty', async () => {
  const s = screen({ noInsights: true });
  await s.controller.pricing(s.req(), s.res);
  assert.equal(s.rendered.insights, null);
  assert.equal(s.rendered.insights_available, false);
  const page = html(s.rendered);
  const card = panel(page);
  assert.match(card, /could not read this unit's offers and applications just now/);
  assert.equal(/cf-insight-spec/.test(page), false, 'no measure grid, so nothing to misread as zeros');
  assert.match(page, /Suggested rent for this unit/,
    'and the rest of the page is the pricing screen it always was');
});

test('the card is rendered for a landlord whose hybrid pricing is off', async () => {
  const s = screen({ hybridOff: true });
  await s.controller.pricing(s.req(), s.res);
  const card = panel(html(s.rendered));
  assert.match(card, /What this unit's record says/);
  assert.match(card, /Offer acceptance[\s\S]*?50%/,
    '§9 is a report of what happened, and turning the offer rail off does not un-happen it');
});
