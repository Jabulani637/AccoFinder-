'use strict';

/**
 * Brief §3's discount where a seeker meets it: the price on a card.
 *
 * The arithmetic is not here — the window, the landlord's private floor it must clear and the seven days
 * a struck-through figure has to have been the real price are all decided in
 * `services/portal/src/services/PromotionService.js`. What this file pins is the seeker's half of that
 * answer, and the three ways it can be got wrong on a page:
 *
 *   - §5's "cards show the price (list, offer or promo)": one figure, and it is the advertised one while a
 *     window runs;
 *   - §5's other sentence, "a struck-through price is only shown if it was genuinely charged before": the
 *     `<s>` is portal's licence to print, not web's decoration, so a `was` that did not arrive with
 *     `show: true` must not be drawn at all;
 *   - §6's "every seeker sees one price at a time": a discount that is not actually cheaper, a window that
 *     has not opened yet, or a peer that did not answer all leave the asking rent standing alone.
 *
 * The reads are exercised against a stub portal, and the *pages* are rendered through the real `Template`
 * and the real controllers, because the thing under test is what a seeker's browser is sent. A landlord's
 * reasoning is checked out of those pages the same way `offer-views.test.js` checks out their floor: the
 * sentence portal uses to explain a refused discount names a number, so it may not ride into a card.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const Config = require('../src/core/Config');
const Template = require('../src/core/Template');
const UrlBuilder = require('../src/core/UrlBuilder');
const FlashStore = require('../src/core/FlashStore');
const Pagination = require('../src/core/Pagination');
const RequestLocals = require('../src/middleware/RequestLocals');
const Listing = require('../src/models/Listing');
const Application = require('../src/models/Application');
const PromotionService = require('../src/services/PromotionService');
const ApplicationRepository = require('../src/repositories/ApplicationRepository');
const ApplicationService = require('../src/services/ApplicationService');
const ListingController = require('../src/controllers/ListingController');
const HomeController = require('../src/controllers/HomeController');
const SearchController = require('../src/controllers/SearchController');
const ApiListingController = require('../src/controllers/ApiListingController');

const viewsDir = path.join(__dirname, '..', 'views');
const template = new Template({ viewsDir });
const render = (view, locals) => template.renderView(view, Template.locals(locals));

const SEEKER = { id: 7, role: 'seeker', isSeeker: true, canApply: true };

/** A live row at R6 500 asking, as every listing page has it after `paginate()`. */
const listingRow = (over = {}) => Listing.fromRow({
  id: 7, title: 'Bright flat in Woodstock', description: 'Two rooms, own entrance.',
  city: 'Cape Town', suburb: 'Woodstock', rent_zar: '6500.00', deposit_zar: '6500.00',
  period: 'month', min_lease_months: 12, available_from: '2026-11-01', type_id: 2,
  landlord_id: 3, pricing_mode: 'negotiable', ...over,
});

// ============================================================ the answer portal sends, and its stubs

/**
 * `/internal/listings/:id/promotions` exactly as `PromotionService.shown()` builds it: the window, its
 * price, and the strike. `reason` is portal's own sentence about the price history — it is the one string
 * in this payload that talks about money the landlord keeps private, so it is included here to prove the
 * seeker's page drops it.
 */
const ANSWER = {
  state: 'live',
  promotion: {
    id: 3, kind: 'move_in_special', label: 'Move-in special',
    starts_on: '2026-10-01', ends_on: '2026-10-31',
  },
  price: { price: 6000, off: 500, label: 'Move-in special' },
  strike: { show: true, was: 6500, reason: 'R6 500 stood as the rent for 21 days before the window opened.' },
};

/**
 * One answer with a block replaced. A key the caller passes is merged over the live default, so a test
 * can say "the same window, but the strike has no licence" without restating the rent beside it.
 */
function answer(over = {}) {
  return {
    state: 'state' in over ? over.state : ANSWER.state,
    promotion: { ...ANSWER.promotion, ...(over.promotion || {}) },
    // `price` and `strike` are the two blocks portal can send as a whole null, so `in` decides.
    price: 'price' in over ? over.price : { ...ANSWER.price },
    strike: 'strike' in over
      ? (over.strike === null ? null : { ...ANSWER.strike, ...over.strike })
      : { ...ANSWER.strike },
  };
}

/** A portal that records what was asked and answers whatever it was told to. */
class StubPortal {
  constructor(over = {}) {
    this.single = 'single' in over ? over.single : null;
    this.batch = 'batch' in over ? over.batch : null;
    this.boom = over.boom || null;
    this.calls = [];
  }

  async promotion(id) {
    this.calls.push({ kind: 'single', ids: [id] });
    if (this.boom === 'single') throw new Error('portal is not answering');
    return this.single;
  }

  async promotions(ids) {
    this.calls.push({ kind: 'batch', ids });
    if (this.boom === 'batch') throw new Error('portal is not answering');
    return this.batch;
  }

  /** The ids the nth call asked about, as a string for `assert.deepEqual` against a page of cards. */
  asked(n = 0) { return this.calls[n] ? this.calls[n].ids.join(',') : ''; }
}

const HYBRID = { CF_HYBRID_PRICING: 'true', CF_HYBRID_LANDLORD_IDS: '3' };

/**
 * A real service over a stub portal. `Config` points at this directory, which has no `.env`: on a machine
 * where an operator already switched hybrid pricing on, every fail-closed assertion below would be
 * measuring that file instead of the rule.
 */
const service = (over = {}) => new PromotionService({
  portal: over.portal || new StubPortal(),
  config: new Config(over.config || HYBRID, __dirname),
  logger: over.logger || null,
});

/** A batch Map in the shape `PortalClient.promotions()` returns: keyed by listing id, absent when idle. */
const batchMap = (entries) => new Map(Object.entries(entries)
  .map(([id, row]) => [String(id), row === null ? null : answer(row)]));

// ============================================================ of(): the answer, reduced to a price

test('a live window becomes the figure a card prints', () => {
  const found = PromotionService.of(ANSWER);
  assert.equal(found.price, 6000);
  assert.equal(found.off, 500);
  assert.equal(found.label, 'Move-in special');
  assert.equal(found.kind, 'move_in_special');
  assert.equal(found.ends_on, '2026-10-31');
  assert.equal(found.was, 6500, 'portal said the old rent stood for three weeks, so it may be crossed out');
});

test('a window that has not opened is not a price', () => {
  assert.equal(PromotionService.of(answer({ state: 'scheduled' })), null,
    '§6: one price at a time, and tomorrow\'s is not today\'s');
  assert.equal(PromotionService.of(answer({ state: 'none' })), null);
  assert.equal(PromotionService.of(answer({ state: 'ended' })), null);
  assert.equal(PromotionService.of(null), null, 'and an absent answer is the same absence');
});

test('a live window with no figure is a portal that refused the floor, not a rent of zero', () => {
  // `advertised: null` while `state` is live is §3's own answer: a discount that would cut below the
  // landlord\'s minimum is not advertised at all. Trusting `state` alone would print R0.
  assert.equal(PromotionService.of(answer({ price: { price: null, off: null, label: '' } })), null);
  assert.equal(PromotionService.of(answer({ price: null })), null);
  assert.equal(PromotionService.of(answer({ price: { price: 0, off: 6500 } })), null);
  assert.equal(PromotionService.of(answer({ price: { price: 'abc' } })), null);
});

test('the struck-through figure needs portal\'s licence and needs to be an old price', () => {
  assert.equal(PromotionService.of(answer({ strike: { show: false, was: 6500 } })).was, null,
    'no seven days of history, no `<s>`: §5\'s honesty rule is upstream and this side obeys it');
  assert.equal(PromotionService.of(answer({ strike: { show: true, was: null } })).was, null);
  assert.equal(PromotionService.of(answer({ strike: { show: true, was: 6000 } })).was, null,
    'a "was" that is not more expensive than the new figure would be a second price, not a saving');
  assert.equal(PromotionService.of(answer({ strike: null })).was, null,
    'and a strike that did not arrive at all is the same refusal');
});

test('an absent `off` stays absent instead of becoming a zero saving', () => {
  // `Number(null)` is 0. Read that way, `Listing.promoSaving` would print nothing beside a discount that
  // does have a figure to print — the asking rent minus the advertised one.
  const found = PromotionService.of(answer({ price: { price: 6000, off: null, label: 'Special' } }));
  assert.equal(found.off, null);
  assert.equal(PromotionService.of(answer({ price: { price: 6000, off: '350.00' } })).off, 350,
    'a numeric string from pg is still the amount it says');
});

test('the label comes from the window and the sentence never gets longer than a chip', () => {
  assert.equal(PromotionService.of(answer({ promotion: { label: '' } })).label, 'Move-in special',
    'the price block carries the same label, so either one will do');
  const long = PromotionService.of(answer({ promotion: { label: 'x'.repeat(120) } }));
  assert.equal(long.label.length, 60, 'a landlord can type anything; a card cannot be that wide');
  assert.equal(PromotionService.of(ANSWER).starts_on, '2026-10-01',
    'dates stay `YYYY-MM-DD` strings — a JSON Date would read a day early in this market');
});

test('portal\'s explanation is not part of the seeker\'s price', () => {
  const found = PromotionService.of(ANSWER);
  assert.equal(Object.prototype.hasOwnProperty.call(found, 'reason'), false);
  assert.equal(JSON.stringify(found).includes('stood as the rent'), false,
    'that sentence names the floor the landlord keeps private (§2)');
});

// ============================================================ attach(): who is asked, and what a failure costs

test('the rollout is asked before the peer is', async () => {
  const portal = new StubPortal({ batch: batchMap({ 7: {}, 8: {} }) });
  const rows = [listingRow(), listingRow({ id: 8, landlord_id: 3 }),
    listingRow({ id: 9, landlord_id: 44 }), listingRow({ id: 10, isFixture: true })];
  await service({ portal }).attach(rows);

  assert.equal(portal.calls.length, 1, 'a page of cards is one round trip');
  assert.equal(portal.asked(0), '7,8', 'and only the units inside the build are on the list');
  assert.equal(rows[0].advertised.price, 6000);
  assert.equal(rows[1].advertised.price, 6000);
  assert.equal(rows[2].advertised, null, 'a landlord outside the build gets neither a bid nor a banner');
  assert.equal(rows[3].advertised, null, 'and a demo row has no landlord to answer for it');
});

test('a page whose every landlord is outside the build costs no call at all', async () => {
  const portal = new StubPortal();
  const rows = [listingRow({ landlord_id: 44 }), listingRow({ id: 8, landlord_id: 45 })];
  await service({ portal }).attach(rows);
  assert.deepEqual(portal.calls, []);
  assert.equal(rows[0].advertised, null);
});

test('absence in the batch answer is absence, not a discount of zero', async () => {
  const portal = new StubPortal({ batch: batchMap({ 8: {} }) });
  const rows = [listingRow(), listingRow({ id: 8, landlord_id: 3 })];
  await service({ portal }).attach(rows);
  assert.equal(rows[0].advertised, null, 'portal does not list a unit with nothing in force');
  assert.equal(rows[1].advertised.price, 6000);
});

test('a portal that is down costs a seeker a discount and not a page', async () => {
  const cases = {
    'answers null': new StubPortal({ batch: null }),
    'answers the wrong shape': new StubPortal({ batch: { 7: answer({}) } }),
    'throws': new StubPortal({ boom: 'batch' }),
  };
  for (const [name, portal] of Object.entries(cases)) {
    const rows = [listingRow()];
    await service({ portal }).attach(rows);
    assert.equal(rows[0].advertised, null, `${name}: the asking rent stays`);
    assert.equal(rows[0].price, 'R6 500', `${name}: and the card still has a price to print`);
  }
});

test('a single read is the same service on the pages that hold one listing', async () => {
  const portal = new StubPortal({ single: ANSWER });
  const listing = await service({ portal }).attachOne(listingRow());
  assert.deepEqual(portal.calls, [{ kind: 'single', ids: [7] }]);
  assert.equal(listing.price, 'R6 000');

  const outside = await service({ portal }).attachOne(listingRow({ landlord_id: 44 }));
  assert.equal(portal.calls.length, 1, 'and the rollout gate is in front of the single read too');
  assert.equal(outside.advertised, null);

  assert.equal(await service({ portal }).attachOne(null), null, 'a missing listing is not a crash');
});

test('a service with no portal and no logger still leaves the price alone', async () => {
  const bare = service({ portal: null });
  const rows = [listingRow()];
  await bare.attach(rows);
  await bare.attachOne(rows[0]);
  assert.equal(rows[0].price, 'R6 500');

  const throwing = new StubPortal({ boom: 'single' });
  const lines = [];
  const watched = service({
    portal: throwing,
    logger: { child: () => ({ warn: (msg, meta) => lines.push([msg, meta.which]) }) },
  });
  await watched.attachOne(listingRow());
  assert.deepEqual(lines, [['advertised price not read', 'single']],
    'the failure is quiet on the page and not quiet in the log');
});

test('attach is safe on the shapes a controller can hand it', async () => {
  const portal = new StubPortal({ batch: batchMap({ 7: {} }) });
  const s = service({ portal });
  assert.deepEqual(await s.attach([]), [], 'an empty deck asks nothing');
  assert.deepEqual(await s.attach(undefined), [], 'and a controller with no page is the same empty deck');
  assert.equal(portal.calls.length, 0);
});

// ============================================================ Listing: one seam, every surface

test('the model is where §6\'s one price is decided, not in a view', () => {
  const plain = listingRow();
  assert.equal(plain.isDiscounted, false);
  assert.equal(plain.price, 'R6 500');
  assert.equal(plain.shownRentZar, 6500);
  assert.equal(plain.wasPrice, '');
  assert.equal(plain.promoLabel, '');
  assert.equal(plain.promoSaving, '');
  assert.equal(plain.promoWindow, '');
  assert.equal(plain.priceLabel, 'R6 500 p.m.');

  const promo = listingRow({ advertised: PromotionService.of(ANSWER) });
  assert.equal(promo.isDiscounted, true);
  assert.equal(promo.price, 'R6 000');
  assert.equal(promo.shownRentZar, 6000);
  assert.equal(promo.priceLabel, 'R6 000 p.m.', 'so a share sheet and a card cannot disagree');
  assert.equal(promo.wasPrice, 'R6 500');
  assert.equal(promo.promoLabel, 'Move-in special');
  assert.equal(promo.promoSaving, 'R500');
  assert.equal(promo.promoWindow, 'ends 31 Oct');
});

test('a discount that is not below the asking rent is not a discount', () => {
  const equal = listingRow({ advertised: PromotionService.of(answer({ price: { price: 6500, off: 0 } })) });
  assert.equal(equal.isDiscounted, false);
  assert.equal(equal.price, 'R6 500', 'one price, and it is the rent');
  assert.equal(equal.wasPrice, '', 'and a figure equal to it would be two prices on one card');
});

test('the saving is worked out when portal did not send one', () => {
  const computed = listingRow({ advertised: PromotionService.of(answer({ price: { price: 6000, off: null } })) });
  assert.equal(computed.promoSaving, 'R500');
  const floored = listingRow({ advertised: PromotionService.of(answer({ price: { price: 6000.5, off: null } })) });
  assert.equal(floored.promoSaving, 'R499.50', 'and the amount is not rounded away');
});

test('an open-ended window says nothing rather than inventing a closing day', () => {
  const open = listingRow({ advertised: PromotionService.of(answer({ promotion: { ends_on: '' } })) });
  assert.equal(open.promoWindow, '');
  const junk = listingRow({ advertised: PromotionService.of(answer({ promotion: { ends_on: 'Oct 31' } })) });
  assert.equal(junk.promoWindow, '', 'a date read from the string, so a wrong shape says nothing');
  const leap = listingRow({ advertised: PromotionService.of(answer({ promotion: { ends_on: '2027-01-05' } })) });
  assert.equal(leap.promoWindow, 'ends 5 Jan', 'no month shifted by a UTC day, which is what this reads like');
});

test('the model refuses a half-answer it was handed', () => {
  assert.equal(listingRow({ advertised: 'yes' }).advertised, null);
  assert.equal(listingRow({ advertised: { price: 0 } }).advertised, null);
  assert.equal(listingRow({ advertised: { price: 'x' } }).advertised, null);
  const shaped = listingRow({ advertised: { price: 6000, was: 6000, off: undefined } });
  assert.equal(shaped.advertised.was, null, 'a `was` that is not above the price is not a former price');
  assert.equal(shaped.advertised.off, null);
  assert.equal(shaped.advertised.label, '');
});

test('the JSON keeps the column and the window apart', () => {
  const body = listingRow({ advertised: PromotionService.of(ANSWER) }).toJSON();
  assert.equal(body.rent_zar, 6500, '§3: a discount never re-prices the unit, so `rent_zar` does not move');
  assert.equal(body.shown_rent_zar, 6000);
  assert.equal(body.advertised.price, 6000);
  assert.equal(body.advertised.was, 6500);
  const plain = listingRow().toJSON();
  assert.equal(plain.shown_rent_zar, 6500);
  assert.equal(plain.advertised, null);
});

// ============================================================ the surfaces a seeker reads a price on

const card = (locals) => render('partials/listing-card', locals);
const urls = new UrlBuilder({ config: new Config({}, __dirname) });
const cardLocals = (listing, over = {}) => ({
  ...Template.locals({ user: SEEKER }), urls, listing, canSave: true, ...over,
});

/** The apply page and the offer page are both rendered straight, so both need their form\'s locals. */
const VALUES = {
  rent_zar: '', deposit_zar: '', lease_months: '', move_in_date: '',
  occupants: '', employment: '', monthly_income: '', message: '',
};
const FACE = {
  can_offer: true, agreed: false, mode: 'both', asking_zar: 6500, period: 'month',
  min_lease_months: 12, max_rounds: 3, turn_hours: 24, collect_hours: 0,
  suggested: { low: 5200, high: 6500 }, open: { count: 2, cap: 5 },
};
const GATE = { available: true, ready: true, percent: 100, missing: [], missingLabels: [], defaults: null };

test('a Find card shows the advertised figure, and the old rent only with its licence', async () => {
  const html = await card(cardLocals(listingRow({ advertised: PromotionService.of(ANSWER) })));
  assert.match(html, /<span class="cf-price">R6 000 <small>p\.m\.<\/small>/);
  assert.match(html, /<small class="cf-price-was">was <s>R6 500<\/s><\/small>/);
  assert.match(html, /<div class="cf-promo"><span class="cf-promo-label">Move-in special<\/span>/);
  assert.match(html, /<span class="cf-promo-when">ends 31 Oct<\/span>/);
  assert.equal(html.includes('stood as the rent'), false, 'portal\'s reasoning is not a card\'s copy');

  assert.match(html, /data-price="R6 000 p\.m\."/i,
    'the sheet on the card quotes the figure the card printed (§6)');
});

test('no licence, no struck-through price — even when a figure came with it', async () => {
  const html = await card(cardLocals(
    listingRow({ advertised: PromotionService.of(answer({ strike: { show: false, was: 6500 } })) })
  ));
  assert.match(html, /R6 000/);
  assert.equal(html.includes('<s>'), false, '§5: only if it was genuinely charged before');
  assert.equal(html.includes('was '), false);
});

test('an undiscounted card is the page it always was', async () => {
  const html = await card(cardLocals(listingRow()));
  assert.match(html, /<span class="cf-price">R6 500 <small>p\.m\.<\/small><\/span>/);
  assert.equal(html.includes('cf-promo'), false, 'no banner, no `was`, one figure');
  assert.equal(html.includes('<s>'), false);
});

test('the home feed\'s post card prints the same single figure', async () => {
  const html = await render('partials/feed-post',
    cardLocals(listingRow({ advertised: PromotionService.of(ANSWER) })));
  assert.match(html, /<span class="cf-post-price-num">R6 000<\/span>/);
  assert.match(html, /per month · was <s>R6 500<\/s>/);
  const plain = await render('partials/feed-post', cardLocals(listingRow()));
  assert.match(plain, /<span class="cf-post-price-num">R6 500<\/span>/);
  assert.equal(plain.includes('<s>'), false);
});

test('the apply page says the window closes, beside the rent being committed to', async () => {
  const html = await render('apply', {
    listing: listingRow({ advertised: PromotionService.of(ANSWER) }),
    applyGate: null, loginUrl: '/login',
  });
  assert.match(html, /<dt>Monthly rent<\/dt><dd>R6 000<\/dd>/);
  assert.match(html, /<dt>Move-in special<\/dt>/);
  assert.match(html, /R500 off · ends 31 Oct/);
  assert.equal(html.includes('/*'), false, 'a comment written for the repository must not be page copy');
  assert.equal(html.includes('this month'), false, 'the day the window ends is the only promise to make');
});

test('the offer page separates its own negotiation from somebody else\'s discount', async () => {
  const listing = listingRow({ advertised: PromotionService.of(ANSWER) });
  const html = await render('offer', {
    listing, face: FACE, myApplication: null, applyGate: GATE, values: VALUES, loginUrl: '/login',
  });
  assert.match(html, /<dt>Asking rent<\/dt><dd>R6 500<\/dd>/);
  assert.match(html, /<dt>Discounted rent \(ends 31 Oct\)<\/dt><dd>R6 000<\/dd>/);
  assert.match(html, /This place is on Move-in special, ends 31 Oct/, 'and says which of the two it is on');
  assert.match(html, /it is not reduced again by the discount/,
    'otherwise a seeker types 6000 expecting 5500 back');
  assert.match(html, /Apply at R6 000/, 'the no-negotiation door quotes the figure on this page');
  assert.match(html, /the discounted rent, while its window runs/);
});

test('an offer page on an undiscounted unit says nothing about a discount', async () => {
  const html = await render('offer', {
    listing: listingRow(), face: FACE, myApplication: null, applyGate: GATE, values: VALUES,
    loginUrl: '/login',
  });
  assert.equal(html.includes('Discounted rent'), false);
  assert.equal(html.includes('This place is on'), false);
  assert.match(html, /Apply at R6 500/);
});

// ============================================================ the controllers ask, on every page

/**
 * The real controllers over stub services, the same stack `demand-capture.test.js` uses: `Config`,
 * `UrlBuilder`, `RequestLocals` and `Template` are production objects, because a wiring mistake is only
 * visible in what a rendered page ends up printing.
 */
function stack(over = {}) {
  const config = new Config(over.config || HYBRID, __dirname);
  const localUrls = new UrlBuilder({ config });
  const flashes = new FlashStore();
  const locals = new RequestLocals({ config, urls: localUrls, flashes });
  const listing = over.listing || listingRow();
  const items = over.items || [listing];
  const similar = over.similar || [];
  const deck = () => ({
    items,
    pagination: new Pagination({ total: items.length, page: 1 }),
    rents: { min: null, max: null },
    fixtures: null,
  });
  const listings = {
    async findViewable() { return { listing, fixtures: null }; },
    async similar() { return similar; },
    async feed() { return deck(); },
    async paginate() { return deck(); },
    async cities() { return []; },
    async typeCounts() { return []; },
    async rentBounds() { return null; },
  };
  const applications = {
    async forListing() { return null; },
    async attachStatuses(xs) { return xs; },
    async gateFor() {
      return { available: true, ready: true, percent: 100, missing: [], missingLabels: [], defaults: null };
    },
    async listForUser() { return []; },
  };
  const offers = {
    allowedFor: () => true,
    async offerFace() {
      return {
        can_offer: true, agreed: false, mode: 'both', asking_zar: 6500, period: 'month',
        min_lease_months: 12, max_rounds: 3, turn_hours: 24, collect_hours: 0,
        suggested: { low: 5200, high: 6500 }, open: { count: 0, cap: 5 }, message: '',
      };
    },
  };
  const buildRes = () => {
    const out = {
      locals: {}, status: 200, sent: null, jsonBody: null, redirect: null,
      status(code) { out.status = code; return out; },
      type() { return out; },
      send(html) { out.sent = html; return out; },
      json(body) { out.jsonBody = body; return out; },
      redirect(code, url) {
        if (typeof code === 'string') { out.redirect = { status: 302, url: code }; return out; }
        out.redirect = { status: code, url };
        return out;
      },
    };
    return out;
  };
  const req = (opts = {}) => {
    const r = {
      params: { id: String(opts.listingId || listing.id) },
      query: opts.query || {},
      body: opts.body || {},
      user: 'user' in opts ? opts.user : SEEKER,
      path: opts.path || '/listing/7',
      originalUrl: opts.originalUrl || '/listing/7',
      headers: opts.headers || {},
      cookies: {},
      tokenHash: 'token-hash',
    };
    r.res = buildRes();
    locals.middleware()(r, r.res, () => {});
    return r;
  };

  const promotionService = over.promotions || null;
  const deps = {
    template, config, urls: localUrls,
    listingService: listings, applicationService: applications,
    conversationService: {}, offerService: offers, nearbyCache: null,
    taxonomyService: { async decorate() { return undefined; } },
    issueService: { async available() { return { tenancies: [], categories: [], providerOk: true }; } },
    demandService: null,
    promotionService,
  };
  return {
    config, listing, items, req, template,
    controller: new ListingController(deps),
    home: new HomeController(deps),
    search: new SearchController(deps),
    api: new ApiListingController(deps),
  };
}

test('the listing page asks once for itself and its similar cards together', async () => {
  const portal = new StubPortal({ batch: batchMap({ 7: {}, 12: {} }) });
  const h = stack({
    promotions: service({ portal }),
    listing: listingRow(),
    similar: [listingRow({ id: 12, title: 'Room in Observatory' })],
  });
  const req = h.req();
  const page = await h.controller.index(req, req.res);

  assert.equal(portal.calls.length, 1, 'the price block and the card under it come from one answer');
  assert.equal(portal.asked(0), '7,12');
  assert.match(page, /<p class="cf-price-lg">R6 000 <span>per month<\/span>/);
  assert.match(page, /<span class="cf-price-was">was <s>R6 500<\/s><\/span>/);
  assert.match(page, /<p class="cf-promo-line"><span class="cf-promo">/);
  assert.match(page, /Room in Observatory.*R6 000/s, 'and the similar card is the same price, on the same day');
  assert.match(page, /Deposit R6 500/, 'a discount discounts the rent, not the deposit');
});

test('the price card prints the asking rent alone when nothing is in force', async () => {
  const h = stack({ promotions: service({ portal: new StubPortal({ batch: batchMap({}) }) }) });
  const req = h.req();
  const page = await h.controller.index(req, req.res);
  assert.match(page, /<p class="cf-price-lg">R6 500 <span>per month<\/span><\/p>/);
  assert.equal(page.includes('cf-price-was'), false);
  assert.equal(page.includes('cf-promo'), false);
});

test('a portal that fails leaves every page standing on its asking rent', async () => {
  const h = stack({ promotions: service({ portal: new StubPortal({ boom: 'batch' }) }) });
  const req = h.req();
  const page = await h.controller.index(req, req.res);
  assert.match(page, /Bright flat in Woodstock/);
  assert.match(page, /R6 500/);
  assert.equal(page.includes('cf-promo'), false, 'a discount that could not be read is not guessed at');
});

test('home, search and the API all ask before they render or serialise', async () => {
  const portal = new StubPortal({ batch: batchMap({ 7: {} }) });
  const promotions = service({ portal });
  const h = stack({ promotions });

  const homeReq = h.req({ path: '/', originalUrl: '/' });
  const homeHtml = await h.home.index(homeReq, homeReq.res);
  assert.match(homeHtml, /R6 000/);

  const searchReq = h.req({ path: '/search', originalUrl: '/search?city=Cape%20Town' });
  const searchHtml = await h.search.results(searchReq, searchReq.res, { city: 'Cape Town' });
  assert.match(searchHtml, /R6 000/);

  const apiReq = h.req({ path: '/api/listings', originalUrl: '/api/listings' });
  await h.api.index(apiReq, apiReq.res);
  assert.equal(apiReq.res.jsonBody.listings[0].shown_rent_zar, 6000,
    'the phone and the browser read one answer, so they cannot show two figures');
  assert.equal(portal.calls.length, 3, 'one batch per page, and no per-card question');
});

test('the API detail page answers with its own single read', async () => {
  const portal = new StubPortal({ single: ANSWER });
  const h = stack({ promotions: service({ portal }) });
  const req = h.req({ path: '/api/listings/7', originalUrl: '/api/listings/7' });
  await h.api.show(req, req.res);
  assert.deepEqual(portal.calls, [{ kind: 'single', ids: [7] }]);
  assert.equal(req.res.jsonBody.listing.shown_rent_zar, 6000);
  assert.equal(req.res.jsonBody.listing.rent_zar, 6500);
});

test('a controller built without the service still draws a price', async () => {
  const h = stack({ promotions: null });
  const req = h.req();
  const page = await h.controller.index(req, req.res);
  assert.match(page, /<p class="cf-price-lg">R6 500/);
  assert.equal(page.includes('cf-promo'), false, 'which is a true price, not a broken page (§9\'s rule)');
});

// ============================================================ §6's price, frozen into the application

/**
 * The other half of a discounted card, and the half that decides whether §3's discount was real.
 *
 * A page that advertises R6 000 has to file an application that *says* R6 000: the landlord reads that
 * row, the acceptance letter quotes it, and portal raises the lease from it. If the row instead carries
 * the listing's rent — which is what it did before these columns existed, because `quoted_rent_zar` was
 * only ever written by the offer flow — the seeker is billed a figure they never saw, which is the
 * dispute §6 was written to prevent.
 *
 * Three things are pinned here that no display test can catch:
 *
 *   - the number is taken at the instant the row is written, not read back later (`price_locked_at`
 *     follows the quote in the same statement, and the timestamp is the insert's own rather than a clock
 *     the application server is guessing at);
 *   - the source travels with it, because a figure below the asking rent labelled 'listed' reads as a
 *     data error and the landlord would answer it by re-checking the listing;
 *   - a unit with no rent recorded quotes nothing at all. `null` is the truth about a POA listing, where
 *     a frozen zero is a promise to charge nobody anything.
 */
const FORM = {
  message: 'I work two streets away and would like the place from the first of December.',
  move_in_date: '2026-12-01',
  occupants: 2,
  employment: 'Contracted',
  monthly_income: '18000',
};

/**
 * The real `ApplicationService` over counting stubs, with the real gated `PromotionService` in its
 * price seat. Everything else is the same shape `fixtures.test.js` uses: the gate answers ready, account
 * hands back a token, and the repository records what it was asked to write instead of writing it.
 */
function applyStack(over = {}) {
  const listing = over.listing || listingRow();
  const inserts = [];
  const events = [];
  const portal = over.portal === undefined ? new StubPortal(over.stub || {}) : over.portal;
  const promotions = 'promotions' in over
    ? over.promotions
    : service({ portal: portal || new StubPortal() });

  const applicationService = new ApplicationService({
    applicationRepo: {
      async insertIfAbsent(row) { inserts.push(row); return { id: 12, status: 'pending', ...row }; },
      async findForListingAndApplicant() { return null; },
      async listForUser() { return over.rows || []; },
    },
    listingService: { async findViewable() { return { listing, fixtures: null }; } },
    eventRepo: { async record(type, actor, payload) { events.push({ type, payload }); return { id: 1 }; } },
    profileService: {
      async gate() {
        return { available: true, ready: true, percent: 100, missing: [], missingLabels: [], defaults: null };
      },
      async share() { return 'disclosure-token'; },
    },
    notify: null,
    logger: null,
    config: new Config(over.config || HYBRID, __dirname),
    promotionService: promotions,
  });

  const apply = () => applicationService.apply({
    listingId: listing.id, user: { id: 7, fullName: 'Thandi Nkosi' }, body: FORM,
  });
  return { listing, portal, inserts, events, service: applicationService, apply };
}

const USER_ROW = (over = {}) => ({
  id: 41, listing_id: 7, applicant_id: 7, status: 'pending',
  message: 'I work two streets away.', move_in_date: '2026-12-01', occupants: 2,
  monthly_income: '18000.00', employment: 'Contracted', created_at: '2026-10-14T09:00:00Z',
  ...over,
});

test('a discounted Apply freezes the figure the seeker was shown', async () => {
  const portal = new StubPortal({ single: ANSWER });
  const h = applyStack({ portal });
  const { application } = await h.apply();

  assert.deepEqual(portal.calls, [{ kind: 'single', ids: [7] }],
    'the apply path asks portal for the listing it is about to file against');
  assert.equal(h.inserts.length, 1);
  assert.equal(h.inserts[0].quotedRentZar, 6000, 'the rent on the screen, not the rent on the unit');
  assert.equal(h.inserts[0].priceSource, 'promotion', 'so the landlord knows why it is below the asking price');
  assert.equal(application.quotedRentZar, 6000);
  assert.equal(application.appliedRent, 'R6 000');
  assert.equal(application.priceSourceLabel, 'a discount that was running when you applied');
});

test('the number is taken before the row exists, not read back after it', async () => {
  const order = [];
  const h = applyStack({
    portal: {
      async promotion() { order.push('ask'); return ANSWER; },
      async promotions() { order.push('batch'); return new Map(); },
    },
  });
  await h.apply();
  assert.deepEqual(order, ['ask'], 'the question is asked, and then the row is written');
  assert.equal(h.inserts.length, 1);
  // The service writes `price_locked_at` nowhere: `now()` in the statement is the only clock in the room,
  // so a frozen price cannot be stamped with the application server's idea of the time.
  assert.equal('priceLockedAt' in h.inserts[0], false);
});

test('an undiscounted Apply quotes the asking rent and calls it listed', async () => {
  const h = applyStack();
  const { application } = await h.apply();
  assert.equal(h.inserts[0].quotedRentZar, 6500);
  assert.equal(h.inserts[0].priceSource, 'listed');
  assert.equal(application.appliedRent, 'R6 500');
});

test('a listing whose landlord is outside the build is quoted as if there were no brief', async () => {
  // §10's rollout: no banner is drawn for this unit, so no banner is filed against it either. Asking for
  // a discount that the page was never allowed to show would freeze a price nobody saw.
  const portal = new StubPortal({ single: ANSWER });
  const h = applyStack({ listing: listingRow({ landlord_id: 41 }), portal });
  await h.apply();
  assert.equal(portal.calls.length, 0, 'the gate is asked before the peer, on this path too');
  assert.equal(h.inserts[0].quotedRentZar, 6500);
  assert.equal(h.inserts[0].priceSource, 'listed');
});

test('a service built without the price seat still files a true price', async () => {
  const h = applyStack({ promotions: null });
  await h.apply();
  assert.equal(h.inserts[0].quotedRentZar, 6500);
  assert.equal(h.inserts[0].priceSource, 'listed');
});

test('a POA unit quotes nothing, and freezes nothing', async () => {
  const h = applyStack({ listing: listingRow({ rent_zar: null }) });
  const { application } = await h.apply();
  assert.equal(h.inserts[0].quotedRentZar, null, 'the listing has no rent to advertise and none to charge');
  assert.equal(application.appliedRentZar, null);
  assert.equal(application.appliedRentLabel, '', 'and a view prints an empty box rather than R0');
});

test('a fixture never asks portal and never writes a price row', async () => {
  const portal = new StubPortal({ single: ANSWER });
  const h = applyStack({ listing: listingRow({ id: 9001, isFixture: true }), portal });
  const { application } = await h.apply();
  assert.equal(portal.calls.length, 0);
  assert.equal(h.inserts.length, 0);
  assert.equal(application.priceSource, 'listed', 'the demo row has no window behind it');
  assert.equal(application.quotedRentZar, 6500, 'and the rent it carries is the only price anybody saw on it');
});

// ============================================================ the repository's side of the freeze

/** `db.one` recorded instead of run, so the statement and its parameters are what is under test. */
function repoStub() {
  const seen = [];
  const repo = new ApplicationRepository({
    db: { async one(sql, params) { seen.push({ sql, params }); return { id: 1 }; } },
  });
  return { repo, seen };
}

test('one statement writes the quote, the source and the lock together', async () => {
  const { repo, seen } = repoStub();
  await repo.insertIfAbsent({
    listingId: 7, applicantId: 3, message: 'Hello', moveInDate: '2026-12-01', occupants: 2,
    monthlyIncome: 18000, employment: 'Contracted', disclosureToken: 'tok',
    quotedRentZar: 6000, priceSource: 'promotion',
  });
  const { sql, params } = seen[0];
  assert.deepEqual(params.slice(8), [6000, 'promotion']);
  assert.match(sql, /CASE WHEN \$9::numeric IS NULL THEN NULL ELSE now\(\) END/,
    'a locked price is the insert\'s own timestamp, and no lock exists without a price');
  assert.ok(sql.includes('quoted_rent_zar, agreed_rent_zar, price_source, price_locked_at'),
    'and the read-back carries the same four columns, so the row that comes home says what it froze');
});

test('an unknown source word never reaches the CHECK', async () => {
  const { repo, seen } = repoStub();
  await repo.insertIfAbsent({
    listingId: 7, applicantId: 3, message: '', moveInDate: null, occupants: 1,
    monthlyIncome: null, employment: '', quotedRentZar: 6000, priceSource: 'nonsense',
  });
  assert.equal(seen[0].params[9], 'listed', 'the column answers a word, and a browser cannot pick the word');
  assert.equal(ApplicationRepository.PRICE_SOURCES.has('nonsense'), false);
});

test('a null quote is sent as null, not as zero', async () => {
  const { repo, seen } = repoStub();
  await repo.insertIfAbsent({
    listingId: 7, applicantId: 3, message: '', moveInDate: null, occupants: 1,
    monthlyIncome: null, employment: '',
  });
  assert.equal(seen[0].params[8], null, 'the defaults are the pre-§6 shape, which is a POA row');
  assert.equal(seen[0].params[9], 'listed');
});

// ============================================================ the row read back, on the seeker's pages

test('a row keeps its own figure after the listing moves', () => {
  const app = Application.fromRow(
    USER_ROW({ quoted_rent_zar: '6000.00', price_source: 'promotion', agreed_rent_zar: null }),
    { listing: listingRow() },
  );
  assert.equal(app.quotedRentZar, 6000);
  assert.equal(app.appliedRentZar, 6000, 'the unit says R6 500 today, and that is not this row\'s number');
  assert.equal(app.appliedRentLabel, 'R6 000 p.m.');
  assert.equal(app.priceStillStanding, false);
});

test('an agreed number outranks a quote, and a quote outranks today\'s rent', () => {
  const agreed = Application.fromRow(
    USER_ROW({ quoted_rent_zar: '6000.00', agreed_rent_zar: '5800.00', price_source: 'offer' }),
    { listing: listingRow() },
  );
  assert.equal(agreed.appliedRentZar, 5800);
  assert.equal(agreed.priceSourceLabel, 'a number you and the accommodation provider agreed');

  const old = Application.fromRow(USER_ROW(), { listing: listingRow() });
  assert.equal(old.quotedRentZar, null);
  assert.equal(old.appliedRentZar, 6500, 'a row from before the columns falls back rather than asserting');
  assert.equal(old.priceSource, 'listed');
  assert.equal(old.priceStillStanding, true, 'and the fallback agrees with the listing, so nothing is claimed');
});

test('a window that is still running reads as the same price twice', () => {
  const app = Application.fromRow(USER_ROW({ quoted_rent_zar: '6000.00', price_source: 'promotion' }),
    { listing: listingRow({ advertised: PromotionService.of(ANSWER) }) });
  assert.equal(app.appliedRentZar, 6000);
  assert.equal(app.listing.shownRentZar, 6000);
  assert.equal(app.priceStillStanding, true, 'so the tracker does not add a sentence about a change');
});

test('a source word the schema does not know reads as listed', () => {
  const app = Application.fromRow(USER_ROW({ price_source: 'mystery' }), { listing: listingRow() });
  assert.equal(app.priceSource, 'listed');
  assert.equal(app.toJSON().price_source, 'listed');
});

test('the JSON carries the frozen figure and its source', () => {
  const body = Application.fromRow(
    USER_ROW({ quoted_rent_zar: '6000.00', price_source: 'promotion' }), { listing: listingRow() },
  ).toJSON();
  assert.equal(body.quoted_rent_zar, 6000);
  assert.equal(body.price_source, 'promotion');
  assert.equal(body.applied_rent_zar, 6000);
  assert.equal(body.listing.rent_zar, 6500, 'and today\'s asking rent stays a separate answer');
});

// ============================================================ the pages that name the frozen figure

test('the tracker says what was applied at when the place has moved', async () => {
  const app = Application.fromRow(USER_ROW({ quoted_rent_zar: '6000.00', price_source: 'promotion' }),
    { listing: listingRow() });
  const html = await render('applications', { urls, user: SEEKER, applications: [app] });
  assert.match(html, /<strong>R6 000 p\.m\.<\/strong>/);
  assert.match(html, /applied at a discount that was running when you applied; this place shows R6 500 p\.m\. now/);
});

test('the tracker stays quiet while the price it quoted is still the price', async () => {
  const app = Application.fromRow(USER_ROW({ quoted_rent_zar: '6000.00', price_source: 'promotion' }),
    { listing: listingRow({ advertised: PromotionService.of(ANSWER) }) });
  const html = await render('applications', { urls, user: SEEKER, applications: [app] });
  assert.match(html, /<strong>R6 000 p\.m\.<\/strong>\s*<\/div>/, 'one figure, no second price on the row (§6)');
  assert.equal(html.includes('this place shows'), false);
});

test('a row from before the columns quotes the unit and explains nothing', async () => {
  const app = Application.fromRow(USER_ROW(), { listing: listingRow() });
  const html = await render('applications', { urls, user: SEEKER, applications: [app] });
  assert.match(html, /<strong>R6 500 p\.m\.<\/strong>/);
  assert.equal(html.includes('applied at'), false, 'there was no quote of its own to name');
});

test('the success page prints the rent the seeker committed to', async () => {
  const app = Application.fromRow(USER_ROW({ quoted_rent_zar: '6000.00', price_source: 'promotion' }),
    { listing: listingRow({ advertised: PromotionService.of(ANSWER) }) });
  const html = await render('apply-success', { application: app, justApplied: true });
  assert.match(html, /<div><dt>Rent applied at<\/dt><dd>R6 000 p\.m\. <span class="muted">/);
  assert.match(html, /\(a discount that was running when you applied\)/);
});

// ============================================================ today's price, read for the rows that name it

test('the tracker asks once for every listing it names', async () => {
  const portal = new StubPortal({ batch: batchMap({ 7: {} }) });
  const h = applyStack({
    portal,
    rows: [
      USER_ROW({ id: 41, listing_id: 7, listing_title: 'Bright flat in Woodstock', listing_city: 'Cape Town',
        listing_rent: '6500.00', listing_period: 'month', listing_status: 'live', listing_landlord_id: 3 }),
    ],
  });
  const apps = await h.service.listForUser(7);
  assert.equal(portal.asked(0), '7');
  assert.equal(apps[0].listing.advertised.price, 6000, 'the sentence about today needs today\'s answer');
  assert.equal(apps[0].appliedRentZar, 6500, 'and it does not move the figure the row was filed at');
  assert.equal(apps[0].priceStillStanding, false);
});

test('a tracker built without the price seat lists applications and asks nothing', async () => {
  const h = applyStack({
    promotions: null,
    rows: [USER_ROW({ listing_title: 'Bright flat in Woodstock', listing_city: 'Cape Town',
      listing_rent: '6500.00', listing_period: 'month', listing_status: 'live', listing_landlord_id: 3 })],
  });
  const apps = await h.service.listForUser(7);
  assert.equal(apps.length, 1);
  assert.equal(apps[0].listing.advertised, null);
  assert.match(apps[0].appliedRentLabel, /^R6 500/, 'the frozen figure is what the seeker came to check');
});
