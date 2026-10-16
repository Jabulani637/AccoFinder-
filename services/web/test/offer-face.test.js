'use strict';

/**
 * The seeker's half of hybrid pricing (docs/hybrid-pricing-brief.md §2, §4, §10) as
 * `services/web` actually decides it — `Config.hybridPricingFor`, `OfferService.allowedFor`,
 * `offerFace`, `place`, `respond`, plus the rollout keys both services read.
 *
 * The state machine is not tested here: whose turn it is, how many rounds are left, what the
 * private floor is — that is portal's, and `services/portal/test/negotiation-flow.test.js` pins it.
 * What this file pins is the three things only web can get wrong:
 *
 *   1. what a card draws (the button) when the truth is two environment keys and one column;
 *   2. what web refuses *before* it files an application, because an application a seeker never
 *      meant to send is the one thing here that cannot be unsaid;
 *   3. what a seeker-facing page is allowed to know — the asking price and a hinted band, never
 *      the floor, and never their own street.
 *
 * The last test is a drift guard for §10: the same two key names have to be read by both
 * services, and the boolean spelling genuinely differs (web takes `1/yes/on`, portal only `true`),
 * which is a deployment trap worth having written down somewhere a test will notice.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Config = require('../src/core/Config');
const HttpError = require('../src/core/HttpError');
const OfferService = require('../src/services/OfferService');

const LANDLORD = 3;
const SEEKER = { id: 7, role: 'seeker', canApply: true };

/**
 * A rollout config with no developer `.env` in it: `Config` reads `services/web/.env`, and on a
 * machine where the flag is already on for local testing every "fail-closed" assertion below would
 * be measuring that file instead of the rule. `rootDir` is this directory, which has no `.env`, so
 * the only inputs are DEFAULTS plus what each test says.
 */
function makeConfig(overrides = {}) {
  return new Config({
    CF_HYBRID_PRICING: 'true',
    CF_HYBRID_LANDLORD_IDS: String(LANDLORD),
    ...overrides,
  }, __dirname);
}

const listing = (over = {}) => ({
  id: 7, title: 'Bright flat in Woodstock', landlordId: LANDLORD, isFixture: false,
  rentZar: 6500, minLeaseMonths: 12, ...over,
});

/** Portal answers, in the shapes `PortalClient` actually hands back. */
class StubPortal {
  constructor(over = {}) {
    this.calls = [];
    this.pricingBody = {
      pricing: {
        can_offer: true, mode: 'both', asking_zar: 6500, period: 'month',
        min_lease_months: 12, max_rounds: 3, turn_hours: 24,
        suggested: { low: 5200, high: 6500 },
      },
      ...over.pricing,
    };
    this.threadsBody = { negotiations: [], open: { count: 0, cap: 5 }, ...over.threads };
    this.openBody = over.open === undefined
      ? { ok: true, negotiation: { id: 41, status: 'awaiting_landlord' }, outcome: 'awaiting_landlord', message: 'Your offer is with the landlord.' }
      : over.open;
    this.respondBody = over.respond || null;
    this.threadBody = over.thread || null;
  }

  async pricing(listingId) {
    this.calls.push({ method: 'pricing', listingId });
    if (this.fail) throw new Error('portal is down');
    return this.pricingBody;
  }

  async myThreads(user) {
    this.calls.push({ method: 'myThreads', userId: user && user.id });
    if (this.down) return null;
    return this.threadsBody;
  }

  async thread(user, id) {
    this.calls.push({ method: 'thread', id });
    return this.threadBody;
  }

  async openOffer(user, body) {
    this.calls.push({ method: 'openOffer', body });
    return this.openBody;
  }

  async respond(user, id, body) {
    this.calls.push({ method: 'respond', id, body });
    return this.respondBody || { ok: true, outcome: 'awaiting_landlord', negotiation: { id } };
  }

  names() {
    return this.calls.map((call) => call.method);
  }
}

/** ApplicationService, only as far as an offer touches it. */
class StubApplications {
  constructor(over = {}) {
    this.calls = [];
    this.gate = over.gate === undefined ? { ready: true, missing: [], missingLabels: [] } : over.gate;
    this.existing = over.existing || null;
  }

  async gateFor(user) {
    this.calls.push('gateFor');
    return this.gate;
  }

  async forListing(listingId, userId) {
    this.calls.push('forListing');
    return this.existing;
  }

  async apply(input) {
    this.calls.push('apply');
    this.applied = input;
    return { application: { id: 90, status: 'pending' }, duplicate: false, fixtures: false };
  }
}

const StubProfiles = (tenant) => ({
  calls: 0,
  async tenant() { this.calls += 1; return tenant; },
});

function service({ config = makeConfig(), portal = new StubPortal(), applications = new StubApplications(), profiles = null } = {}) {
  return {
    svc: new OfferService({ portal, applicationService: applications, profileService: profiles, config }),
    portal, applications, profiles, config,
  };
}

const offerBody = (over = {}) => ({
  rent_zar: 6000, deposit_zar: 6000, lease_months: 12, move_in_date: '2026-11-01',
  occupants: 2, employment: 'Nurse', monthly_income: 22000,
  message: 'Two of us, both working in Woodstock, available from the 1st.', ...over,
});

// ============================================================ the rollout, as web reads it

test('the rollout is fail-closed: a flag alone offers nothing, and an allowlist of junk offers nothing', () => {
  assert.equal(makeConfig({ CF_HYBRID_PRICING: 'false' }).hybridPricingFor(LANDLORD), false,
    'the flag off means nobody, whatever the list says');
  assert.equal(makeConfig({ CF_HYBRID_LANDLORD_IDS: '' }).hybridPricingFor(LANDLORD), false,
    'the flag on with an empty allowlist is a rollout that opens the whole platform by being typed');

  const messy = makeConfig({ CF_HYBRID_LANDLORD_IDS: ' 3 , 8, , zero, -4, 0, 12x ' });
  assert.equal(messy.hybridPricingFor(3), true);
  assert.equal(messy.hybridPricingFor(8), true);
  assert.equal(messy.hybridPricingFor(4), false, 'a negative id is not a landlord');
  assert.equal(messy.hybridPricingFor(0), false);
  assert.equal(messy.hybridPricingFor('3'), true, 'a query-string id is the same landlord');
  assert.equal(messy.hybridPricingFor(null), false);
  assert.equal(messy.hybridPricingFor('12'), false, 'and `12x` parsed as 12 is not allowed to be a landlord');
});

test('the flag spelling differs between the two services on purpose, and the key names may not', () => {
  for (const yes of ['1', 'true', 'yes', 'on']) {
    assert.equal(makeConfig({ CF_HYBRID_PRICING: yes }).pricing.hybrid, true, `web reads ${yes}`);
  }
  assert.equal(makeConfig({ CF_HYBRID_PRICING: 'TRUE' }).pricing.hybrid, true, 'case is not a third state');
  for (const no of ['0', 'false', 'no', '', 'off']) {
    assert.equal(makeConfig({ CF_HYBRID_PRICING: no }).pricing.hybrid, false, `web reads ${no || '(empty)'} as off`);
  }

  // §10 puts one rollout in two services. The names must match or a deployment that sets one key
  // draws a "Make an offer" button for an endpoint that refuses it — so this greps both sources
  // rather than trusting the docs.
  const here = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'Config.js'), 'utf8');
  const there = fs.readFileSync(path.join(__dirname, '..', '..', 'portal', 'src', 'core', 'Config.js'), 'utf8');
  for (const key of ['CF_HYBRID_PRICING', 'CF_HYBRID_LANDLORD_IDS']) {
    assert.match(here, new RegExp(key));
    assert.match(there, new RegExp(key), `portal reads the same ${key} web does`);
  }
  // The one divergence is documented, and this pins it so an operator learns it from a failing test
  // rather than from a settings page that looks right: portal's helper is a literal `"true"` compare,
  // so `CF_HYBRID_PRICING=1` turns web on and leaves portal off.
  assert.match(there, /const bool = \(key, fallback\) => String\(pick\(key, fallback\)\)\.toLowerCase\(\) === 'true'/,
    'portal only ever reads the literal true — set it that way in Azure, not as 1');

  // The allowlist grammar is the other half of "one rollout, two services". Both parse it with the
  // same strict rule, so a shared body is compared rather than two prose descriptions of it.
  const idsRule = (src) => {
    const match = src.match(/static landlordIds\(raw\) \{([\s\S]*?)\n {2}\}/);
    assert.ok(match, 'both services parse the allowlist through one named rule');
    return match[1].replace(/\s+/g, ' ').trim();
  };
  assert.equal(idsRule(here), idsRule(there), 'one allowlist grammar, not two that happen to agree');
});

test('a fixture unit is never offerable, and a card with no landlord id is not either', () => {
  const { svc, portal } = service();
  assert.equal(svc.allowedFor(listing({ isFixture: true })), false);
  assert.equal(svc.allowedFor(listing({ landlordId: 99 })), false, 'a landlord off the rollout');
  assert.equal(svc.allowedFor(null), false);
  assert.equal(svc.allowedFor(listing()), true);
  assert.deepEqual(portal.names(), [], 'none of that asked a peer');
});

// ============================================================ what the page is allowed to show

test('an offer face exists only for a unit that can be offered on, and portal is not dialled otherwise',
  async () => {
    const off = service({ portal: new StubPortal(), config: makeConfig({ CF_HYBRID_LANDLORD_IDS: '' }) });
    assert.equal(await off.svc.offerFace(listing(), SEEKER), null);
    assert.deepEqual(off.portal.names(), []);

    const fixture = service();
    assert.equal(await fixture.svc.offerFace(listing({ isFixture: true }), SEEKER), null);
  });

test('portal not answering is no band and no crash — the button stays on the row\u2019s own truth',
  async () => {
    // `PortalClient` reads resolve to `null` rather than throwing (ARCHITECTURE §9), so these shapes
    // are what an outage and a unit with no pricing row actually look like from here.
    const down = service();
    down.portal.pricingBody = null;
    assert.equal(await down.svc.offerFace(listing(), SEEKER), null,
      'no pricing at all means nothing to hint at, and no form to fill');

    const partial = service();
    partial.portal.pricingBody = { pricing: null };
    assert.equal(await partial.svc.offerFace(listing(), SEEKER), null);

    const threadsDown = service();
    threadsDown.portal.down = true;
    const degraded = await threadsDown.svc.offerFace(listing(), SEEKER);
    assert.equal(degraded.can_offer, true,
      'a lost thread list cannot prove they have no offers open, so it proves nothing at all');
    assert.deepEqual(degraded.open, { count: 0, cap: 0 });

    const noBand = service();
    noBand.portal.pricingBody.pricing.suggested = undefined;
    const face2 = await noBand.svc.offerFace(listing(), SEEKER);
    assert.equal(face2.suggested, null, 'a landlord who set no hint gets a form without a range');
    assert.equal(face2.can_offer, true, 'and the door is still open');
  });

test('a seeker under the cap gets the band, the asking price and the round rules', async () => {
  const { svc } = service();
  const face = await svc.offerFace(listing(), SEEKER);
  assert.equal(face.can_offer, true);
  assert.equal(face.agreed, false);
  assert.equal(face.message, '');
  assert.equal(face.asking_zar, 6500);
  assert.equal(face.mode, 'both');
  assert.deepEqual(face.suggested, { low: 5200, high: 6500 });
  assert.equal(face.max_rounds, 3);
  assert.equal(face.turn_hours, 24);
  assert.equal(face.collect_hours, 0, 'the stub portal is a 0-hour landlord: reply as they arrive');
  assert.deepEqual(face.open, { count: 0, cap: 5 });
});

// §4's second reply style is a promise the seeker's page has to print before they write a number,
// and the only thing that knows it is portal's pricing read. `views/listing.ejs` and
// `views/offer.ejs` branch on this one field, so it has to arrive and it has to survive a portal
// that predates it.
test('the collection window reaches the page that promises the wait', async () => {
  const { svc, portal } = service();
  portal.pricingBody.pricing.collect_hours = 48;
  const face = await svc.offerFace(listing(), SEEKER);
  assert.equal(face.collect_hours, 48);
  assert.equal(face.turn_hours, 24, 'the ordinary answer clock is still the one that runs after it');
});

test('a portal that has not been deployed with the window yet gives 0 hours, not a crash', async () => {
  const { svc, portal } = service();
  delete portal.pricingBody.pricing.collect_hours;
  const face = await svc.offerFace(listing(), SEEKER);
  assert.equal(face.collect_hours, 0, 'so the page keeps the sentence it had before this phase');
});

test('a guest sees the offer button, because the page they land on is a login redirect not a refusal',
  async () => {
    const { svc, portal } = service();
    const face = await svc.offerFace(listing(), null);
    assert.equal(face.can_offer, true);
    assert.deepEqual(face.open, { count: 0, cap: 0 }, 'nobody was asked how many offers they have');
    assert.equal(portal.calls.some((c) => c.method === 'myThreads'), false);
  });

test('a seeker at their cap is told the number, the cap, and where to fix it — not a dead button',
  async () => {
    const { svc } = service({ portal: new StubPortal({ threads: { negotiations: [], open: { count: 5, cap: 5 } } }) });
    const face = await svc.offerFace(listing(), SEEKER);
    assert.equal(face.can_offer, false);
    assert.equal(face.agreed, false);
    assert.match(face.message, /5 offers open/);
    assert.match(face.message, /caps it at 5/);
    assert.match(face.message, /href="\/offers"/);
  });

test('one offer in the list is one offer in the sentence', async () => {
  const { svc } = service({ portal: new StubPortal({ threads: { negotiations: [], open: { count: 1, cap: 1 } } }) });
  const face = await svc.offerFace(listing(), SEEKER);
  assert.equal(face.can_offer, false);
  assert.match(face.message, /1 offer open/, 'not "1 offers"');
});

test('a rent already agreed on this unit closes the door, and says it is the application that is left',
  async () => {
    const { svc } = service({
      portal: new StubPortal({
        threads: {
          open: { count: 1, cap: 5 },
          negotiations: [{ id: 41, status: 'accepted', listing: { id: 7 }, application: { agreed_rent_zar: 6000 } }],
        },
      }),
    });
    const face = await svc.offerFace(listing(), SEEKER);
    assert.equal(face.agreed, true);
    assert.equal(face.can_offer, false, 'portal refuses this bid too; the page must not offer the button');
    assert.match(face.message, /rent agreed on this listing/i);
    assert.match(face.message, /approve your application/);
  });

test('the same fact on a different unit does not close this one', async () => {
  const { svc } = service({
    portal: new StubPortal({
      threads: { open: { count: 1, cap: 5 }, negotiations: [{ id: 42, status: 'accepted', listing: { id: 8 } }] },
    }),
  });
  const face = await svc.offerFace(listing(), SEEKER);
  assert.equal(face.agreed, false);
  assert.equal(face.can_offer, true);
});

test('a listing id that arrives as text still matches the thread', async () => {
  const { svc } = service({
    portal: new StubPortal({
      threads: { open: { count: 0, cap: 5 }, negotiations: [{ id: 41, status: 'accepted', listing: { id: '7' } }] },
    }),
  });
  assert.equal((await svc.offerFace(listing(), SEEKER)).agreed, true,
    'the ids cross a JSON boundary; String() is the only comparison that survives it');
});

test('nothing on a seeker-facing shape is a private number', async () => {
  const { svc, portal } = service({
    portal: new StubPortal({
      pricing: {
        pricing: {
          can_offer: true, mode: 'both', asking_zar: 6500, period: 'month', min_lease_months: 12,
          max_rounds: 3, turn_hours: 24, suggested: { low: 5200, high: 6500 },
          price_floor_zar: 5000, auto_accept_zar: 6200, auto_reject_zar: 5100,
        },
      },
    }),
  });
  const face = await svc.offerFace(listing(), SEEKER);
  const json = JSON.stringify(face);
  assert.equal(face.can_offer, true);
  for (const leaked of ['price_floor_zar', 'auto_accept_zar', 'auto_reject_zar', '5000', '6200', '5100']) {
    assert.equal(json.includes(leaked), false, `portal sent ${leaked}; web must not carry it to a page`);
  }
  assert.ok(portal.calls.length);
});

// ============================================================ placing an offer

test('a rent that is not a rand amount is refused before anything is filed', async () => {
  const applications = new StubApplications();
  const { svc, portal } = service({ applications });
  for (const bad of [undefined, '', 'abc', '0', '-500', '  ']) {
    await assert.rejects(() => svc.place({ listing: listing(), user: SEEKER, body: offerBody({ rent_zar: bad }) }),
      (err) => {
        assert.ok(err instanceof HttpError);
        assert.equal(err.status, 400);
        assert.equal(err.code, 'validation_failed');
        assert.match(err.details.rent_zar, /rand/);
        return true;
      }, `rent ${JSON.stringify(bad)} is not a number a landlord can be held to`);
  }
  assert.deepEqual(applications.calls, [], 'no application, no disclosure, no gate call');
  assert.deepEqual(portal.names(), []);
});

test('a number the browser sent with separators is forwarded as the peer parses it', async () => {
  const { svc, portal } = service();
  const result = await svc.place({
    listing: listing(), user: SEEKER,
    body: offerBody({ rent_zar: '5 800', deposit_zar: '7,000' }),
  });
  assert.equal(result.outcome, 'awaiting_landlord');
  const sent = portal.calls.find((c) => c.method === 'openOffer').body;
  assert.equal(sent.rent_zar, 5800,
    'portal parses a plain Number(), so "5 800" accepted here must not come back as a bad field');
  assert.equal(sent.deposit_zar, 7000);
});

test('an amount that is not money at all is forwarded untouched so the peer can name it',
  async () => {
    const { svc, portal } = service();
    await svc.place({ listing: listing(), user: SEEKER, body: offerBody({ deposit_zar: 'twelve hundred' }) });
    const sent = portal.calls.find((c) => c.method === 'openOffer').body;
    assert.equal(sent.deposit_zar, 'twelve hundred',
      'web does not silently drop a field a seeker typed — portal refuses it and says which one');
    const blank = service();
    await blank.svc.place({ listing: listing(), user: SEEKER, body: offerBody({ deposit_zar: '' }) });
    assert.equal(blank.portal.calls.find((c) => c.method === 'openOffer').body.deposit_zar, '',
      'and "not said" stays "not said"');
  });

test('an offer whose message is a bare figure is refused as the form refuses it', async () => {
  const applications = new StubApplications();
  const { svc, portal } = service({ applications });
  await assert.rejects(() => svc.place({
    listing: listing(), user: SEEKER, body: offerBody({ message: 'R6000' }),
  }), (err) => {
    assert.equal(err.status, 400);
    assert.equal(err.code, 'validation_failed');
    assert.match(err.details.message, /20 characters/);
    return true;
  });
  assert.deepEqual(applications.calls, []);
  assert.deepEqual(portal.names(), []);
});

test('a profile that cannot be assessed sends the seeker to the profile, and files nothing',
  async () => {
    const applications = new StubApplications({
      gate: { ready: false, missing: ['suburb'], missingLabels: ['Suburb'] },
    });
    const { svc, portal } = service({ applications });
    await assert.rejects(() => svc.place({ listing: listing(), user: SEEKER, body: offerBody() }),
      (err) => {
        assert.equal(err.status, 409);
        assert.equal(err.code, 'profile_incomplete');
        assert.deepEqual(err.details.missing_labels, ['Suburb']);
        assert.equal(err.details.profile_url, '/profile');
        return true;
      });
    assert.deepEqual(applications.calls, ['gateFor'], 'the gate was asked before the write, not after');
    assert.deepEqual(portal.names(), []);
  });

test('a missing gate is not a refusal — an identity service that is down cannot block an offer',
  async () => {
    const applications = new StubApplications({ gate: null });
    const { svc } = service({ applications });
    const result = await svc.place({ listing: listing(), user: SEEKER, body: offerBody() });
    assert.equal(result.outcome, 'awaiting_landlord');
    assert.deepEqual(applications.calls, ['gateFor', 'forListing', 'apply']);
  });

test('a second press on a thread that is already open points at that thread instead of filing again',
  async () => {
    const applications = new StubApplications();
    const { svc, portal } = service({
      applications,
      portal: new StubPortal({
        threads: {
          open: { count: 1, cap: 5 },
          negotiations: [{ id: 41, status: 'awaiting_landlord', listing: { id: 7 }, rent_zar: 6000 }],
        },
      }),
    });
    const result = await svc.place({ listing: listing(), user: SEEKER, body: offerBody({ rent_zar: 5700 }) });
    assert.equal(result.duplicate, true);
    assert.equal(result.thread.id, 41);
    assert.match(result.message, /already have an offer open/);
    assert.deepEqual(applications.calls, ['gateFor'],
      'the number they typed second is not a second application');
    assert.equal(portal.calls.some((c) => c.method === 'openOffer'), false,
      'and it is not a second offer either — portal writes one offer per press');
  });

test('an offer over a rent already agreed is refused before the application it would have filed',
  async () => {
    const applications = new StubApplications();
    const { svc, portal } = service({
      applications,
      portal: new StubPortal({
        threads: { open: { count: 1, cap: 5 }, negotiations: [{ id: 41, status: 'accepted', listing: { id: 7 } }] },
      }),
    });
    await assert.rejects(() => svc.place({ listing: listing(), user: SEEKER, body: offerBody() }),
      (err) => {
        assert.equal(err.status, 409);
        assert.equal(err.code, 'offer_agreed');
        assert.equal(err.details.negotiation, 41);
        assert.match(err.message, /agreed rent/i);
        return true;
      });
    assert.deepEqual(applications.calls, ['gateFor']);
    assert.equal(portal.calls.some((c) => c.method === 'openOffer'), false);
  });

test('the cap is spent before the application, not after it', async () => {
  const applications = new StubApplications();
  const { svc } = service({
    applications,
    portal: new StubPortal({ threads: { open: { count: 5, cap: 5 }, negotiations: [] } }),
  });
  await assert.rejects(() => svc.place({ listing: listing(), user: SEEKER, body: offerBody() }),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.code, 'offer_cap');
      assert.match(err.message, /caps it at 5/);
      return true;
    });
  assert.equal(applications.calls.includes('apply'), false,
    'being capped after filing would leave them in a landlord\u2019s list for a place they only wanted to bid on');
});

test('a thread on this unit is answered as the thread it is, even when the cap is spent', async () => {
  const applications = new StubApplications();
  const { svc, portal } = service({
    applications,
    portal: new StubPortal({
      threads: {
        open: { count: 5, cap: 5 },
        negotiations: [{ id: 41, status: 'awaiting_landlord', listing: { id: 7 } }],
      },
    }),
  });
  const result = await svc.place({ listing: listing(), user: SEEKER, body: offerBody() });
  assert.equal(result.duplicate, true,
    'the pair\u2019s own thread is exempt from the cap; portal makes the same exemption for the same reason');
  assert.equal(applications.calls.includes('apply'), false);
  assert.equal(portal.calls.some((c) => c.method === 'openOffer'), false);
});

test('a cap spent on other units is a refusal even when one of them is still open', async () => {
  const applications = new StubApplications();
  const { svc } = service({
    applications,
    portal: new StubPortal({
      threads: {
        open: { count: 5, cap: 5 },
        negotiations: [{ id: 44, status: 'awaiting_applicant', listing: { id: 8 } }],
      },
    }),
  });
  await assert.rejects(() => svc.place({ listing: listing(), user: SEEKER, body: offerBody() }),
    (err) => err.code === 'offer_cap');
  assert.equal(applications.calls.includes('apply'), false,
    'the other listing\u2019s thread is not this one\u2019s exemption');
});

test('a bare offer files the application it is an application for, then opens the thread against it',
  async () => {
    const applications = new StubApplications();
    const { svc, portal } = service({
      applications,
      profiles: StubProfiles({ available: true, tenant: { suburb: 'Klipfontein', city: 'Cape Town' } }),
    });
    const result = await svc.place({ listing: listing(), user: SEEKER, body: offerBody() });
    assert.equal(result.duplicate, false);
    assert.equal(result.application.id, 90);
    assert.equal(portal.calls.filter((c) => c.method === 'openOffer').length, 1);
    const sent = portal.calls.find((c) => c.method === 'openOffer').body;
    assert.equal(sent.application_id, 90, 'the thread hangs off the row the landlord decides');
    assert.equal(sent.listing_id, 7);
    assert.equal(sent.rent_zar, 6000);
    assert.equal(sent.seeker_area, 'Klipfontein', 'the suburb, never the street (brief §4)');
    assert.equal(sent.message, offerBody().message);
    assert.equal('street' in sent, false);
    assert.deepEqual(Object.keys(sent).sort(),
      ['application_id', 'deposit_zar', 'lease_months', 'listing_id', 'message', 'move_in_date',
        'rent_zar', 'seeker_area']);
  });

test('an offer on a place they already applied for reuses that application instead of making a second',
  async () => {
    const applications = new StubApplications({ existing: { id: 55, status: 'pending' } });
    const { svc, portal } = service({ applications });
    const result = await svc.place({ listing: listing(), user: SEEKER, body: offerBody() });
    assert.equal(applications.calls.includes('apply'), false,
      'one row per seeker per listing for ever; a second would be refused by the database anyway');
    assert.equal(result.application.id, 55);
    assert.equal(portal.calls.find((c) => c.method === 'openOffer').body.application_id, 55);
  });

test('a landlord whose unit is not on the rollout refuses the number, and the application is still theirs',
  async () => {
    const applications = new StubApplications();
    const { svc } = service({
      applications,
      portal: new StubPortal({
        open: { ok: false, status: 403, code: 'forbidden', message: 'This landlord is not taking offers right now' },
      }),
    });
    await assert.rejects(() => svc.place({ listing: listing(), user: SEEKER, body: offerBody() }),
      (err) => {
        assert.equal(err.status, 503, 'web cannot call a 403 from portal a seeker error');
        assert.match(err.message, /not taking offers/);
        assert.match(err.message, /Your application for Bright flat in Woodstock is filed/);
        assert.match(err.message, /try it again/);
        return true;
      });
    assert.equal(applications.calls.includes('apply'), true);
  });

test('a 409 from portal keeps its own code, because the page says something different for each',
  async () => {
    const { svc } = service({
      portal: new StubPortal({
        open: { ok: false, status: 409, code: 'conflict', message: 'You already have an agreed rent on this listing.' },
      }),
    });
    await assert.rejects(() => svc.place({ listing: listing(), user: SEEKER, body: offerBody() }),
      (err) => {
        assert.equal(err.status, 409);
        assert.equal(err.code, 'offer_conflict');
        assert.match(err.message, /agreed rent/);
        return true;
      });
  });

test('a 422 from portal stays a 422, and the field sentence reaches the seeker',
  async () => {
    // Portal owns the lease rule (`#checkLease`), and web forwards the number without re-deriving it.
    // So a six-month offer on a listing that needs twelve comes back as a field error, and it must not
    // arrive as "the landlord service is not answering": a seeker who believes that retries the same
    // number until they give up, when the fix is one box on the form. Portal's own message is generic
    // and the words are in `details`, so web joins them rather than pass a field map to a flash.
    const refused = {
      ok: false, status: 422, code: 'validation_failed',
      message: 'The offer could not be sent',
      details: { lease_months: 'This place asks for at least 12 months' },
    };
    const { svc } = service({ portal: new StubPortal({ open: refused }) });
    await assert.rejects(() => svc.place({ listing: listing(), user: SEEKER, body: offerBody() }),
      (err) => {
        assert.equal(err.status, 422, 'not a 503: nothing is down');
        assert.equal(err.code, 'offer_validation_failed');
        assert.match(err.message, /asks for at least 12 months/);
        assert.doesNotMatch(err.message, /not answering/, 'an outage would be a lie, and an invite to retry');
        assert.match(err.message, /Your application for Bright flat in Woodstock is filed/,
          'true even here: the application went in before the offer was refused');
        assert.equal(err.details.lease_months, 'This place asks for at least 12 months',
          'the field name survives, which is what lets the form mark the right box');
        return true;
      });

    // The counter path returns a refusal as data, so it needs the same joining or the no-JavaScript
    // page flashes portal's generic opener and keeps the field sentence to itself.
    const counterSvc = service({ portal: new StubPortal({ respond: refused }) }).svc;
    const reply = await counterSvc.respond(SEEKER, 41, { action: 'counter', rent_zar: 6100, lease_months: 6 });
    assert.equal(reply.status, 422, 'the status the API throws with');
    assert.match(reply.message, /The offer could not be sent\. This place asks for at least 12 months\./);
    assert.equal(reply.details.lease_months, 'This place asks for at least 12 months');
  });

test('a portal that is not answering at all is a 503, not a mystery', async () => {
    for (const reply of [null, { ok: false }, { ok: false, message: '' }]) {
      const { svc } = service({ portal: new StubPortal({ open: reply }) });
      await assert.rejects(() => svc.place({ listing: listing(), user: SEEKER, body: offerBody() }),
        (err) => {
          assert.equal(err.status, 503);
          assert.match(err.code, /^offer_/);
          assert.match(err.message, /could not be sent/);
          return true;
        }, JSON.stringify(reply));
    }
  });

test('a thread the rule accepted on the spot comes back with its charge', async () => {
  const { svc } = service({
    portal: new StubPortal({
      open: {
        ok: true, outcome: 'accepted', decided_by: 'auto', negotiation: { id: 41, status: 'accepted' },
        message: 'The landlord\u2019s rule accepted your number.',
        charge: { id: 4001, amount_zar: 500, checkout_url: 'https://pay.test/checkout/4001' },
      },
    }),
  });
  const result = await svc.place({ listing: listing(), user: SEEKER, body: offerBody({ rent_zar: 6600 }) });
  assert.equal(result.outcome, 'accepted');
  assert.equal(result.charge.id, 4001);
  assert.equal(result.message, 'The landlord’s rule accepted your number.');
});

// ============================================================ answering a counter

test('an action that is not accept, counter or withdraw never reaches the peer', async () => {
  const { svc, portal } = service();
  for (const body of [{}, { action: '' }, { action: 'reject' }, { action: 'ACCEPTED' }]) {
    await assert.rejects(() => svc.respond(SEEKER, 41, body), (err) => {
      assert.equal(err.status, 400);
      assert.match(err.message, /accept, counter or withdraw/);
      return true;
    }, JSON.stringify(body));
  }
  assert.deepEqual(portal.names(), []);
  portal.calls.length = 0;
  await svc.respond(SEEKER, 41, { action: 'Accept' });
  assert.deepEqual(portal.calls.map((c) => c.method), ['respond'],
    'the same word in another case is the same action, so a phone that sends capitals is not refused');
});

test('accept and withdraw carry only the note, and never invent a rent', async () => {
  const { svc, portal } = service();
  await svc.respond(SEEKER, 41, { action: 'accept', rent_zar: 'ignore me' });
  await svc.respond(SEEKER, 41, { action: 'withdraw', note: 'Taken somewhere else.' });
  const [first, second] = portal.calls.filter((c) => c.method === 'respond').map((c) => c.body);
  assert.deepEqual(first, { action: 'accept', note: '' });
  assert.deepEqual(second, { action: 'withdraw', note: 'Taken somewhere else.' });
});

test('a counter is an offer: it needs a number, and it re-sends the area the landlord may see',
  async () => {
    const { svc, portal } = service({
      profiles: StubProfiles({ available: true, tenant: { suburb: '', city: 'Observatory' } }),
    });
    await assert.rejects(() => svc.respond(SEEKER, 41, { action: 'counter', rent_zar: 'x' }),
      (err) => err.code === 'validation_failed' && Boolean(err.details.rent_zar));

    await svc.respond(SEEKER, 41, {
      action: 'counter', rent_zar: 6100, deposit_zar: 7000, lease_months: 18,
      move_in_date: '2026-12-01', message: 'I can do that with a longer lease.',
    });
    const sent = portal.calls.find((c) => c.method === 'respond' && c.body.action === 'counter').body;
    assert.equal(sent.rent_zar, 6100);
    assert.equal(sent.deposit_zar, 7000);
    assert.equal(sent.lease_months, 18);
    assert.equal(sent.move_in_date, '2026-12-01');
    assert.equal(sent.seeker_area, 'Observatory', 'no suburb on the profile, so the city is the area');
    assert.equal(sent.message, 'I can do that with a longer lease.');
  });

// ============================================================ the area a landlord is allowed

test('the share label is suburb, then city, then nothing — and it is capped where the column is',
  async () => {
    const long = 'K'.repeat(80);
    const cases = [
      [{ suburb: 'Klipfontein', city: 'Cape Town' }, 'Klipfontein'],
      [{ suburb: '', city: 'Cape Town' }, 'Cape Town'],
      [{ suburb: null, city: undefined }, ''],
      [{ suburb: long, city: 'Cape Town' }, long.slice(0, 60)],
    ];
    for (const [tenant, want] of cases) {
      const { svc } = service({ profiles: StubProfiles({ available: true, tenant }) });
      assert.equal(await svc.seekerArea(SEEKER), want, JSON.stringify(tenant));
    }

    const noProfile = service();
    assert.equal(await noProfile.svc.seekerArea(SEEKER), '', 'a service with no profile module says nothing');
    const noUser = service({ profiles: StubProfiles({ available: true, tenant: { suburb: 'x' } }) });
    assert.equal(await noUser.svc.seekerArea(null), '');

    const silent = service({ profiles: StubProfiles({ available: false, tenant: null }) });
    assert.equal(await silent.svc.seekerArea(SEEKER), '',
      'account not answering is not a reason to put a made-up area on a negotiation row');
  });
