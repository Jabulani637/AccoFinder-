'use strict';

/**
 * Brief §6's suggestion tool, from the arithmetic to the button.
 *
 * §6 is one sentence — "suggested price = base rent adjusted for demand (views, saves, applications),
 * vacancy time and season, clamped between the landlord's floor and cap, with a maximum change per
 * week" — and §7 is the sentence that makes it hard: "show how every price was worked out". So the
 * tests below are not mostly about the number. They are about four properties of the number:
 *
 * - **It never arrives without its working.** Every branch that moved the figure prints a line, and the
 *   figure the line names is the figure the tool hands back — a clamp that says "stops at R 6 800"
 *   while the suggestion is R 6 850 is a page lying about a landlord's money.
 * - **It cannot move a rent by itself.** `apply()` is the only write, it recomputes rather than reading
 *   the figure off the form, and it goes out through `NegotiationService.savePricing` so the suggestion
 *   meets the same validator, tier rules and live-unit review transition as a typed rent.
 * - **Absence is answered in words.** No recorded interest, no week-ago rent, no move-in date and a
 *   landlord whose floor sits above the tier's ceiling each get their own sentence rather than a number
 *   that quietly assumes something.
 * - **A signed-in seeker is the only thing that counts.** A quiet unit does not get a rise from the
 *   calendar alone; the season can hold a drop back, but it cannot invent demand.
 *
 * Same convention as `pricing-tier.test.js`: no Postgres, no HTTP. The repositories are fakes that
 * record their SQL, so the demand read and the week-ago read are checked as statements, and the page is
 * rendered with `ejs` and the portal's own formatters.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');

const { PriceSuggestion } = require('../src/models/PriceSuggestion');
const { DemandRepository } = require('../src/repositories/DemandRepository');
const { ListingRepository } = require('../src/repositories/ListingRepository');
const { PriceSuggestionService } = require('../src/services/PriceSuggestionService');
const { NegotiationService } = require('../src/services/NegotiationService');
const { NegotiationController } = require('../src/controllers/NegotiationController');
const { App } = require('../src/core/App');
const { Logger } = require('../src/core/Logger');

const REAL_LOG = { info: Logger.info, warn: Logger.warn, debug: Logger.debug };
test.before(() => { Logger.info = () => {}; Logger.warn = () => {}; Logger.debug = () => {}; });
test.after(() => { Object.assign(Logger, REAL_LOG); });

const LANDLORD = 3;
const TODAY = new Date('2026-10-15T12:00:00Z');
/** October: +3% season. Every expected figure below says which month it was worked out for. */
const OCTOBER = 10;

// The clock the arithmetic reads, pinned the way `availability.test.js` pins
// `AvailabilityService.today`. Both the service's own `forListing()` (which the controller calls with
// no date at all) and `apply()` go through it, so a page assertion about R 7 000 means the same thing
// in May as it does today — and the model still has one clock, not a test-only second one.
const REAL_TODAY = PriceSuggestion.today;
PriceSuggestion.today = () => TODAY;
test.after(() => { PriceSuggestion.today = REAL_TODAY; });

const money = (n) => PriceSuggestion.money(n);

// ============================================================ the arithmetic

test('the three factors are the three §6 names, and the printed sum is their sum', () => {
  const r = PriceSuggestion.of({
    rent: 6500, views: 90, saves: 8, applications: 3,
    availableFrom: '2026-08-01', today: TODAY, month: OCTOBER, tier: 'premium',
  });
  assert.deepEqual(r.factors.map((f) => f.kind), ['demand', 'vacancy', 'season'],
    'demand, vacancy, season — no fourth signal quietly folded in');
  assert.equal(r.percent, 5 - 8 + 3);
  assert.match(r.lines[0], /Base rent R 6 500\. \+5% demand, -8% vacancy, \+3% season = 0%/);
  assert.equal(r.suggested, 6500, 'and a unit whose three signals cancel is left where it is');
  assert.equal(r.changed, false);
});

test('the demand bands are the table, and each one says what it counted', () => {
  for (const band of PriceSuggestion.DEMAND.bands) {
    const score = band.min;
    const r = PriceSuggestion.of({
      rent: 6000, views: score, today: TODAY, month: 7, tier: 'standard',
    });
    assert.equal(r.factors[0].pct, band.pct, `a score of ${score} is the "${band.words}" band`);
    assert.match(r.factors[0].words, new RegExp(`score ${score}: ${band.words}`));
  }
  const under = PriceSuggestion.of({ rent: 6000, views: 7, today: TODAY, month: 7, tier: 'standard' });
  assert.equal(under.factors[0].pct, 0, 'seven view-days is below the lowest band, and says so');
  assert.match(under.factors[0].words, /not enough interest to move a price/);
});

test('a unit nobody has looked at gets no rise from the calendar alone', () => {
  const r = PriceSuggestion.of({ rent: 6500, today: TODAY, month: OCTOBER, tier: 'premium' });
  assert.equal(r.signal, 'quiet', 'the result says it was quiet, rather than showing 0 as a measurement');
  assert.equal(r.percent, 0, '+3% October was withdrawn');
  assert.equal(r.suggested, 6500, 'and the asking price is what stands');
  assert.equal(r.changed, false);
  const line = r.clamps.find((c) => c.kind === 'no_demand');
  assert.match(line.words, /Nothing has been recorded from any signed-in seeker/);
  assert.match(line.words, /the season alone is not allowed to propose a rise/);
});

test('a quiet unit standing empty still gets its drop, because vacancy earned it', () => {
  const r = PriceSuggestion.of({
    rent: 6500, today: TODAY, month: OCTOBER, tier: 'flexible', availableFrom: '2026-08-01',
  });
  assert.equal(r.signal, 'quiet');
  assert.equal(r.percent, -5, '-8% vacancy plus the +3% that was allowed to stay');
  assert.equal(r.suggested, 6200);
  assert.equal(r.changed, true, 'a fall is advice too, and a landlord hears it without pressing anything');
  assert.equal(r.clamps.find((c) => c.kind === 'no_demand'), undefined,
    'the refusal is of a rise on nothing, not of the tool speaking at all');
});

test('vacancy says which of its three absences it is answering', () => {
  const noDate = PriceSuggestion.of({ rent: 6500, today: TODAY, month: 7 });
  assert.match(noDate.factors[1].words, /no move-in date recorded/);

  const future = PriceSuggestion.of({ rent: 6500, today: TODAY, month: 7, availableFrom: '2026-12-01' });
  assert.match(future.factors[1].words, /move-in date has not passed yet/);

  const let_ = PriceSuggestion.of({ rent: 6500, today: TODAY, month: 7, availableFrom: '2026-01-01', vacant: false });
  assert.match(let_.factors[1].words, /The unit is let/);
  assert.equal(let_.factors[1].pct, 0, 'and a let unit has no vacancy factor whatever its date says');

  const young = PriceSuggestion.of({ rent: 6500, today: TODAY, month: 7, availableFrom: '2026-10-12' });
  assert.match(young.factors[1].words, /Empty for 3 day\(s\), which is not long enough to count/);
});

test('a Budget or Flexible unit is never suggested up, however busy it looks', () => {
  for (const tier of ['budget', 'flexible']) {
    const r = PriceSuggestion.of({
      rent: 6500, views: 400, saves: 40, applications: 12, today: TODAY, month: OCTOBER, tier,
    });
    assert.equal(r.percent, 8, 'the arithmetic still adds up to +8%');
    assert.equal(r.suggested, 6500, `${tier} caps an uplift at 0%, so nothing is put to the landlord`);
    assert.match(r.clamps[0].words, /caps a demand rise at 0%/);
    assert.match(r.clamps[0].words, /however strong the interest looks/);
  }
});

test('a clamp stops at a figure the tool can actually hand over, not at its raw percentage', () => {
  // 6 500 + 8% is 7 020; Standard's 5% ceiling is 6 825, and 6 825 does not exist as a price anybody
  // types. Both the sentence and the suggestion must answer R 6 800.
  const r = PriceSuggestion.of({
    rent: 6500, views: 200, saves: 20, applications: 5, today: TODAY, month: OCTOBER, tier: 'standard',
  });
  assert.equal(r.suggested, 6800);
  assert.equal(r.clamps[0].at, 6800, 'the clamp names the figure it stopped at');
  assert.match(r.lines.find((l) => l.startsWith('Clamped:')), /stops at R 6 800/,
    'the sentence a landlord reads about the ceiling carries the same figure as the button');
  assert.match(r.lines.find((l) => l.startsWith('R 6 500 →')), /the arithmetic gives R 6 825/);
  assert.ok(r.suggested <= 6500 * 1.05, 'and it is inside the ceiling it was clamped by');

  const cap = PriceSuggestion.of({
    rent: 6500, views: 200, saves: 20, applications: 5, today: TODAY, month: OCTOBER,
    tier: 'premium', cap: 6830,
  });
  assert.equal(cap.suggested, 6800, 'a cap at R 6 830 stops the suggestion at the last whole step under it');
  assert.ok(cap.suggested <= 6830, 'never above the landlord\u2019s own ceiling');
});

test('the landlord\'s floor wins last, and is named', () => {
  const r = PriceSuggestion.of({
    rent: 6500, today: TODAY, month: OCTOBER, tier: 'flexible',
    availableFrom: '2026-06-01', floor: 6200,
  });
  assert.equal(r.suggested, 6200);
  const floor = r.clamps.find((c) => c.kind === 'floor');
  assert.match(floor.words, /Your private floor is R 6 200/);
  assert.match(floor.words, /rather than telling you to advertise a price you said you would not take/);
  assert.equal(r.band.lower_raw, 6200, 'the raw floor travels with the answer, for the page that quotes it');
});

test('the weekly rule limits a move and never makes one', () => {
  const rise = PriceSuggestion.of({
    rent: 6500, views: 300, saves: 30, applications: 9, today: TODAY, month: OCTOBER,
    tier: 'premium', weekAgoRent: 6500,
  });
  assert.equal(rise.suggested, 7000, 'a premium rise of 8% is inside 10% a week, so the week says nothing');

  const held = PriceSuggestion.of({
    rent: 6500, views: 300, saves: 30, applications: 9, today: TODAY, month: OCTOBER,
    tier: 'promo', weekAgoRent: 6100,
  });
  // The arithmetic wants 6 500 + 8% = 7 020, and Promotion's 3% ceiling stops it at 6 695 — a figure
  // nobody types, so the suggestion lands on 6 650. That is inside the week's own limit (6 100 + 10%
  // = 6 710), so the tier is the clamp that binds here and the weekly rule has nothing to add.
  assert.equal(held.suggested, 6650, 'the promo tier\u2019s 3% ceiling is what binds first here');
  assert.ok(held.suggested <= 6100 * 1.1, 'and it stays inside the weekly band too');

  const far = PriceSuggestion.of({
    rent: 6500, today: TODAY, month: OCTOBER, tier: 'flexible',
    availableFrom: '2026-07-01', weekAgoRent: 7600,
  });
  assert.equal(far.suggested, 6200,
    'a week-ago rent of R 7 600 puts the weekly floor at R 6 840 — above what the unit asks today');
  const ignored = far.clamps.find((c) => c.kind === 'weekly_change_ignored');
  assert.match(ignored.words, /on the far side of the R 6 500 it asks today/);
  assert.match(ignored.words, /it is not a reason to move it back/);
});

test('a floor above what the unit\'s rules allow proposes nothing at all', () => {
  const r = PriceSuggestion.of({
    rent: 6500, views: 200, saves: 20, applications: 5, today: TODAY, month: OCTOBER,
    tier: 'premium', floor: 7100, cap: 7200,
  });
  assert.equal(r.band.empty, true);
  assert.equal(r.suggested, 6500, 'no figure satisfies both, so the asking price is left alone');
  assert.equal(r.changed, false);
  const clash = r.clamps.find((c) => c.kind === 'contradictory_band');
  assert.match(clash.words, /is above the highest this unit's rules allow/);
  const said = r.lines.find((l) => l.startsWith('Nothing is proposed'));
  assert.ok(said, 'the page is told there is no answer, rather than given a figure that breaks one of the two');
  assert.match(said, /the asking price stays R 6 500/);
});

test('a unit with no rent has no base to work from, and says that instead of zero', () => {
  const r = PriceSuggestion.of({ rent: 0, views: 100, today: TODAY, month: OCTOBER });
  assert.equal(r.suggested, 0);
  assert.equal(r.signal, 'none');
  assert.deepEqual(r.lines, ['This unit has no asking price yet, so there is nothing to work a suggestion from.']);
  assert.equal(r.band, null);
});

test('a season line never says the month twice, and every month has a number and a sentence', () => {
  for (let month = 1; month <= 12; month += 1) {
    const r = PriceSuggestion.of({ rent: 6500, today: TODAY, month });
    const name = PriceSuggestion.MONTH_NAMES[month - 1];
    const line = r.factors[2].words;
    assert.equal(line.startsWith(`${name}: `), true, `${name} opens its own line`);
    assert.equal(line.split(`${name}:`).length - 1, 1, `${name} is not said twice`);
    assert.ok(Number.isFinite(PriceSuggestion.SEASON[month].pct) && line.length > name.length + 4);
  }
});

test('the lines are the working in the order it happened, and money is money', () => {
  const r = PriceSuggestion.of({
    rent: 6500, views: 200, saves: 20, applications: 5, today: TODAY, month: OCTOBER, tier: 'standard',
  });
  assert.match(r.lines[0], /^Base rent /);
  assert.equal(r.lines[1].startsWith('+5% demand:'), true);
  assert.equal(r.lines[r.lines.length - 1].startsWith('Clamped:'), true,
    'a clamp is read after the arithmetic it cut, which is the order it happened in');
  assert.equal(money(6500), 'R 6 500');
  assert.equal(money(6500.4), 'R 6 500', 'one whole rand, because this is a number a person types');
  assert.equal(money(null), '—', 'and an absent figure is an em dash, never R 0');
});

// ============================================================ the two reads

/** A `db` that records statements and answers from a map of matches. */
function stubDb(answers = {}) {
  const log = { sql: [], params: [] };
  const db = {
    log,
    async all(sql, params) { log.sql.push(sql); log.params.push(params); return answers.all || []; },
    async one(sql, params) { log.sql.push(sql); log.params.push(params); return answers.one || null; },
    async value(sql, params) { log.sql.push(sql); log.params.push(params); return answers.value ?? null; },
  };
  return db;
}

const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

test('the demand read counts seeker-days and current saves over the window it names', async () => {
  const db = stubDb({ one: { views: 41, saves: 6 }, value: 3 });
  const repo = new DemandRepository(db);
  const out = await repo.forListing(17, { days: 28 });

  assert.deepEqual(out, { views: 41, saves: 6, applications: 3 });
  const attention = flat(db.log.sql[0]);
  assert.match(attention, /FROM listings\.listing_demand_event/);
  assert.match(attention, /kind = 'view' AND day > CURRENT_DATE - \$2::int/,
    "a view counts once per seeker per day, so the window's edge is the date column Postgres wrote");
  assert.match(attention, /kind = 'save'/);
  assert.equal(/kind = 'save' AND day/.test(attention), false,
    'a save is a state, not an event: it is not windowed, and an unsave deleted it');
  assert.deepEqual(db.log.params[0], [17, 28]);

  const filed = flat(db.log.sql[1]);
  assert.match(filed, /FROM applications\.application/);
  assert.match(filed, /created_at > now\(\) - \(\$2::int \* interval '1 day'\)/);
});

test('a listing id that is not a positive integer reads nothing rather than running SQL', async () => {
  const db = stubDb();
  const repo = new DemandRepository(db);
  for (const bad of [0, -3, 'abc', null, undefined, 1.5]) {
    // eslint-disable-next-line no-await-in-loop
    assert.deepEqual(await repo.forListing(bad), { views: 0, saves: 0, applications: 0 }, String(bad));
  }
  assert.deepEqual(db.log.sql, [], 'and not one statement left this service');

  const listings = stubDb();
  assert.deepEqual(await new DemandRepository(listings).forListings([0, 'x']), new Map());
  assert.deepEqual(listings.log.sql, []);
});

test('a page of units is two reads, not two per unit', async () => {
  const db = stubDb({ all: [{ listing_id: '17', views: 12, saves: 2, applications: 1 }] });
  const map = await new DemandRepository(db).forListings([17, 17, '18'], { days: 28 });
  assert.equal(db.log.sql.length, 2, 'one for the attention rows, one for the applications');
  assert.deepEqual(db.log.params[0], [[17, 18], 28], 'and the duplicate id is asked about once');
  assert.deepEqual(map.get(17), { views: 12, saves: 2, applications: 1 });
  assert.equal(map.has(18), true, 'a unit in the list is in the map even when its rows are empty');
  assert.match(flat(db.log.sql[0]), /GROUP BY lde\.listing_id/);
});

test('the week-ago rent is the row whose window covered that day', async () => {
  const db = stubDb({ one: { rent_zar: 6100 } });
  const row = await new ListingRepository(db).rentOn(17, { daysAgo: 7 });
  assert.equal(Number(row.rent_zar), 6100);
  const sql = flat(db.log.sql[0]);
  assert.match(sql, /valid_from <= now\(\) - \(\$2::int \* interval '1 day'\)/);
  assert.match(sql, /\(valid_until IS NULL OR valid_until > now\(\) - \(\$2::int \* interval '1 day'\)\)/,
    'the row that was in force then, not the one that arrived after it');
  assert.deepEqual(db.log.params[0], [17, 7], 'the unit and the number of days back, and nothing else');

  assert.equal(await new ListingRepository(stubDb()).rentOn(0), null);
});

// ============================================================ the service

const LISTING = {
  id: 17, landlord_id: LANDLORD, status: 'live', title: 'Flat 3, Klipfontein Court',
  description: 'Two rooms with own entrance.', address: '12 Klipfontein Rd, Cape Town',
  city: 'Cape Town', lat: -33.92, lng: 18.42, capacity: 2, rooms: 2, bathrooms: 1,
  area_sqm: 48, type_id: 3, approval_letter: null, deposit_zar: 6500, period: 'month',
  rent_zar: 6500, available_from: '2026-12-01', photo_count: 5,
  pricing_mode: 'both', pricing_tier: 'premium',
  price_floor_zar: 6000, price_cap_zar: 7000, auto_accept_zar: null, auto_reject_zar: null,
  max_offer_rounds: 3, offer_turn_hours: 24, offer_collect_hours: 0,
};

/**
 * The real service over the real `NegotiationService`, with the two reads faked. The listing save is a
 * recorder: `log.saved.options.price` is where §6's "the landlord applied a suggestion" either is or is
 * not written into the price history.
 */
function world(seed = {}) {
  const listing = { ...LISTING, ...(seed.listing || {}) };
  const log = { saved: null, demand: 0, week: 0 };
  const config = {
    pricing: { holdingFeeZar: 500 },
    hybridPricingFor: seed.hybridOff === true ? () => false : () => true,
    urls: {},
  };
  const listingService = {
    get: async (landlordId, listingId) => {
      if (seed.notOwned && String(landlordId) !== String(listing.landlord_id)) {
        throw Object.assign(new Error('You have no listing with that id'), { status: 404 });
      }
      return { ...listing, id: Number(listingId) };
    },
    save: async (landlordId, body, options) => {
      log.saved = { landlordId, body, options };
      return {
        listing: { ...listing, ...body }, errors: {}, warnings: {}, review: null,
        mode: options.mode, requeued: seed.requeued === undefined ? null : seed.requeued,
      };
    },
    rentHistory: async () => ({ listing: { ...listing }, history: [] }),
  };
  const demand = seed.noDemand ? null : {
    async forListing() { log.demand += 1; return seed.demand || { views: 90, saves: 8, applications: 3 }; },
  };
  const listings = {
    async rentOn(id, { daysAgo } = {}) {
      log.week += 1;
      return seed.weekAgo === undefined ? { rent_zar: listing.rent_zar, daysAgo } : seed.weekAgo;
    },
  };
  const negotiation = new NegotiationService({
    db: { tx: async (fn) => fn(null) },
    negotiations: { listForLandlord: async () => [] },
    applications: {}, events: { record: async () => {} },
    notify: {}, chat: {}, pay: null, identity: {}, config, listingService,
  });
  const svc = new PriceSuggestionService({
    config, demand, listings, listingService, negotiationService: negotiation,
  });
  return { svc, log, config, listing, listingService, negotiation };
}

test('the suggestion the landlord is shown is built from the unit\'s own row', async () => {
  const w = world();
  const out = await w.svc.forListing(LANDLORD, 17, { today: TODAY });
  assert.equal(out.listing.id, 17);
  assert.equal(out.suggestion.inputs.views, 90, 'the demand read reached the arithmetic');
  assert.equal(out.suggestion.inputs.week_ago_rent_zar, 6500);
  assert.equal(out.suggestion.current, 6500);
  assert.equal(out.enabled, true);
  assert.equal(w.log.demand, 1, 'one demand read for one unit, not one per factor');
});

test('a demand read that is missing or failing answers zero, and the page still gets an answer', async () => {
  const noRepo = world({ noDemand: true });
  const out = await noRepo.svc.forListing(LANDLORD, 17, { today: TODAY });
  assert.deepEqual(
    { v: out.suggestion.inputs.views, s: out.suggestion.inputs.saves, a: out.suggestion.inputs.applications },
    { v: 0, s: 0, a: 0 },
  );
  assert.equal(out.suggestion.signal, 'quiet', 'which is reported as a quiet unit, not as an error');

  const broken = world({ demand: null });
  broken.svc.demand = { async forListing() { throw new Error('database is down'); } };
  const still = await broken.svc.forListing(LANDLORD, 17, { today: TODAY });
  assert.equal(still.suggestion.signal, 'quiet', 'and a failed read is the same honest sentence');
});

test('the ownership check is the listing module\'s, not a repository scoped by a guessed id', async () => {
  const w = world({ notOwned: true });
  await assert.rejects(() => w.svc.forListing(99, 17), /You have no listing with that id/);
});

test('applying a suggestion writes the figure it recomputed, through the pricing screen\'s own door', async () => {
  const w = world();
  const out = await w.svc.apply(LANDLORD, 17, { actor: { id: LANDLORD, role: 'landlord' } });
  assert.ok(out.listing, 'the save answered');
  assert.equal(w.log.saved.body.rent_zar, out.suggestion.suggested,
    'the number written is the one the tool just worked out');
  assert.equal(w.log.saved.options.price.reason, 'suggestion',
    'and the history row says a suggestion set it — §7 asks for that, and §6 forbids it happening silently');
  assert.match(w.log.saved.options.price.note, /Suggestion applied: R 6 500 → R 7 000/);
  assert.match(w.log.saved.options.price.note, /\+8% from \+5% demand, 0% vacancy, \+3% season/);
  assert.match(w.log.saved.options.price.note, /90 view-day\(s\), 8 save\(s\), 3 application\(s\)/,
    'the counts behind the score travel with the row, so the trail answers without the page');
  assert.equal(w.log.saved.options.actor.role, 'landlord', 'and the actor is the landlord who pressed it');
});

test('a suggestion that works out to the asking price writes nothing and is refused in words', async () => {
  const w = world({ demand: { views: 0, saves: 0, applications: 0 } });
  await assert.rejects(
    () => w.svc.apply(LANDLORD, 17, { actor: { id: LANDLORD } }),
    /nothing to change on this unit right now/,
  );
  assert.equal(w.log.saved, null, 'and the refusal reached no save at all');
});

test('a unit with no rent cannot have a suggestion applied to it', async () => {
  const w = world({ listing: { rent_zar: 0 } });
  await assert.rejects(() => w.svc.apply(LANDLORD, 17), /no asking price yet/);
  assert.equal(w.log.saved, null);
});

test('the save\'s own refusal comes back as errors, and the figure is not retried', async () => {
  const w = world();
  w.listingService.save = async (landlordId, body, options) => {
    w.log.saved = { landlordId, body, options };
    return { listing: null, errors: { rent_zar: 'The asking price is not a sensible number' }, warnings: {}, review: null, mode: 'draft', requeued: null };
  };
  const out = await w.svc.apply(LANDLORD, 17, { actor: { id: LANDLORD } });
  assert.equal(out.listing, null);
  assert.deepEqual(Object.keys(out.errors), ['rent_zar']);
  assert.ok(out.suggestion, 'the working still comes back, so the page can say what it had wanted');
});

test('a live unit that goes back for review says so in the answer, not in a guess', async () => {
  const w = world({ requeued: { field: 'rent_zar', message: 'Your asking rent changed on a live listing' } });
  const out = await w.svc.apply(LANDLORD, 17, { actor: { id: LANDLORD } });
  assert.equal(out.requeued.message, 'Your asking rent changed on a live listing');
});

test('a landlord outside §10\'s rollout is told the tool is not theirs yet', async () => {
  const w = world({ hybridOff: true });
  assert.equal(w.svc.enabledFor(LANDLORD), false);
  const out = await w.svc.forListing(LANDLORD, 17, { today: TODAY });
  assert.equal(out.enabled, false, 'the read still answers, because the arithmetic is worth showing');
});

test('the note is built by the service, never taken from the browser', () => {
  const r = PriceSuggestion.of({
    rent: 6500, views: 200, saves: 20, applications: 5, today: TODAY, month: OCTOBER, tier: 'standard',
  });
  const note = PriceSuggestionService.noteOf(r);
  assert.match(note, /held by tier_uplift/, 'the clamp that set the figure is named in the trail');
  assert.equal(/<|script/i.test(note), false, 'and nothing from the arithmetic reaches it as markup');
});

// ============================================================ the page and the API

const VIEW = path.join(__dirname, '..', 'src', 'views', 'pricing.ejs');
const GROUP = String.fromCharCode(0x00a0);
const plain = (value) => String(value).split(GROUP).join(' ');

function screen(seed = {}) {
  const w = world(seed);
  const rendered = {};
  const sent = {};
  const flashes = [];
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
      flash: (text, type) => flashes.push({ text, type }),
      ...over, headers,
    };
  };
  const controller = new NegotiationController({
    config: w.config, listingService: w.listingService, negotiationService: w.negotiation,
    suggestionService: w.svc,
  });
  return { controller, req, res, rendered, sent, flashes, log: w.log, svc: w.svc, world: w };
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

test('the pricing screen prints the suggestion and its whole working beside the rent', async () => {
  const s = screen();
  await s.controller.pricing(s.req(), s.res);

  assert.equal(s.rendered.view, 'pricing');
  const page = html(s.rendered);
  assert.match(page, /Suggested rent for this unit/);
  assert.match(page, /R 6 500 → <strong>R 7 000<\/strong>/,
    'the current figure and the suggested one, in that order, as the model produced them');
  assert.match(page, /\+5% demand: 90 view-day\(s\), 8 save\(s\) and 3 application\(s\)/,
    'the score is written out, not just the percentage it earned');
  assert.match(page, /\+3% season: October: the peak month for the next academic year/);
  assert.match(page, /signed-in residents only/, 'and what a zero in that count actually means');
  assert.match(page, /the written-down student-letting calendar/,
    'and where the season number comes from, so a landlord can argue with a table');
});

test('the one press is on the page only when there is something to press', async () => {
  const s = screen();
  await s.controller.pricing(s.req(), s.res);
  const page = html(s.rendered);
  assert.match(page, /action="\/listings\/17\/pricing\/suggestion"/);
  assert.match(page, /Apply R 7 000/);
  assert.match(page, /the figure the tool works out <em>when you press it<\/em>/,
    'and the page says the number it writes is recomputed, not the one printed');

  const quiet = screen({ demand: { views: 0, saves: 0, applications: 0 } });
  await quiet.controller.pricing(quiet.req(), quiet.res);
  const still = html(quiet.rendered);
  assert.doesNotMatch(still, /action="\/listings\/17\/pricing\/suggestion"/,
    'a suggestion that agrees with the asking price offers no button');
  assert.match(still, /the tool works out the price you are already asking/);
});

test('applying a rise to a live unit warns before the press, not after', async () => {
  const s = screen();
  await s.controller.pricing(s.req(), s.res);
  const page = html(s.rendered);
  assert.match(page, /This unit is live\. Applying a higher rent sends it back to AccoFinder staff/);
});

test('a landlord outside the rollout sees the arithmetic and no way to write it', async () => {
  const s = screen({ hybridOff: true });
  await s.controller.pricing(s.req(), s.res);
  const page = html(s.rendered);
  assert.match(page, /Suggested rent for this unit/);
  assert.match(page, /Nothing is offered here while hybrid pricing is off/);
  assert.doesNotMatch(page, /action="\/listings\/17\/pricing\/suggestion"/);
});

test('a suggestion read that failed leaves the rest of the pricing screen alone', async () => {
  const s = screen();
  // Both of the service's reads are broken here, the way a database outage breaks them.
  s.world.svc.demand = { async forListing() { throw new Error('boom'); } };
  s.svc.listings = { async rentOn() { throw new Error('boom'); } };
  await s.controller.pricing(s.req(), s.res);
  assert.equal(s.rendered.view, 'pricing', 'the screen still rendered');
  assert.equal(s.rendered.suggestion_available, true,
    'and a failed read is answered as a quiet unit, which is the honest sentence, not an error page');
  assert.equal(s.rendered.suggestion.signal, 'quiet');
  assert.equal(s.rendered.suggestion.inputs.week_ago_rent_zar, null,
    'with no week-ago rent the weekly rule stands down rather than guessing one');
  const page = html(s.rendered);
  assert.match(page, /name="price_floor_zar"/, 'and the landlord can still save their own pricing');
  assert.match(page, /Not enough recorded interest to suggest a change/,
    'the panel says what the absence means instead of printing R 6 500 as if it were advice');
});

test('the apply route writes the recomputed figure and flashes what it did', async () => {
  const s = screen();
  // A form that lies about the number: the route must not read a rent off the body.
  await s.controller.applySuggestion(s.req({ body: { rent_zar: 99999 } }), s.res);
  assert.equal(s.log.saved.body.rent_zar, 7000,
    'the suggestion the tool worked out just now, not the figure the browser sent');
  assert.equal(/99999/.test(JSON.stringify(s.log.saved.body)), false,
    'and the lie reached no column at all');
  assert.equal(s.sent.redirect, '/listings/17/pricing?saved=1',
    'the landlord lands back on the screen whose price trail now carries the working');
  assert.match(s.flashes[0].text, /Applied: your asking rent is now R 6 500 → R 7 000/);
  assert.match(s.flashes[0].text, /The price trail says it came from the suggestion tool/);
});

test('a rise that went back for review is in the same sentence the landlord lands on', async () => {
  const s = screen({ requeued: { field: 'rent_zar', message: 'rent changed' } });
  await s.controller.applySuggestion(s.req(), s.res);
  assert.match(s.flashes[0].text, /it has gone back to AccoFinder staff for a look at the new price/);
});

test('a press that has nothing to apply is a flash, not a silent redirect', async () => {
  const s = screen({ demand: { views: 0, saves: 0, applications: 0 } });
  await s.controller.applySuggestion(s.req(), s.res);
  assert.equal(s.log.saved, null, 'nothing was written');
  assert.equal(s.flashes[0].type, 'error');
  assert.match(s.flashes[0].text, /nothing to change on this unit right now/);
  assert.equal(s.sent.redirect, '/listings/17/pricing');
});

test('the JSON answer carries the same sentences the page printed', async () => {
  const s = screen();
  await s.controller.pricing(s.req(), s.res);
  const printed = s.rendered.suggestion;
  await s.controller.suggestion(s.req({ headers: { accept: 'application/json', 'x-requested-with': 'fetch' } }), s.res);
  const body = s.sent.json;
  assert.equal(body.available, true);
  assert.equal(body.suggestion.suggested_zar, 7000);
  assert.equal(body.suggestion.current_zar, 6500);
  assert.equal(body.suggestion.window_days, 28);
  assert.deepEqual(body.suggestion.lines, printed.lines,
    'one set of sentences for both interfaces — a phone cannot be handed a different account of the price');
  assert.deepEqual(body.suggestion.clamps, printed.clamps);
  assert.ok(body.suggestion.lines.some((line) => /very high interest/.test(line)),
    'because §7 is not a rule about one interface');
  assert.equal(body.suggestion.inputs.views, 90);
  assert.deepEqual(body.suggestion.factors.map((f) => f.kind), ['demand', 'vacancy', 'season']);
});
