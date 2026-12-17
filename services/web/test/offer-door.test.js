'use strict';

/**
 * Where the offer door is, and what walks a seeker through it (docs/hybrid-pricing-brief.md §2, §6).
 *
 * `OfferService` decides whether a seeker *may* bid; these two controllers decide whether a page
 * says so. The rules they have to keep are all about the moment a rule is out of date:
 *
 *   - a card is drawn from the row plus the rollout keys, so a portal outage costs a hint, not a
 *     button (ARCHITECTURE §9), and a landlord who is not on the rollout never asks at all. That
 *     answer is deliberately *not* a page local any more: `middleware/RequestLocals.js` owns the name
 *     `canOffer` for a helper that takes a listing, because a deck of cards needs one decision per row,
 *     and the boolean this controller used to ship under that name replaced the helper for the whole
 *     page. So the assertions below ask whether the question was put to the offer service, and
 *     `test/demand-capture.test.js` pins the helper's call sites in the rendered HTML;
 *   - a *pending* application keeps the door open, because §6 wants the landlord to see the number
 *     and the quoted price on the same row, and portal attaches the thread to that row;
 *   - a rent this seeker already agreed closes it, because the application behind an accepted
 *     thread deliberately stays `pending` and no column says "settled";
 *   - a refusal at the page level is a redirect plus a sentence, not a stack trace — including for
 *     the seeker whose profile is not ready, who needs the profile page rather than the form.
 *
 * Controllers are driven directly here (fake `req`/`res`, real controller code) because the routing
 * file is a list and the behaviour worth pinning is in these methods.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const Config = require('../src/core/Config');
const HttpError = require('../src/core/HttpError');
const ListingController = require('../src/controllers/ListingController');
const OfferController = require('../src/controllers/OfferController');
const OfferService = require('../src/services/OfferService');

const LANDLORD = 3;
const SEEKER = { id: 7, role: 'seeker', isSeeker: true, canApply: true, is_verified: true };
const GUEST = null;
const PENDING_APP = { id: 90, status: 'pending' };

const makeConfig = (overrides = {}) => new Config({
  CF_HYBRID_PRICING: 'true',
  CF_HYBRID_LANDLORD_IDS: String(LANDLORD),
  ...overrides,
}, __dirname);

const listing = (over = {}) => ({
  id: 7, title: 'Bright flat in Woodstock', city: 'Cape Town', landlordId: LANDLORD,
  isFixture: false, rentZar: 6500, minLeaseMonths: 12, hasCoordinates: false,
  /* A real card is a `Listing`, and `Listing#isOpen` is occupancy read off the row
     (models/Listing.js:373). These tests hand the controller a plain object, so the one field both
     the apply button and the offer button now ask for has to be spelled: without it every card reads
     as fully booked and the gate under test never runs. */
  isOpen: true,
  description: 'A two-room flat with its own entrance.', ...over,
});

const face = (over = {}) => ({
  can_offer: true, agreed: false, mode: 'both', asking_zar: 6500, period: 'month',
  min_lease_months: 12, max_rounds: 3, turn_hours: 24, suggested: { low: 5200, high: 6500 },
  open: { count: 0, cap: 5 }, message: '', ...over,
});

/** The offers service as the controllers see it: what it was asked, and what it answered. */
class StubOffers {
  constructor(over = {}) {
    this.calls = [];
    this.allowed = over.allowed !== undefined ? over.allowed : true;
    this.faceValue = over.face === undefined ? face() : over.face;
    this.placeResult = over.placeResult || { thread: { id: 41 }, outcome: 'awaiting_landlord', duplicate: false, application: { id: 90, status: 'pending' }, message: 'Your offer is with the landlord.', charge: null };
    this.placeError = over.placeError || null;
    this.replyValue = over.replyValue || { ok: true, outcome: 'awaiting_landlord', negotiation: { id: 41 }, message: 'Sent.' };
    this.replyError = over.replyError || null;
    this.threadsValue = over.threadsValue === undefined ? { negotiations: [], open: { count: 0, cap: 5 } } : over.threadsValue;
    this.threadValue = over.threadValue === undefined ? null : over.threadValue;
  }

  allowedFor(one) { this.calls.push({ method: 'allowedFor', id: one && one.id }); return this.allowed; }

  async offerFace(one, user) {
    this.calls.push({ method: 'offerFace', id: one && one.id, userId: user && user.id });
    return this.faceValue;
  }

  async place(input) {
    this.calls.push({ method: 'place', id: input.listing.id, body: input.body });
    if (this.placeError) throw this.placeError;
    return this.placeResult;
  }

  async respond(user, id, body) {
    this.calls.push({ method: 'respond', id, body });
    if (this.replyError) throw this.replyError;
    return this.replyValue;
  }

  async threads() { return this.threadsValue; }
  async thread() { return this.threadValue; }

  asked(method) { return this.calls.filter((c) => c.method === method); }
}

class StubApplications {
  constructor(over = {}) {
    this.calls = [];
    this.forListingValue = over.myApplication === undefined ? null : over.myApplication;
    this.gate = over.gate === undefined ? { ready: true } : over.gate;
  }

  async forListing() { this.calls.push('forListing'); return this.forListingValue; }
  async gateFor() { this.calls.push('gateFor'); return this.gate; }
  async attachStatuses(rows) { this.calls.push('attachStatuses'); return rows; }
}

function world(over = {}) {
  // `offers: false` means "this web was started without the offer service at all"; a real
  // `OfferService` may be passed to prove the page and the form read the same object.
  const offers = over.offers === false
    ? false
    : (over.offers || new StubOffers(over));
  const applications = new StubApplications(over);
  const listings = {
    calls: [],
    listing: over.listing || listing(),
    async findViewable(id) { this.calls.push(id); return { listing: this.listing, fixtures: null }; },
    async similar() { return []; },
  };
  const template = {
    views: [],
    async render(view, locals) { this.views.push({ view, locals }); return `<!--${view}-->`; },
  };
  const config = over.config || makeConfig();
  const deps = { template, config, logger: null };
  const controller = new ListingController({
    ...deps, listingService: listings, applicationService: applications,
    conversationService: null, nearbyCache: null, offerService: offers || null,
  });
  const offerController = new OfferController({
    ...deps, offerService: offers || null, listingService: listings, applicationService: applications,
  });
  return {
    controller, offerController, offers, applications, listings, template, config,
    detail: (req) => controller.detailData(req),
  };
}

const req = (over = {}) => ({
  params: { id: '7' }, query: {}, body: {}, cookies: {}, headers: {}, user: SEEKER,
  flash(kind, message) { (this.flashes || (this.flashes = [])).push({ kind, message }); },
  ...over,
});

const res = () => {
  const out = {
    locals: {}, headersSent: false, statusCode: null, html: null, json: null, redirects: [],
    status(code) { out.statusCode = code; return out; },
    type() { return out; },
    send(body) { out.html = body; return out; },
    json(body) { out.json = body; return out; },
    redirect(code, url) { out.redirects.push({ code, url }); return out; },
  };
  return out;
};

// ============================================================ the detail page's door

test('a guest on an offerable unit sees the button and gets no form, because there is no seeker to gate',
  async () => {
    const w = world();
    const data = await w.detail(req({ user: GUEST }));
    assert.deepEqual(w.offers.asked('allowedFor').map((c) => c.id), [7],
      'the row and the rollout keys are asked first, and they alone are enough to draw a card');
    assert.equal(data.canOfferNow, false, 'the page they click through to is a login redirect');
    assert.equal(data.myApplication, null);
    assert.equal(data.applyGate, null, 'nobody was asked whether their profile is ready');
    assert.deepEqual(w.offers.asked('offerFace').map((c) => c.userId), [null],
      'and the peer is asked for the band, not for a stranger\u2019s thread list');
  });

test('a verified seeker with a ready profile and no application is invited to bid', async () => {
  const w = world();
  const data = await w.detail(req());
  assert.equal(data.canOfferNow, true);
  assert.equal(data.offerFace.can_offer, true);
  assert.equal(data.canApplyNow, true, 'applying at the listed price is still offered — mode both');
});

test('a pending application keeps the offer door open, because the thread belongs to that row',
  async () => {
    const w = world({ myApplication: PENDING_APP });
    const data = await w.detail(req());
    assert.equal(data.myApplication.status, 'pending');
    assert.equal(data.canOfferNow, true,
      'brief §6: the landlord sees the number and the quoted price on one row, so hiding it would '
      + 'lock the seeker out of the conversation §2 opened');
    assert.equal(data.canApplyNow, false, 'but they cannot file a second application for the same place');
  });

test('an application the landlord already answered is not a door back in', async () => {
  for (const status of ['accepted', 'declined', 'withdrawn']) {
    const w = world({ myApplication: { id: 90, status } });
    const data = await w.detail(req());
    assert.equal(data.canOfferNow, false, status);
  }
});

test('a rent already agreed on this unit closes the door even while the application is pending',
  async () => {
    const w = world({ myApplication: PENDING_APP, face: face({ agreed: true, can_offer: false }) });
    const data = await w.detail(req());
    assert.equal(data.canOfferNow, false,
      'the accepted thread left the application `pending` on purpose, so `face.agreed` is the only '
      + 'fact that says this pair is settled');
    assert.equal(data.offerFace.agreed, true);
  });

test('portal not answering costs the hint, not the button', async () => {
  const w = world({ face: null });
  const data = await w.detail(req());
  assert.deepEqual(w.offers.asked('allowedFor').map((c) => c.id), [7],
    'the truth of the button is the row plus the rollout (§9), asked of the offer service and not of portal');
  assert.equal(data.offerFace, null);
  assert.equal(data.canOfferNow, true, 'and a seeker who bids into an outage is refused at submit, not hidden');
});

test('a profile the landlord cannot assess has nothing to offer with', async () => {
  const w = world({ gate: { ready: false } });
  const data = await w.detail(req());
  assert.equal(data.canOfferNow, false);
  assert.equal(data.canApplyNow, false, 'the same gate the apply form uses, for the same reason');
  assert.equal(data.applyGate.ready, false, 'so the page can name what is missing instead of the form');
});

test('an unverified or non-seeker account is not an offerer, and its thread list is not asked for',
  async () => {
    const unverified = world();
    const data = await unverified.detail(req({ user: { id: 7, role: 'seeker', isSeeker: true, canApply: false } }));
    assert.equal(data.canOfferNow, false);
    assert.equal(data.canApplyNow, false);
    assert.deepEqual(unverified.offers.asked('offerFace').map((c) => c.userId), [null]);

    const landlord = world();
    const own = await landlord.detail(req({ user: { id: 3, role: 'landlord', isSeeker: false, canApply: false } }));
    assert.equal(own.canOfferNow, false, 'a landlord looking at their own unit is not a seeker bidding on it');
    assert.equal(own.canApplyNow, false);
  });

test('a unit outside the rollout asks the peer nothing at all', async () => {
  const w = world({ allowed: false, face: null });
  const data = await w.detail(req());
  assert.equal(data.canOfferNow, false, 'the row was consulted, and it said no');
  assert.equal(data.offerFace, null);
  assert.deepEqual(w.offers.asked('offerFace'), [],
    'a search page of twenty fixed-rent cards must cost portal twenty nothing');
});

test('a web started without the offer service simply draws the fixed-price card', async () => {
  const w = world({ offers: false });
  const data = await w.detail(req());
  assert.equal(data.canOfferNow, false, 'nothing to consult, so no button to draw');
  assert.equal(data.offerFace, null);
});

test('the door and the form are the same object, so the button cannot be truer than the endpoint',
  async () => {
    // The real OfferService over a stub portal: what `allowedFor`/`offerFace` say is what the page
    // then draws, with no second copy of the rule in the controller.
    const portal = {
      async pricing() {
        return { pricing: { can_offer: true, mode: 'both', asking_zar: 6500, period: 'month', min_lease_months: 12, max_rounds: 3, turn_hours: 24, suggested: { low: 5200, high: 6500 } } };
      },
      async myThreads() { return { negotiations: [{ id: 41, status: 'accepted', listing: { id: 7 } }], open: { count: 1, cap: 5 } }; },
    };
    const offers = new OfferService({
      portal,
      applicationService: new StubApplications(),
      profileService: null,
      config: makeConfig(),
    });
    const w = world({ offers });
    const data = await w.detail(req());
    assert.equal(offers.allowedFor(data.listing), true,
      'the unit is on the rollout, as the real service that answers the view helper reads it');
    assert.equal(data.canOfferNow, false, 'and this seeker has a rent agreed on it');
  });

// ============================================================ the offer page itself

test('the offer page renders the form with the landlord\u2019s hint already typed in', async () => {
  const w = world();
  const response = res();
  await w.offerController.page(req({ params: { id: '7' } }), response);
  const view = w.template.views[0];
  assert.equal(view.view, 'offer');
  assert.equal(view.locals.face.can_offer, true);
  assert.equal(view.locals.values.rent_zar, 6500, 'the top of the band, not a blank the seeker guesses at');
  assert.equal(view.locals.values.lease_months, '12');
  assert.equal(view.locals.myApplication, null);
  assert.deepEqual(response.redirects, [], 'the page is the answer, not a hop');
});

test('a page opened for a unit that is not taking offers goes back to it with the reason',
  async () => {
    const closed = world({ face: null });
    const r = req();
    const response = res();
    await closed.offerController.page(r, response);
    assert.deepEqual(response.redirects[0], { code: 302, url: '/listing/7' });
    assert.equal(closed.template.views.length, 0, 'there is no half-rendered form behind the redirect');
    assert.equal(r.flashes[0].kind, 'error');
    assert.match(r.flashes[0].message, /Bright flat in Woodstock is not taking offers right now/);
    assert.match(r.flashes[0].message, /Apply at the price on the page/);
  });

test('a cap already spent says so on the listing page rather than opening a form that cannot submit',
  async () => {
    const w = world({ face: face({ can_offer: false, message: 'You already have 5 offers open, and the platform caps it at 5.' }) });
    const r = req();
    const response = res();
    await w.offerController.page(r, response);
    assert.deepEqual(response.redirects[0], { code: 302, url: '/listing/7' });
    assert.equal(r.flashes.length, 1);
    assert.equal(r.flashes[0].kind, 'error');
    assert.match(r.flashes[0].message, /caps it at 5/, 'the seeker-facing sentence is the reason, not a shrug');
  });

test('the offer page is a verified-member page: an unconfirmed account is refused before the peer',
  async () => {
    const w = world();
    await assert.rejects(() => w.offerController.page(
      req({ user: { id: 3, role: 'landlord', isSeeker: false, canApply: false } }), res(),
    ), (err) => {
      assert.equal(err.status, 403);
      /* Brief §2.6 retired the seeker-only gate, and with it the `role_not_seeker` code this test
         used to expect: `OfferController.page:47` calls `RoleGate.requireVerifiedMember`, which
         answers `account_not_verified` for any account that is not confirmed — a landlord's included,
         because the question a thread asks is whether this person is who they say they are, not which
         desk they work. The role is still what makes the *button* absent, one test above. */
      assert.equal(err.code, 'account_not_verified');
      return true;
    });
    await assert.rejects(() => w.offerController.page(req({ user: GUEST }), res()),
      (err) => err.status === 401);
    assert.deepEqual(w.offers.asked('offerFace'), [], 'and nothing was dialled to find out');
  });

// ============================================================ posting a number

test('a posted offer lands on its thread page, with the sentence the peer wrote', async () => {
  const w = world();
  const r = req({ body: { rent_zar: 6000, message: 'Two of us, both working in Woodstock.' } });
  const response = res();
  await w.offerController.offerForm(r, response);
  assert.deepEqual(response.redirects[0], { code: 302, url: '/offers/41' });
  assert.equal(r.flashes[0].kind, 'success');
  assert.equal(r.flashes[0].message, 'Your offer is with the landlord.');
  assert.equal(w.offers.asked('place')[0].body.rent_zar, 6000);
});

test('a thread the rule closed on the spot still has a page, and the API says which one',
  async () => {
    const w = world({
      offers: new StubOffers({
        placeResult: {
          thread: { id: 42, status: 'accepted' }, outcome: 'accepted', duplicate: false,
          application: { id: 90 }, message: 'Accepted on the spot.', charge: { id: 4001 },
        },
      }),
    });
    const response = res();
    await w.offerController.offerForm(req(), response);
    assert.deepEqual(response.redirects[0], { code: 302, url: '/offers/42' });

    const api = res();
    await w.offerController.offerApi(req(), api);
    assert.equal(api.statusCode, 201);
    assert.equal(api.json.outcome, 'accepted');
    assert.equal(api.json.status_url, '/offers/42');
    assert.equal(api.json.duplicate, false);
  });

test('an offer with no thread behind it is still a filed application, and says where to go',
  async () => {
    const w = world({
      offers: new StubOffers({
        placeResult: { thread: null, outcome: 'awaiting_landlord', duplicate: false, application: { id: 90 }, message: 'Filed.' },
      }),
    });
    const response = res();
    await w.offerController.offerForm(req(), response);
    assert.deepEqual(response.redirects[0], { code: 302, url: '/offers' });

    const api = res();
    await w.offerController.offerApi(req(), api);
    assert.equal(api.json.status_url, '/offers');
  });

test('a profile that is not ready is sent to the profile, with what is still needed named',
  async () => {
    const err = new HttpError(409, 'profile_incomplete', 'Fill in your details.',
      { missing: ['suburb'], missing_labels: ['Suburb', 'ID number'], profile_url: '/profile' });
    const w = world({ offers: new StubOffers({ placeError: err }) });
    const r = req({ body: { next: '/offers' } });
    const response = res();
    await w.offerController.offerForm(r, response);
    assert.deepEqual(response.redirects[0], { code: 302, url: '/profile' },
      'the page that fixes it, not the form that can only be refused again');
    assert.match(r.flashes[0].message, /Still needed: Suburb, ID number/);
    assert.match(r.flashes[0].message, /Nothing was sent/);
  });

test('every other refusal keeps them on the form they just filled in', async () => {
  const cap = new HttpError(409, 'offer_cap', 'You already have 5 offers open.');
  const w = world({ offers: new StubOffers({ placeError: cap }) });
  const r = req({ body: { next: '/listing/7/offer' } });
  const response = res();
  await w.offerController.offerForm(r, response);
  assert.deepEqual(response.redirects[0], { code: 302, url: '/listing/7/offer' });
  assert.equal(r.flashes[0].message, 'You already have 5 offers open.');

  const crashed = world({ offers: new StubOffers({ placeError: new TypeError('boom') }) });
  const r2 = req({ body: {} });
  const response2 = res();
  await crashed.offerController.offerForm(r2, response2);
  assert.deepEqual(response2.redirects[0], { code: 302, url: '/listing/7/offer' },
    'no `next` at all falls back to the offer page, not to the site root');
  assert.match(r2.flashes[0].message, /Nothing was changed/);
});

test('a posted `next` that is not a same-site path is not a redirect', async () => {
  const w = world({ offers: new StubOffers({ placeError: new HttpError(409, 'offer_cap', 'Capped.') }) });
  for (const hostile of ['//evil.test', 'https://evil.test', 'javascript:alert(1)']) {
    const r = req({ body: { next: hostile } });
    const response = res();
    await w.offerController.offerForm(r, response);
    assert.deepEqual(response.redirects[0], { code: 302, url: '/listing/7/offer' }, hostile,
      'an off-site `next` falls back to the form they came from; a same-site path is allowed by design');
  }
});

// ============================================================ answering a counter

test('a reply that the peer refused is a flash on the thread page, not a 500', async () => {
  const w = world({
    offers: new StubOffers({
      replyValue: { ok: false, status: 409, code: 'offer_conflict', message: 'That round is already answered.', details: null },
    }),
  });
  const r = req({ params: { id: '41' }, body: { action: 'accept' } });
  const response = res();
  await w.offerController.respondForm(r, response);
  assert.deepEqual(response.redirects[0], { code: 302, url: '/offers/41' });
  assert.equal(r.flashes[0].kind, 'error');
  assert.equal(r.flashes[0].message, 'That round is already answered.');
});

test('a peer that is not answering says so in the seeker\u2019s words and changes nothing',
  async () => {
    const w = world({ offers: new StubOffers({ replyValue: { ok: false } }) });
    const r = req({ params: { id: '41' }, body: { action: 'withdraw' } });
    const response = res();
    await w.offerController.respondForm(r, response);
    assert.equal(r.flashes[0].kind, 'error');
    assert.match(r.flashes[0].message, /not answering/);

    await assert.rejects(() => w.offerController.respondApi(
      req({ params: { id: '41' }, body: { action: 'withdraw' } }), res(),
    ), (err) => {
      assert.equal(err.status, 503);
      assert.equal(err.code, 'offer_reply_failed');
      return true;
    }, 'the API answer is the same refusal in JSON');
  });

test('a reply the peer refused for a reason the page can name keeps that code for the phone',
  async () => {
    const w = world({
      offers: new StubOffers({
        replyValue: { ok: false, status: 409, code: 'round_cap', message: 'No rounds left.', details: { rounds: 3 } },
      }),
    });
    await assert.rejects(() => w.offerController.respondApi(
      req({ params: { id: '41' }, body: { action: 'counter', rent_zar: 6100 } }), res(),
    ), (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'round_cap', 'web does not rename a code the phone already switches on');
      assert.deepEqual(err.details, { rounds: 3 });
      return true;
    });
  });

test('a good reply is a flash and the same thread page, so the numbers on it are the new ones',
  async () => {
    const w = world();
    const r = req({ params: { id: '41' }, body: { action: 'counter', rent_zar: 6100 } });
    const response = res();
    await w.offerController.respondForm(r, response);
    assert.deepEqual(response.redirects[0], { code: 302, url: '/offers/41' });
    assert.equal(r.flashes[0].kind, 'success');
    assert.deepEqual(w.offers.asked('respond')[0].body, { action: 'counter', rent_zar: 6100 });
  });

test('a reply for a thread this seeker does not have is a 404, and an unknown one is too',
  async () => {
    const gone = world({ offers: new StubOffers({ threadValue: { missing: true } }) });
    await assert.rejects(() => gone.offerController.show(req({ params: { id: '999' } }), res()),
      (err) => err.status === 404);

    const down = world({ offers: new StubOffers({ threadValue: null }) });
    const response = res();
    await down.offerController.show(req({ params: { id: '41' } }), response);
    assert.equal(down.template.views[0].view, 'offers');
    assert.equal(down.template.views[0].locals.unavailable, true,
      'a peer that is not answering is said as that, not as "you have made no offers"');
  });

test('the thread page prefills a counter with the number on the table, not with a blank',
  async () => {
    const thread = {
      id: 41, status: 'awaiting_applicant', rounds: 2, max_rounds: 3, live: true,
      listing: { id: 7, title: 'Bright flat in Woodstock', rent_zar: 6500 },
      application: { id: 90 },
      open_offer: { id: 5, rent_zar: 6200, deposit_zar: 7000, lease_months: 18, move_in_date: '2026-12-01' },
      offers: [],
    };
    const w = world({ offers: new StubOffers({ threadValue: { negotiation: thread } }) });
    await w.offerController.show(req({ params: { id: '41' } }), res());
    const locals = w.template.views[0].locals;
    assert.equal(w.template.views[0].view, 'offer-thread');
    assert.deepEqual(locals.values, {
      rent_zar: 6200, deposit_zar: 7000, lease_months: 18, move_in_date: '2026-12-01', message: '',
    }, 'they are answering that number, not starting over');
    assert.equal(locals.title, 'Offer — Bright flat in Woodstock');
    assert.equal(locals.listing.id, 7, 'the listing row is fetched so the page can link to it');
  });

test('a closed thread with no open offer prefills nothing', async () => {
  const closed = {
    id: 41, status: 'rejected', live: false, listing: { id: 7, title: 'Bright flat in Woodstock' },
    application: { id: 90 }, open_offer: null, offers: [],
  };
  const w = world({ offers: new StubOffers({ threadValue: { negotiation: closed } }) });
  await w.offerController.show(req({ params: { id: '41' } }), res());
  assert.deepEqual(w.template.views[0].locals.values, {
    rent_zar: '', deposit_zar: '', lease_months: '', move_in_date: '', message: '',
  }, 'a thread with no number on the table has no number to start from');
});

test('the offers list says it is unavailable rather than empty', async () => {
  const down = world({ offers: new StubOffers({ threadsValue: null }) });
  await down.offerController.index(req(), res());
  assert.equal(down.template.views[0].locals.unavailable, true);
  assert.deepEqual(down.template.views[0].locals.threads, []);

  const up = world();
  await up.offerController.index(req(), res());
  assert.equal(up.template.views[0].locals.unavailable, false);
});
