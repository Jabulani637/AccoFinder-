'use strict';

/**
 * Brief §3's pricing tiers, as the pricing screen meets them.
 *
 * Before this pass `pricing_tier` was a column a landlord chose and nothing read. Three things had
 * to become true for the choice to mean anything, and each is a test below:
 *
 * - Premium's condition is enforced **as a refusal that writes nothing** ("needs a verified landlord
 *   and good photos"), not as a badge that quietly means less.
 * - The tier's floor and cap land on a blank **only when the form asks** (`tier_defaults`), so an
 *   ordinary save cannot find the platform having priced somebody's room behind their back, and a
 *   staff `PUT` of one column cannot get a second column written.
 * - A number the tier filled is **named back** — `tier_applied` — because the landlord has to be
 *   able to see what changed in a box they left empty.
 *
 * Same convention as `negotiation-flow.test.js`: no Postgres, no HTTP. The fake `listingService`
 * records the body that reached the save, which is the one place the tier's effect is observable
 * without a database — and it is a real `ListingService` behind it in production, whose §edits rule,
 * amenity handling and transaction the pricing screen inherits by going through it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { NegotiationService } = require('../src/services/NegotiationService');
const { NegotiationController } = require('../src/controllers/NegotiationController');
const { PricingTier } = require('../src/models/PricingTier');
const { App } = require('../src/core/App');
const { Logger } = require('../src/core/Logger');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');

const REAL_LOG = { info: Logger.info, warn: Logger.warn, debug: Logger.debug };
test.before(() => { Logger.info = () => {}; Logger.warn = () => {}; Logger.debug = () => {}; });
test.after(() => { Object.assign(Logger, REAL_LOG); });

const LANDLORD = 3;

/** Enough of a live row for `savePricing` to carry a section save on. No photos, no floor. */
const LISTING = {
  id: 7, landlord_id: LANDLORD, status: 'live', title: 'Flat 3, Klipfontein Court',
  description: 'Two rooms with own entrance.', address: '12 Klipfontein Rd, Cape Town',
  city: 'Cape Town', lat: -33.92, lng: 18.42, capacity: 2, rooms: 2, bathrooms: 1,
  area_sqm: 48, type_id: 3, approval_letter: null, deposit_zar: 6500, period: 'month',
  rent_zar: 6500, available_from: '2026-11-01', photo_count: 5,
  pricing_mode: 'negotiable', pricing_tier: 'standard',
  price_floor_zar: null, price_cap_zar: null, auto_accept_zar: null, auto_reject_zar: null,
  max_offer_rounds: 3, offer_turn_hours: 24, offer_collect_hours: 0,
};

/**
 * @param {object} seed `listing` patches the row; `hybridOff` puts the landlord outside §9's list.
 */
function world(seed = {}) {
  const listing = { ...LISTING, ...(seed.listing || {}) };
  const log = { saved: null };
  const config = { pricing: { holdingFeeZar: 500 }, hybridPricingFor: () => !seed.hybridOff, urls: {} };
  const listingService = {
    get: async () => ({ ...listing }),
    save: async (landlordId, body, options) => {
      log.saved = { landlordId, body, options };
      return {
        listing: { ...listing, ...body }, errors: {}, warnings: {}, review: null,
        mode: options.mode, requeued: null,
      };
    },
    // §7's price trail, which the pricing screen now prints under its floor box. Twenty days back,
    // because that is comfortably past the seven a struck price needs, and a page built on a rent that
    // arrived this morning would test the wrong sentence.
    rentHistory: async () => ({
      listing: { ...listing },
      history: seed.history === undefined ? [{
        id: '1', rent_zar: listing.rent_zar, from_rent_zar: null, reason: 'listed', note: '',
        valid_from: new Date(Date.now() - 20 * 86400000), valid_until: null,
      }] : seed.history,
    }),
  };
  const svc = new NegotiationService({
    db: { tx: async (fn) => fn(null) },
    negotiations: { listForLandlord: async () => [] },
    applications: {}, events: { record: async () => {} },
    notify: {}, chat: {}, pay: null, identity: {}, config, listingService,
  });
  return { svc, log, listing, config, listingService };
}

const landlord = { id: LANDLORD, role: 'landlord', is_verified: true };
const unverified = { id: LANDLORD, role: 'landlord', is_verified: false };
const staff = { id: 90, role: 'staff' };

// ============================================================ §3's condition on Premium

test('Premium is refused, and nothing is written, when the landlord is not verified', async () => {
  const w = world({ listing: { photo_count: 6 } });
  const out = await w.svc.savePricing(LANDLORD, LISTING.id, { pricing_tier: 'premium' }, { actor: unverified });

  assert.equal(out.listing, null);
  assert.deepEqual(Object.keys(out.errors), ['pricing_tier'], 'one field named, the rest of the form kept');
  assert.match(out.errors.pricing_tier, /verified landlord account/);
  assert.match(out.errors.pricing_tier, /Choose Standard/, 'and the refusal offers the tier that says the same without the claim');
  assert.equal(w.log.saved, null, 'the refusal reached no repository');
});

test('Premium is refused on photographs alone, and the count it names is this unit\u2019s', async () => {
  const w = world({ listing: { photo_count: 2 } });
  const out = await w.svc.savePricing(LANDLORD, LISTING.id, { pricing_tier: 'premium' }, { actor: landlord });

  assert.equal(out.listing, null);
  assert.match(out.errors.pricing_tier, /at least 4 photographs \(this listing has 2\)/);
  assert.equal(w.log.saved, null);

  const enough = world({ listing: { photo_count: 4 } });
  const saved = await enough.svc.savePricing(LANDLORD, LISTING.id, { pricing_tier: 'premium' }, { actor: landlord });
  assert.equal(saved.listing.pricing_tier, 'premium', 'and meeting the condition is how the tier gets claimed');
});

test('the other four tiers ask for nothing, and a save that does not mention the tier is not asked',
  async () => {
    for (const tier of ['standard', 'budget', 'flexible', 'promo']) {
      const w = world({ listing: { photo_count: 0 } });
      // eslint-disable-next-line no-await-in-loop
      const out = await w.svc.savePricing(LANDLORD, LISTING.id, { pricing_tier: tier }, { actor: unverified });
      assert.equal(out.listing.pricing_tier, tier, `${tier} is the landlord\u2019s own choice to make`);
    }

    const w = world({ listing: { pricing_tier: 'premium', photo_count: 0 } });
    const out = await w.svc.savePricing(LANDLORD, LISTING.id, { price_floor_zar: 6000 }, { actor: unverified });
    assert.equal(out.listing.price_floor_zar, 6000,
      'a floor edit on a row that already claims Premium is not a second claim of it');
  });

test('a staff save can carry Premium, and says out loud which half it could not check', async () => {
  const w = world({ listing: { photo_count: 4 } });
  const out = await w.svc.savePricing(LANDLORD, LISTING.id, { pricing_tier: 'premium' }, { actor: staff });

  assert.equal(out.listing.pricing_tier, 'premium');
  assert.match(out.tier_note, /staff path/);
  assert.match(out.tier_note, /cannot read the landlord/i,
    'portal never sees a landlord\u2019s verification, so pretending to have checked it would be a lie in a log');
  assert.equal(out.errors.pricing_tier, undefined);

  const thin = world({ listing: { photo_count: 1 } });
  const refused = await thin.svc.savePricing(LANDLORD, LISTING.id, { pricing_tier: 'premium' }, { actor: staff });
  assert.equal(refused.listing, null, 'but the half staff can see is still enforced');
});

// ============================================================ tier defaults, on ask only

test('an ordinary pricing save leaves every blank a landlord left empty', async () => {
  const w = world();
  const out = await w.svc.savePricing(LANDLORD, LISTING.id,
    { pricing_tier: 'premium', pricing_mode: 'both' }, { actor: landlord });

  assert.equal(out.listing.pricing_tier, 'premium', 'the tier is recorded');
  assert.equal('price_floor_zar' in w.log.saved.body, false, 'and it wrote no floor');
  assert.equal('price_cap_zar' in w.log.saved.body, false, 'and no cap');
  assert.deepEqual(out.tier_applied, [], 'and there is nothing to name back');
});

test('the tick fills the blanks from the tier, and the page is told what each number came from',
  async () => {
    const w = world();
    const out = await w.svc.savePricing(LANDLORD, LISTING.id,
      { pricing_tier: 'premium', tier_defaults: 'on' }, { actor: landlord });

    assert.equal(w.log.saved.body.price_floor_zar, 6150, 'R6 500 minus 5 %, rounded down to a number to type');
    assert.equal(w.log.saved.body.price_cap_zar, 7150, 'R6 500 plus 10 %, rounded up, so the cap is never below the asking price');
    assert.equal(out.tier_applied.length, 2);
    assert.match(out.tier_applied[0], /^your Premium tier's default floor \(R6\D?150, 95% of the asking price\)$/);
    assert.match(out.tier_applied[1], /^its default cap \(R7\D?150\)$/);
  });

test('a tier never overwrites a number the landlord typed', async () => {
  const w = world();
  const out = await w.svc.savePricing(LANDLORD, LISTING.id,
    { pricing_tier: 'budget', tier_defaults: 'on', price_floor_zar: 4000 }, { actor: landlord });

  assert.equal(w.log.saved.body.price_floor_zar, 4000, 'their floor, their unit');
  assert.equal(out.tier_applied.length, 1, 'only the box that was empty is named');
  assert.match(out.tier_applied[0], /default cap/);
});

test('a blank the landlord cleared travels as a blank when the tier has nothing to give',
  async () => {
    // R30 is under Premium's floor once it is rounded down to a number worth typing, so that branch
    // declines — and the empty box the landlord posted has to reach the save as empty, not as the
    // R1 200 still sitting in the row. The cap does get filled, because rounding a cap up never
    // lands below the asking price.
    const w = world({ listing: { rent_zar: 30, price_floor_zar: 1200, price_cap_zar: 1500 } });
    const out = await w.svc.savePricing(LANDLORD, LISTING.id,
      { pricing_tier: 'premium', tier_defaults: 'on', rent_zar: 30, price_floor_zar: '', price_cap_zar: '' },
      { actor: landlord });

    assert.equal(w.log.saved.body.price_floor_zar, '', 'the posted blank travels, and the validator clears the column');
    assert.equal(w.log.saved.body.price_cap_zar, 50);
    assert.equal(out.tier_applied.length, 1, 'and only the box that was filled is named back');
  });

test('a staff PUT that names one column gets exactly that column back', async () => {
  const w = world({ listing: { pricing_tier: 'premium' } });
  await w.svc.savePricing(LANDLORD, LISTING.id, { auto_accept_zar: 6400 }, { actor: staff });

  assert.equal('price_floor_zar' in w.log.saved.body, false);
  assert.equal('price_cap_zar' in w.log.saved.body, false,
    'no tier default rides in on a request that never mentioned the tier');
});

test('the checkbox means what a checkbox and a JSON client both mean by it', () => {
  for (const on of ['on', true, 'true', '1', 'yes', ' ON ']) {
    assert.equal(NegotiationService.flag(on), true, String(on));
  }
  for (const off of [undefined, '', 'off', 'false', '0', 'no', null, false]) {
    assert.equal(NegotiationService.flag(off), false, String(off));
  }
});

// ============================================================ §3's window on the seeker's hint

test('the suggested opening is the tier\u2019s window, not one number for every posture', () => {
  assert.equal(NegotiationService.suggestedFloor(6500, 'premium'), 6200);
  assert.equal(NegotiationService.suggestedFloor(6500, 'standard'), 6200);
  assert.equal(NegotiationService.suggestedFloor(6500, 'budget'), 5200);
  assert.equal(NegotiationService.suggestedFloor(6500, 'flexible'), 4900);
  assert.equal(NegotiationService.suggestedFloor(6500, 'promo'), 5550);
  assert.equal(NegotiationService.suggestedFloor(6500), 6200, 'no tier is the schema\u2019s default tier');
  assert.equal(PricingTier.suggestedLow(6500, 'nonsense'), 6200, 'and a bad value falls back rather than inventing a window');
});

test('the hint never quotes the floor, whoever\u2019s tier it is', () => {
  const w = world({ listing: { pricing_tier: 'flexible', price_floor_zar: 3000 } });
  const pricing = w.svc.pricingFor({ ...w.listing, pricing_mode: 'negotiable' });

  assert.equal(pricing.suggested.low, 4900, '25 % off the asking price, and nothing of the 3 000');
  assert.equal(JSON.stringify(pricing).includes('3000'), false,
    'a private floor in a public hint teaches a seeker exactly how low to bid');
});

// ============================================================ the screen, rendered for real

/**
 * The pricing page is rendered with `ejs` and the portal's own formatters, the way
 * `rent-page.test.js` renders the rent page: the two ways this screen can be wrong are invisible to
 * a mocked render — a tier whose hint does not match the numbers the tick would write, and a refusal
 * that lands in a flash the page never reads.
 */
const VIEW = path.join(__dirname, '..', 'src', 'views', 'pricing.ejs');
// en-ZA groups thousands with a non-breaking space (U+00A0); spelled out, because an invisible byte
// in a source file is how a green assertion comes to prove nothing.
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
  const flashes = [];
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
    config: w.config, listingService: w.listingService, negotiationService: w.svc,
  });
  return { controller, req, res, rendered, sent, flashes, log: w.log, svc: w.svc };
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

test('a refused Premium claim comes back on the page as the tier\u2019s own sentence', async () => {
  const s = screen({ listing: { photo_count: 1, pricing_tier: 'standard' } });
  const req = s.req({
    user: { id: LANDLORD, role: 'landlord', is_verified: false },
    body: { pricing_tier: 'premium', pricing_mode: 'both', tier_defaults: 'on' },
  });
  await s.controller.savePricing(req, s.res);

  assert.equal(s.rendered.view, 'pricing');
  const page = html(s.rendered);
  assert.match(page, /cf-form-error[^<]*The Premium tier needs a verified landlord account and at least 4 photographs/);
  assert.match(page, /value="premium"[^>]*selected|Premium/, 'and the tier they asked for is still the one on the screen');
  assert.equal(s.log.saved, null, 'the refusal wrote nothing, and the page says nothing else either');

  // §3's numbers, on the page, next to the box that would write them.
  assert.match(page, /name="price_cap_zar"/);
  assert.match(page, /name="tier_defaults"[\s\S]*checked/, 'a refused tick stays ticked — the ask was not the mistake');
});

test('the page prints what the tick would write, before anyone presses Save', async () => {
  const s = screen({ listing: { pricing_tier: 'premium' } });
  await s.controller.pricing(s.req(), s.res);

  assert.equal(s.rendered.view, 'pricing');
  const page = html(s.rendered);
  assert.match(page, /Fill my empty boxes from the Premium tier/);
  assert.match(page, /It would write your Premium tier&#39;s default floor \(R6\D?150, 95% of the asking price\) and its default cap \(R7\D?150\)/,
    'the two numbers a press would write, printed on the screen that asks for the press');
  assert.match(page, /Suggested 12-month lease/, 'and the tier described in words, not only by its name');
  assert.doesNotMatch(page, /name="tier_defaults"[\s\S]*checked/, 'and the box starts clear');
});

test('the applied defaults are said back in the flash a landlord lands on', async () => {
  const s = screen();
  await s.controller.savePricing(s.req({
    body: { pricing_tier: 'premium', tier_defaults: 'on' },
  }), s.res);

  assert.equal(s.sent.redirect, `/listings/${LISTING.id}/pricing?saved=1`);
  assert.equal(s.flashes.length, 1);
  assert.match(s.flashes[0].text, /your blanks were filled from: your Premium tier's default floor/);
  assert.match(s.flashes[0].text, /; its default cap \(R7\D?150\)\.$/, 'both numbers, in the one sentence they pressed Save for');
});

test('with no floor set the screen says nothing is declined, rather than implying R 0', async () => {
  const s = screen();
  await s.controller.pricing(s.req(), s.res);
  const page = html(s.rendered);

  assert.match(page, /nothing — with no floor and no separate figure,\s+every offer comes to you/);
  assert.doesNotMatch(page, /below R\D?0\b/, '"below R 0" reads as a floor of zero, which is not what was set');

  const floored = screen({ listing: { price_floor_zar: '5800.00' } });
  await floored.controller.pricing(floored.req(), floored.res);
  assert.match(html(floored.rendered), /below R\D?5\D?800/, 'and once there is a floor, the figure it declines against is printed');
});

