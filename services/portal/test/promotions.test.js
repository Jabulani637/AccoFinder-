'use strict';

/**
 * Phase 2 — brief §3's scheduled discounts, tested where the rules actually live.
 *
 * No Postgres and no HTTP, same convention as `pricing-tier.test.js`: an in-memory `promotions` stub
 * stands where `PromotionRepository` does, and a `listings` stub stands where `ListingRepository` does.
 * The point of the file is that a discount is a *window over the asking price* and that three separate
 * facts have to hold before a seeker is allowed to read a lower number — the tier, the floor, and
 * whether the crossed-out figure was genuinely the price. Those are arithmetic and date questions, so
 * they are proved against fakes that answer exactly the calls the service makes; the SQL is a second
 * file's problem.
 *
 * Dates are written relative to today rather than as constants, because `Promotion.state()` is
 * deliberately evaluated on the machine's clock: a fixture pinned to October 2026 would be a live
 * window for two weeks and then a permanently-failing test.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');

const { PromotionService } = require('../src/services/PromotionService');
const { PromotionController } = require('../src/controllers/PromotionController');
const { Promotion } = require('../src/models/Promotion');
const { App } = require('../src/core/App');
const { HttpError } = require('../src/core/HttpError');

const LANDLORD = 7;
const LISTING = 41;

/** `YYYY-MM-DD`, `n` days from today — the shape a date input posts. */
function day(offset) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** The month `day(offset)` lands in, because §3's student-season claim is a calendar question. */
function monthOf(offset) {
  return Number(day(offset).slice(5, 7));
}

const LISTING_ROW = {
  id: String(LISTING),
  landlord_id: String(LANDLORD),
  title: 'Garden flat, Observatory',
  city: 'Cape Town',
  status: 'live',
  period: 'month',
  rent_zar: '6500.00',
  price_floor_zar: null,
  pricing_tier: 'promo',
  available_from: day(-60),
  photo_count: 5,
};

/**
 * A world, with the promotion rows kept in an array so a test can read what a save actually wrote —
 * which is the whole argument: a discount that changed `rent_zar` would be visible here as a second
 * write, and the tests below assert that there never is one.
 */
function world(seed = {}) {
  const listing = Object.assign({ ...LISTING_ROW }, seed.listing || {});
  const rows = (seed.rows || []).map((row, i) => Object.assign({
    id: String(row.id || i + 1),
    listing_id: String(row.listing_id || listing.id),
    cancelled_at: null,
    created_by: null,
    label: '',
    off_zar: null,
    off_pct: null,
  }, row, {
    landlord_id: listing.landlord_id,
    listing_title: listing.title,
    listing_rent_zar: listing.rent_zar,
    listing_floor_zar: listing.price_floor_zar,
    listing_pricing_tier: listing.pricing_tier,
    listing_available_from: listing.available_from,
  }));

  const log = { saved: [], events: [], cancelled: [] };
  // Every read a landlord makes goes through the join in `PromotionRepository.SELECT`, so the stub puts
  // the owner and the six listing columns on *every* row it hands back — including one it just inserted,
  // which is how an inserted window stays findable by its landlord.
  const withListing = (row) => (row ? Object.assign({}, row, {
    landlord_id: listing.landlord_id,
    listing_title: listing.title,
    listing_rent_zar: listing.rent_zar,
    listing_floor_zar: listing.price_floor_zar,
    listing_pricing_tier: listing.pricing_tier,
    listing_available_from: listing.available_from,
  }) : null);

  const promotions = {
    list: async () => rows.map(withListing),
    find: async (landlordId, id) => withListing(rows.find((r) => String(r.id) === String(id)
      && String(r.landlord_id) === String(landlordId))) || null,
    forListing: async () => rows.map(withListing),
    // The overlap guard takes the unit's row lock first; a single-client fake serialises anyway.
    lockListing: async () => {},
    insert: async (listingId, values, createdBy) => {
      const row = withListing(Object.assign({
        id: String(rows.length + 100),
        listing_id: String(listingId),
        cancelled_at: null,
        created_by: createdBy,
      }, values));
      rows.push(row);
      log.saved.push({ op: 'insert', row });
      return row;
    },
    update: async (landlordId, id, values) => {
      const row = rows.find((r) => String(r.id) === String(id));
      if (!row) return null;
      Object.assign(row, values);
      log.saved.push({ op: 'update', row: withListing(row) });
      return withListing(row);
    },
    cancel: async (landlordId, id) => {
      const row = rows.find((r) => String(r.id) === String(id));
      if (!row || row.cancelled_at) return null;
      row.cancelled_at = new Date();
      log.cancelled.push(String(id));
      return withListing(row);
    },
    platformForListings: async () => rows.map(withListing),
    platformForListing: async () => rows.map(withListing),
  };

  const openRent = seed.openRent === undefined
    ? { id: '1', listing_id: String(listing.id), rent_zar: listing.rent_zar, valid_from: day(-20), valid_until: null }
    : seed.openRent;

  const listings = {
    find: async (landlordId, id) => (String(landlordId) === String(LANDLORD)
      && String(id) === String(listing.id) ? { ...listing } : null),
    platformDetail: async (id) => (String(id) === String(listing.id) ? { ...listing } : null),
    openRent: async () => (openRent ? { ...openRent } : null),
    openRents: async () => (openRent ? [{ ...openRent }] : []),
  };

  const config = seed.config || { hybridPricingFor: () => true };
  const svc = new PromotionService({
    db: { tx: async (fn) => fn('client') },
    listings, promotions, config,
    events: { record: async (type, actor, payload) => { log.events.push({ type, actor, payload }); return { id: '1' }; } },
  });
  return { svc, log, listing, rows, promotions, listings, config };
}

const actor = { id: LANDLORD, role: 'landlord' };
const WINDOW = { starts_on: day(-1), ends_on: day(13) };

// ============================================================ the window, and what it does to the price

test('a live window gives the seeker a lower figure without touching the asking rent', async () => {
  const w = world();
  const out = await w.svc.save(LANDLORD, {
    listing_id: LISTING, kind: 'move_in', off_zar: 500, ...WINDOW,
  }, { actor });

  assert.equal(out.errors.kind ?? undefined, undefined);
  assert.equal(out.promotion.off_zar, 500);
  assert.deepEqual(w.log.saved.map((s) => s.op), ['insert'], 'one write, into listings.promotion, and nothing else');

  const row = await w.svc.get(LANDLORD, out.promotion.id);
  assert.equal(row.state, 'live');
  assert.equal(row.advertised.price, 6000);
  assert.equal(row.advertised.label, 'Move-in special');
  assert.equal(Number(w.listing.rent_zar), 6500, 'the rent the landlord asks is still what it was');
});

test('the event that says a discount was scheduled is written in the same transaction as the row', async () => {
  const w = world();
  await w.svc.save(LANDLORD, { listing_id: LISTING, off_zar: 500, ...WINDOW }, { actor });

  assert.equal(w.log.events.length, 1);
  const [event] = w.log.events;
  assert.equal(event.type, 'listing.promotion.changed');
  assert.equal(event.payload.action, 'created');
  assert.equal(event.payload.listing_id, LISTING);
  assert.equal(event.payload.rent_zar, 6500, 'the rent it was measured against travels with the event');
});

test('a percentage is the other half of "one figure", and it rounds once', async () => {
  const w = world();
  const out = await w.svc.save(LANDLORD, {
    listing_id: LISTING, kind: 'custom', off_pct: 8, ...WINDOW,
  }, { actor });
  assert.equal(out.promotion.off_pct, 8);

  const row = await w.svc.get(LANDLORD, out.promotion.id);
  assert.equal(row.advertised.price, 5980, '8% of 6500 is 520, and the seeker reads 5980');
  assert.equal(row.advertised.off, 520);
});

test('an amount and a percentage together is refused, in words a landlord can act on', async () => {
  const w = world();
  const out = await w.svc.save(LANDLORD, {
    listing_id: LISTING, off_zar: 500, off_pct: 8, ...WINDOW,
  }, { actor });

  assert.equal(out.promotion, null);
  assert.match(out.errors.off_pct, /not both/);
  assert.equal(w.log.saved.length, 0, 'nothing was half-written');
});

test('a window with no figure in it is refused rather than scheduled as a promise of nothing', async () => {
  const w = world();
  const out = await w.svc.save(LANDLORD, { listing_id: LISTING, ...WINDOW }, { actor });
  assert.match(out.errors.off_zar, /Say how much/);
});

test('a discount of more than half the rent is an advertising error, not a promotion', async () => {
  const w = world();
  const out = await w.svc.save(LANDLORD, {
    listing_id: LISTING, off_pct: 60, ...WINDOW,
  }, { actor });
  assert.match(out.errors.off_pct, /60% off is not a promotion/);
  assert.equal(Promotion.MAX_OFF_PCT, 50, 'and the cap the sentence quotes is the cap the table CHECKs');
});

// ============================================================ §3's floor, at the only two moments it matters

test('a discount that would advertise below the landlord\u2019s own floor is refused on the save', async () => {
  const w = world({ listing: { price_floor_zar: '6200.00' } });
  const out = await w.svc.save(LANDLORD, { listing_id: LISTING, off_zar: 500, ...WINDOW }, { actor });

  assert.equal(out.promotion, null);
  assert.match(out.errors.off_zar, /would advertise R6000, below the R6200 minimum you set/);
  assert.equal(w.log.saved.length, 0);
});

test('a live window whose figure has since fallen under the floor says so instead of showing a price', async () => {
  // The floor moved *after* the window was scheduled — which is legal, and is the case the read side
  // has to answer. The card keeps the asking price; the landlord's page says why in one sentence.
  const w = world({
    listing: { price_floor_zar: '6200.00' },
    rows: [{ id: '1', kind: 'move_in', off_zar: 500, ...WINDOW }],
  });
  const [row] = await w.svc.listFor(LANDLORD, { listingId: LISTING });

  assert.equal(row.state, 'live');
  assert.equal(row.advertised, null, 'no figure may be advertised');
  assert.match(row.advertised_reason, /R6000 is below the R6200 minimum/);
  assert.match(row.shows_reason, /Make the discount smaller or move your minimum/);
});

test('a scheduled window is measured on the day it opens, so the landlord sees it coming', async () => {
  const w = world({
    listing: { price_floor_zar: '6000.00' },
    rows: [{ id: '1', kind: 'vacancy', off_zar: 500, starts_on: day(10), ends_on: day(40) }],
  });
  const [row] = await w.svc.listFor(LANDLORD, { listingId: LISTING });

  assert.equal(row.state, 'scheduled');
  assert.equal(row.advertised, null, 'a card shows nothing today, and that is correct');
  assert.equal(row.shows.price, 6000, 'what it will show on the opening day is exactly the floor');
});

// ============================================================ windows that would overlap

test('a second window over the same days is refused, inside the transaction, naming the first', async () => {
  const w = world({ rows: [{ id: '1', kind: 'move_in', off_zar: 300, starts_on: day(5), ends_on: day(20) }] });
  await assert.rejects(
    () => w.svc.save(LANDLORD, {
      listing_id: LISTING, off_zar: 500, starts_on: day(18), ends_on: day(30),
    }, { actor }),
    (err) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 422);
      assert.match(err.details.starts_on, /overlaps Move-in special/);
      assert.match(err.details.starts_on, /One discount at a time/);
      return true;
    },
  );
  assert.equal(w.log.saved.length, 0, 'the refused window never reached the table');
});

test('a window that ended last month is history, not an obstacle', () => {
  const rows = [
    { id: '1', kind: 'custom', cancelled_at: null, starts_on: day(-90), ends_on: day(-60) },
    { id: '2', kind: 'custom', cancelled_at: new Date(), starts_on: day(-5), ends_on: day(5) },
  ];
  assert.equal(PromotionService.overlaps(rows, { startsOn: day(1), endsOn: day(20) }), null,
    'an ended row and a cancelled row both stand out of the way');

  rows.push({ id: '3', kind: 'custom', cancelled_at: null, starts_on: day(10), ends_on: day(40) });
  const clash = PromotionService.overlaps(rows, { startsOn: day(35), endsOn: day(50) });
  assert.equal(clash.id, '3', 'and the row that does touch is the one named');
});

test('inclusive days mean the 30th can only be claimed once', () => {
  const rows = [{ id: '1', kind: 'custom', cancelled_at: null, starts_on: day(1), ends_on: day(15) }];
  assert.ok(PromotionService.overlaps(rows, { startsOn: day(15), endsOn: day(20) }),
    'a window that ends on the same day another starts both claim that day');
  assert.equal(PromotionService.overlaps(rows, { startsOn: day(16), endsOn: day(20) }), null,
    'the day after is free');
});

// ============================================================ the dates themselves

test('a window that ends before it starts, or runs for a year, is refused', async () => {
  const w = world();
  const backwards = await w.svc.save(LANDLORD, {
    listing_id: LISTING, off_zar: 500, starts_on: day(10), ends_on: day(10),
  }, { actor });
  assert.match(backwards.errors.ends_on, /end after the day it starts/);

  const tooLong = await w.svc.save(LANDLORD, {
    listing_id: LISTING, off_zar: 500, starts_on: day(1), ends_on: day(Promotion.MAX_WINDOW_DAYS + 5),
  }, { actor });
  assert.match(tooLong.errors.ends_on, /is the price, not a promotion/);
});

test('a discount scheduled entirely in the past is refused on a create and allowed to exist on an edit', async () => {
  const w = world({ rows: [{ id: '1', kind: 'custom', off_zar: 200, starts_on: day(-40), ends_on: day(-20) }] });
  const fresh = await w.svc.save(LANDLORD, {
    listing_id: LISTING, off_zar: 500, starts_on: day(-40), ends_on: day(-20),
  }, { actor });
  assert.match(fresh.errors.ends_on, /already over/);

  // The same dates on the row that already ran are not a lie about anything: the landlord is correcting
  // their own history, and refusing that would only push them to delete a record of what was offered.
  const edit = await w.svc.save(LANDLORD, {
    listing_id: LISTING, off_zar: 250, starts_on: day(-40), ends_on: day(-20),
  }, { id: 1, actor });
  assert.equal(edit.errors.ends_on, undefined);
  assert.equal(edit.promotion.off_zar, 250);
});

// ============================================================ the kind has to be true of the unit

test('a vacancy discount needs a unit that has actually stood empty', async () => {
  const fresh = world({ listing: { available_from: day(-5) } });
  const out = await fresh.svc.save(LANDLORD, {
    listing_id: LISTING, kind: 'vacancy', off_zar: 500, ...WINDOW,
  }, { actor });
  assert.match(out.errors.kind, /advertised for 5 days/);
  assert.match(out.errors.kind, /at least 30/);

  const old = world({ listing: { available_from: day(-60) } });
  const ok = await old.svc.save(LANDLORD, {
    listing_id: LISTING, kind: 'vacancy', off_zar: 500, ...WINDOW,
  }, { actor });
  assert.equal(ok.promotion.kind, 'vacancy', 'sixty days empty is what the kind claims');

  const future = world({ listing: { available_from: day(20) } });
  const early = await future.svc.save(LANDLORD, {
    listing_id: LISTING, kind: 'vacancy', off_zar: 500, ...WINDOW,
  }, { actor });
  assert.match(early.errors.kind, /20 days ahead/);
});

test('a student-season deal outside the intakes is a warning, not a refusal', async () => {
  const offSeason = monthOf(1) >= 2 && !Promotion.studentSeasonMonths.includes(monthOf(1))
    ? 1 : 4;
  const w = world();
  const out = await w.svc.save(LANDLORD, {
    listing_id: LISTING, kind: 'student_season', off_zar: 500,
    starts_on: day(offSeason), ends_on: day(offSeason + 20),
  }, { actor });

  assert.equal(out.promotion.kind, 'student_season', 'they are late, not dishonest, and the save went in');
  assert.match(out.warnings.kind, /January and June/);
});

// ============================================================ who may schedule at all

test('§3 gives discounts to the Promotion tier, and the refusal says where to switch it on', async () => {
  const w = world({ listing: { pricing_tier: 'standard' } });
  const out = await w.svc.save(LANDLORD, { listing_id: LISTING, off_zar: 500, ...WINDOW }, { actor });

  assert.equal(out.promotion, null);
  assert.match(out.errors.listing_id, /Promotion tier/);
  assert.match(out.errors.listing_id, /pricing page/);
  assert.equal(w.log.saved.length, 0);
});

test('an account outside the hybrid build cannot schedule one either', async () => {
  const w = world({ config: { hybridPricingFor: () => false } });
  await assert.rejects(
    () => w.svc.save(LANDLORD, { listing_id: LISTING, off_zar: 500, ...WINDOW }, { actor }),
    (err) => {
      assert.equal(err.status, 403);
      assert.match(err.message, /not switched on/);
      return true;
    },
  );
});

test('a window on somebody else\u2019s listing is a 404 and not a 403', async () => {
  const w = world();
  await assert.rejects(
    () => w.svc.save(999, { listing_id: LISTING, off_zar: 500, ...WINDOW }, { actor }),
    (err) => { assert.equal(err.status, 404); return true; },
  );
  await assert.rejects(
    () => w.svc.get(999, 1),
    (err) => { assert.equal(err.status, 404); return true; },
  );
});

test('an edit cannot move a window onto a different listing', async () => {
  const w = world({ rows: [{ id: '1', kind: 'custom', off_zar: 300, ...WINDOW }] });
  const out = await w.svc.save(LANDLORD, {
    listing_id: 999, off_zar: 400, kind: 'move_in', ...WINDOW,
  }, { id: 1, actor });

  assert.equal(out.promotion.listing_id, String(LISTING), 'the stored row keeps its unit');
  assert.equal(out.promotion.off_zar, 400, 'and the fields the form did own are saved');
});

test('cancel is one person\u2019s act with a date of its own, and saying it twice changes nothing', async () => {
  const w = world({ rows: [{ id: '1', kind: 'move_in', off_zar: 500, ...WINDOW }] });
  const first = await w.svc.cancel(LANDLORD, 1, actor);
  assert.equal(first.already, false);
  assert.ok(first.promotion.cancelled_at);
  assert.equal(Promotion.state(first.promotion), 'cancelled', 'a live window with a cancel on it is cancelled, not live');
  assert.equal(w.log.events[0].payload.action, 'cancelled');

  const second = await w.svc.cancel(LANDLORD, 1, actor);
  assert.equal(second.already, true);
  assert.equal(w.log.events.length, 1, 'a second press writes a second event about nothing');
});

// ============================================================ §3's struck-through figure

test('the old price is only crossed out when it had been the price for a week first', async () => {
  const w = world({
    rows: [{ id: '1', kind: 'custom', off_zar: 500, ...WINDOW }],
    openRent: { listing_id: String(LISTING), valid_from: day(-30), valid_until: null },
  });
  const [long] = await w.svc.listFor(LANDLORD, { listingId: LISTING });
  assert.equal(long.strike.show, true);
  assert.equal(long.strike.was, 6500, 'the figure crossed out is the listing\u2019s own asking rent');

  // Counted to the day the window opens, not to today: `day(-4)` against a window that started on
  // `day(-1)` is three days of being the real price, however long the discount has been running since.
  const fast = world({
    rows: [{ id: '1', kind: 'custom', off_zar: 500, ...WINDOW }],
    openRent: { listing_id: String(LISTING), valid_from: day(-4), valid_until: null },
  });
  const [short] = await fast.svc.listFor(LANDLORD, { listingId: LISTING });
  assert.equal(short.strike.show, false);
  assert.match(short.strike.reason, /only stood for 3 days/);
  assert.match(short.strike.reason, /7 days of being the real price/);

  const none = world({
    rows: [{ id: '1', kind: 'custom', off_zar: 500, ...WINDOW }],
    openRent: null,
  });
  const [blind] = await none.svc.listFor(LANDLORD, { listingId: LISTING });
  assert.equal(blind.strike.show, false);
  assert.match(blind.strike.reason, /no record of when this rent became the price/);
});

test('a rent raised the day before a window opens cannot be used as a "was" price', () => {
  // Monday's raise, Tuesday's special: the cheapest way to fake a discount, and the reason the strike
  // is measured against the price history rather than against the landlord's say-so.
  const row = { kind: 'custom', starts_on: day(1), ends_on: day(30) };
  const fresh = Promotion.strike(row, { asking: 6500, price: 6000, since: day(-1) });
  assert.equal(fresh.show, false);
  assert.match(fresh.reason, /discount invented for the occasion/);

  const honest = Promotion.strike(row, { asking: 6500, price: 6000, since: day(-20) });
  assert.equal(honest.show, true);
});

// ============================================================ the read services/web draws its cards from

test('one listing\u2019s advertised price, asked by id and not by landlord', async () => {
  const w = world({ rows: [{ id: '1', kind: 'move_in', off_zar: 500, ...WINDOW }] });
  const answer = await w.svc.advertisedOfListing(LISTING);

  assert.equal(answer.listing_id, String(LISTING));
  assert.equal(answer.hybrid_enabled, true);
  assert.equal(answer.state, 'live');
  assert.equal(answer.price.price, 6000);
  assert.equal(answer.promotion.label, 'Move-in special');
  assert.equal(answer.strike.show, true);

  /* The two things `services/web` depends on that a landlord's own screen does not.
     Dates: a pg DATE put through `JSON.stringify` is a UTC instant, and in this market that reads as the
     day before, so a window would look like it closed early on a card. Sentences: `advertised_reason` and
     `warning` name the private floor in words ("below the minimum you set"), which is §2's one leak, and
     the seeker's pages are drawn from this payload. */
  assert.match(answer.promotion.starts_on, /^\d{4}-\d{2}-\d{2}$/);
  assert.match(answer.promotion.ends_on, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(Object.prototype.hasOwnProperty.call(answer, 'advertised_reason'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(answer, 'warning'), false);
  assert.equal(JSON.stringify(answer).includes('minimum'), false);
});

test('a listing whose landlord is outside the build reads no discount at all', async () => {
  const w = world({
    config: { hybridPricingFor: () => false },
    rows: [{ id: '1', kind: 'move_in', off_zar: 500, ...WINDOW }],
  });
  const answer = await w.svc.advertisedOfListing(LISTING);
  assert.equal(answer.hybrid_enabled, false);
  assert.equal(answer.state, 'none');
  assert.equal(answer.price, null);
});

test('a page of cards is answered in one call, and the quiet listings are simply absent', async () => {
  const w = world({ rows: [{ id: '1', kind: 'custom', off_zar: 500, ...WINDOW }] });
  const found = await w.svc.advertisedBatch([LISTING, 42, '43']);
  assert.equal(found.size, 1);
  assert.equal(found.get(String(LISTING)).price.price, 6000);
  assert.equal(found.get('42'), undefined);

  const empty = await w.svc.advertisedBatch([]);
  assert.equal(empty.size, 0);
});

test('the ids a search page sends are filtered before any SQL sees them', () => {
  assert.deepEqual(PromotionController.ids('12, 13, junk, -4, 12'), [12, 13]);
  assert.deepEqual(PromotionController.ids(['14', '', 'x']), [14]);
  assert.deepEqual(PromotionController.ids(undefined), []);

  /* A page that asks for ten thousand prices is either a bug or an attack, and either way the answer is
     to serve the first `MAX_BATCH` and let the rest of the grid fall back to its asking rent — a 400
     would take the whole page's prices down for the sake of cards nobody was looking at. */
  const many = Array.from({ length: PromotionController.MAX_BATCH + 40 }, (_, i) => i + 1).join(',');
  const capped = PromotionController.ids(many);
  assert.equal(capped.length, PromotionController.MAX_BATCH);
  assert.equal(capped[0], 1, 'the front of the page is what gets answered');
});

test('a window is scheduled, filtered and taken back without anyone storing a status', async () => {
  const w = world({
    rows: [
      { id: '1', kind: 'custom', off_zar: 100, starts_on: day(-40), ends_on: day(-20) },
      { id: '2', kind: 'custom', off_zar: 200, ...WINDOW },
      { id: '3', kind: 'custom', off_zar: 300, starts_on: day(30), ends_on: day(60) },
    ],
  });
  const all = await w.svc.listFor(LANDLORD, { listingId: LISTING });
  assert.deepEqual(all.map((r) => r.state).sort(), ['ended', 'live', 'scheduled']);
  assert.equal((await w.svc.listFor(LANDLORD, { state: 'live' })).length, 1);
  assert.equal((await w.svc.listFor(LANDLORD, { state: 'scheduled' }))[0].id, '3');

  const page = await w.svc.forListingPage(LANDLORD, LISTING);
  assert.equal(page.live.length, 1);
  assert.equal(page.upcoming.length, 1);
});

// ============================================================ the landlord\u2019s screen

const VIEW = path.join(__dirname, '..', 'src', 'views', 'promotions.ejs');
const PROMOTION_PAGE = 'promotions';

function html(locals) {
  return ejs.render(fs.readFileSync(VIEW, 'utf8'), {
    fmt: App.formatters(),
    me: { id: LANDLORD, full_name: 'Host Person', email: 'host@example.com', role: 'landlord' },
    selfUrl: 'http://portal.accofinder.test',
    accountUrl: 'http://account.accofinder.test',
    chatWebUrl: 'http://chat.accofinder.test',
    opsUrl: 'http://ops.accofinder.test',
    webUrl: 'http://accofinder.test',
    LISTING_STATUSES: [],
    flashes: [],
    ...locals,
  }, { filename: VIEW });
}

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
      user: { id: LANDLORD, role: 'landlord' },
      params: { id: String(LISTING) }, query: {}, body: {}, headers,
      get: (name) => headers[String(name).toLowerCase()],
      flash: (text, type) => flashes.push({ text, type }),
      ...over, headers,
    };
  };
  const listingService = {
    get: async (landlordId, id) => (String(landlordId) === String(LANDLORD)
      && String(id) === String(LISTING) ? { ...w.listing } : null),
  };
  const controller = new PromotionController({
    config: w.config, promotionService: w.svc, listingService,
  });
  return { controller, req, res, rendered, sent, flashes, w };
}

test('the screen prints the honesty rule before anyone writes a discount', async () => {
  const s = screen();
  await s.controller.index(s.req(), s.res);

  assert.equal(s.rendered.view, PROMOTION_PAGE);
  const page = html(s.rendered);
  assert.match(page, /window over your asking price/);
  assert.match(page, /at least 7 days before\s+the window opened/);
  assert.match(page, /One of the two, not both/);
  assert.match(page, /name="off_zar"/);
  assert.match(page, /name="off_pct"/);
  assert.match(page, /no longer than 180 days/);
});

test('a window is scheduled from the page and the landlord is told what a seeker will read', async () => {
  const s = screen();
  await s.controller.create(s.req({
    body: { kind: 'move_in', off_zar: '500', ...WINDOW },
  }), s.res);

  assert.equal(s.sent.redirect, `/listings/${LISTING}/promotions?saved=1`);
  assert.equal(s.flashes.length, 1);
  assert.match(s.flashes[0].text, /R500 is scheduled from/);
  assert.match(s.flashes[0].text, /your asking rent is unchanged/);
});

test('a refused save comes back with the landlord\u2019s own dates and figure still in the boxes', async () => {
  const s = screen({ listing: { price_floor_zar: '6200.00' } });
  await s.controller.create(s.req({
    body: { kind: 'custom', off_zar: '500', starts_on: day(2), ends_on: day(30) },
  }), s.res);

  assert.equal(s.rendered.view, PROMOTION_PAGE);
  assert.equal(s.sent.redirect, undefined, 'no redirect: the page that failed is the page that has to answer');
  const page = html(s.rendered);
  assert.match(page, /would advertise R6000, below the R6200 minimum you set/);
  assert.match(page, /name="off_zar"[^>]*value="500"/, 'the figure they typed is on the screen, not a blank');
  assert.match(page, new RegExp(`value="${day(2)}"`), 'and so are the dates');
  assert.equal(s.w.log.saved.length, 0);
});

test('a listing that is not on the Promotion tier is told so before it fills a form in', async () => {
  const s = screen({ listing: { pricing_tier: 'budget' } });
  await s.controller.index(s.req(), s.res);
  const page = html(s.rendered);

  assert.match(page, /Brief §3 gives scheduled discounts to the Promotion tier/);
  assert.match(page, /this unit is on[\s\S]*Budget/);
  assert.match(page, /it will be refused until this unit is on the Promotion tier/);
});

test('an edit opens the window it names, with the row\u2019s own values in the boxes', async () => {
  const s = screen({
    rows: [{ id: '9', kind: 'vacancy', label: 'Empty since August', off_pct: 10, starts_on: day(4), ends_on: day(34) }],
  });
  await s.controller.index(s.req({ query: { edit: '9' } }), s.res);

  assert.equal(s.rendered.editing.id, '9');
  const page = html(s.rendered);
  assert.match(page, /Edit this window/);
  assert.match(page, /action="\/promotions\/9\/save"/);
  assert.match(page, /value="Empty since August"/);
  assert.match(page, /value="10"/);
  assert.match(page, new RegExp(`value="${day(4)}"`), 'the window\u2019s own opening date, not a fresh default');
});

test('taking a window back says what happens to the seeker page, not only that a row moved', async () => {
  const s = screen({ rows: [{ id: '1', kind: 'move_in', off_zar: 500, ...WINDOW }] });
  await s.controller.cancel(s.req({ params: { id: '1' } }), s.res);

  assert.equal(s.flashes.length, 1);
  assert.match(s.flashes[0].text, /It was running today, so this unit is back to its asking price/);

  const future = screen({ rows: [{ id: '2', kind: 'move_in', off_zar: 500, starts_on: day(5), ends_on: day(20) }] });
  await future.controller.cancel(future.req({ params: { id: '2' } }), future.res);
  assert.match(future.flashes[0].text, /had not started yet/);
});

test('the JSON face answers in the same decision the page draws from', async () => {
  const s = screen({ rows: [{ id: '1', kind: 'custom', off_zar: 500, ...WINDOW }] });
  await s.controller.mine(s.req({ headers: { accept: 'application/json', 'x-requested-with': 'fetch' } }), s.res);

  assert.ok(s.sent.json.promotions.length === 1);
  assert.equal(s.sent.json.promotions[0].advertised.price, 6000);
  assert.equal(s.sent.json.promotions[0].strike.show, true);
});
