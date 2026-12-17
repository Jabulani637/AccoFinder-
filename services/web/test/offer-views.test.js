'use strict';

/**
 * What a seeker's browser is allowed to be sent about their own money (brief §2, §4).
 *
 * `OfferService` and the controllers decide the rules; the EJS views decide the sentence. Those two
 * can disagree in exactly one dangerous direction — a page printing something the API was careful
 * not to send — so these render the real templates through the real `Template` (no layout, so a
 * navbar partial cannot be the thing that fails) and read the HTML back.
 *
 * Three things are pinned every time a page is rendered:
 *
 *   - the landlord's private numbers are not on the page, even when a fixture carries them, because
 *     a floor a seeker can read is a floor a seeker bids to;
 *   - the seeker's street is not on the page either — §4 sells the *area*, and a form that prefills
 *     an address is how one leaks;
 *   - the buttons a thread offers are the buttons that turn allows, because the page is the only
 *     place a seeker learns what happens next.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const Template = require('../src/core/Template');
const Listing = require('../src/models/Listing');

const viewsDir = path.join(__dirname, '..', 'views');
const template = new Template({ viewsDir });

const render = (view, locals) => template.renderView(view, Template.locals(locals));

const LISTING_ROW = {
  id: 7, title: 'Bright flat in Woodstock', description: 'Two rooms, own entrance.',
  city: 'Cape Town', suburb: 'Woodstock', address: '14 Klipfontein Road',
  rent_zar: '6500.00', deposit_zar: '6500.00', period: 'month',
  min_lease_months: 12, available_from: '2026-11-01', type_id: 2,
};

const listingModel = (over = {}) => Listing.fromRow({ ...LISTING_ROW, ...over });

/** A thread exactly as `toApi` hands it over, for the seeker's page. */
function thread(over = {}) {
  return {
    id: 41,
    listing_id: 7,
    applicant_id: 7,
    landlord_id: 3,
    status: 'awaiting_landlord',
    live: true,
    expired: false,
    rounds: 1,
    max_rounds: 3,
    rounds_left: 2,
    hours_left: 23,
    waiting_on: 'the landlord',
    your_turn: false,
    can_accept: false,
    can_counter: false,
    can_withdraw: true,
    turn_expires_at: '2026-10-15T18:00:00Z',
    seeker_area: 'Klipfontein',
    holding_fee: { amount_zar: 500, paid: false, charge_id: null },
    application: {
      id: 90, status: 'pending', quoted_rent_zar: 6500, agreed_rent_zar: null,
      price_source: 'listed', price_locked_at: null,
    },
    application_id: 90,
    listing: {
      id: 7, title: 'Bright flat in Woodstock', city: 'Woodstock', rent_zar: 6500,
      period: 'month', min_lease_months: 12, available_from: '2026-11-01',
    },
    open_offer: {
      id: 5, round: 1, author_role: 'applicant', author_id: 7, rent_zar: 6000,
      deposit_zar: 6000, lease_months: 12, move_in_date: '2026-11-01',
      message: 'Two of us, both working in Woodstock.', outcome: 'open',
      created_at: '2026-10-13T09:00:00Z',
    },
    offers: [],
    ...over,
  };
}

const VALUES = { rent_zar: '', deposit_zar: '', lease_months: '', move_in_date: '', message: '' };

/**
 * The numbers a landlord keeps private. These are deliberately odd: a fixture value that also
 * happens to be a legitimate amount on the page (an asking rent of R6 200, say) would make the
 * guard below fail for the wrong reason, and a test that fails for the wrong reason gets deleted.
 */
const PRIVATE = {
  price_floor_zar: 4321, auto_accept_zar: 4567, auto_reject_zar: 4789,
};

const assertNoPrivateNumbers = (html) => {
  for (const value of Object.values(PRIVATE)) {
    // The digits, both spellings the formatter could produce, and the field name itself.
    const grouped = `R${String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ' ')}`;
    assert.equal(html.includes(String(value)), false, `${value} reached the page`);
    assert.equal(html.includes(grouped), false, `${grouped} reached the page`);
  }
  assert.equal(/price_floor|auto_accept|auto_reject/i.test(html), false,
    'a field name is as good a leak as a number');
};

// ============================================================ the thread page

test('a thread the landlord is deciding shows the wait, and offers no answer but walking away',
  async () => {
    const html = await render('offer-thread', {
      thread: thread(), listing: listingModel(), values: VALUES,
    });
    assert.match(html, /<h1>Bright flat in Woodstock<\/h1>/);
    assert.match(html, /With the accommodation provider/);
    assert.match(html, /round 1 of 3/);
    assert.match(html, /R6 000/);
    assert.match(html, /While the accommodation provider decides/);
    assert.match(html, /The accommodation provider has\s*23 hour/, 'the clock is theirs to see, not to guess');
    assert.match(html, /Withdraw this offer/, 'the way out is never blocked by somebody else\'s turn');
    assert.equal(html.includes('value="accept"'), false, 'they cannot accept their own number');
    assert.equal(html.includes('Send counter'), false, 'and a counter would be answered out of order');
    assert.match(html, /This page updates when they do/);
    assertNoPrivateNumbers(html);
  });

test('it is the seeker\'s turn: the number on the table is the one they are asked to accept',
  async () => {
    const html = await render('offer-thread', {
      thread: thread({
        status: 'awaiting_applicant', your_turn: true, can_accept: true, can_counter: true,
        waiting_on: 'you', rounds: 2, rounds_left: 1, hours_left: 20,
        open_offer: { ...thread().open_offer, round: 2, author_role: 'landlord', author_id: 3, rent_zar: 6200 },
      }),
      listing: listingModel(),
      values: { ...VALUES, rent_zar: 6200 },
    });
    assert.match(html, /Your turn/);
    assert.match(html, /You have 20 hour\(s\) to answer/);
    assert.match(html, /Accept R6 200 a month/);
    assert.match(html, /Or put a different number up/);
    assert.match(html, /value="6200"/, 'a counter starts from the number they are answering');
    assert.match(html, /1 round\(s\) left after this one/);
    assert.match(html, /min="12"/, 'the unit\'s own minimum lease, not an invented one');
    assert.match(html, /Withdraw this offer/);
    assertNoPrivateNumbers(html);
  });

test('the last round can be accepted or walked away from, and the page says why there is no counter',
  async () => {
    const html = await render('offer-thread', {
      thread: thread({
        status: 'awaiting_applicant', your_turn: true, can_accept: true, can_counter: false,
        rounds: 3, rounds_left: 0, max_rounds: 3, hours_left: 6,
      }),
      listing: listingModel(), values: VALUES,
    });
    assert.match(html, /used its 3 round\(s\)/);
    assert.match(html, /accepted or\s+walked away from, but not countered again/);
    assert.equal(html.includes('Send counter'), false);
    assert.equal(html.includes('cf-offer-counter'), false, 'the whole <details> is gone, not just disabled');
    assert.match(html, /Accept R6 000 a month/);
  });

test('an agreed thread reads as a price that is locked, and points at the decision still to come',
  async () => {
    const html = await render('offer-thread', {
      thread: thread({
        status: 'accepted', live: false, your_turn: false, can_accept: false, can_counter: false,
        turn_expires_at: null, expired: false,
        open_offer: { ...thread().open_offer, outcome: 'auto_accepted' },
        holding_fee: { amount_zar: 500, paid: true, charge_id: 4001 },
        application: {
          id: 90, status: 'pending', quoted_rent_zar: 6500, agreed_rent_zar: 6000,
          price_source: 'offer', price_locked_at: '2026-10-13T09:00:00Z',
        },
      }),
      listing: listingModel(), values: VALUES,
    });
    assert.match(html, /Agreed at R6 000 a month/);
    assert.match(html, /locked onto your application/);
    assert.match(html, /from this offer/);
    assert.match(html, /holding fee R500/);
    assert.match(html, /charge 4001 raised/);
    assert.match(html, /has to\s+accept or decline the <em>tenancy<\/em> itself/);
    assert.equal(html.includes('Withdraw this offer'), false, 'a closed thread has nothing to withdraw');
    assert.equal(html.includes('cf-offer-form'), false);
    assertNoPrivateNumbers(html);
  });

test('an accepted thread with no fee raised yet keeps the agreement and says the fee is not the deal',
  async () => {
    const html = await render('offer-thread', {
      thread: thread({
        status: 'accepted', live: false, open_offer: null,
        holding_fee: { amount_zar: 500, paid: false, charge_id: null },
        application: { id: 90, status: 'pending', quoted_rent_zar: 6500, agreed_rent_zar: 6000, price_source: 'offer' },
      }),
      listing: listingModel(), values: VALUES,
    });
    assert.match(html, /Agreed at R6 000 a month/);
    assert.match(html, /no fee raised yet/);
    assert.match(html, /The\s+agreement stands either way/);
  });

test('a lapsed turn says it ran out on its own, because there is no job to blame', async () => {
  const html = await render('offer-thread', {
    thread: thread({ live: true, expired: true, your_turn: false, hours_left: 0 }),
    listing: listingModel(), values: VALUES,
  });
  assert.match(html, /This turn is past its deadline/);
  assert.match(html, /becomes <strong>expired<\/strong> the next time anyone opens it/);
  assert.equal(html.includes('value="accept"'), false, 'a turn that ran out has no answer to give');
  assert.match(html, /Withdraw this offer/,
    'until somebody reads it the thread is still live in the database, so walking away is still theirs');
  assertNoPrivateNumbers(html);
});

test('a declined thread keeps its history and keeps the door to apply again open', async () => {
  const html = await render('offer-thread', {
    thread: thread({
      status: 'rejected', live: false, your_turn: false, can_counter: false,
      open_offer: null,
      offers: [
        { round: 1, author_role: 'applicant', rent_zar: 6000, deposit_zar: 6000, lease_months: 12, move_in_date: '2026-11-01', outcome: 'countered', message: 'Two of us.', created_at: '2026-10-11T09:00:00Z' },
        { round: 2, author_role: 'landlord', rent_zar: 6800, deposit_zar: null, lease_months: null, move_in_date: null, outcome: 'rejected', message: '', created_at: '2026-10-12T09:00:00Z' },
      ],
    }),
    listing: listingModel(), values: VALUES,
  });
  assert.match(html, /Declined/);
  assert.match(html, /Its history stays on this page/);
  assert.match(html, /apply at the listed price, or offer again/);
  assert.match(html, /Round 1/);
  assert.match(html, /Round 2/);
  assert.match(html, /The accommodation provider · R6 800/);
  assert.match(html, /countered/);
  assert.match(html, /You opened this thread at R6 500/, '§6: what was quoted stays on the record');
  assertNoPrivateNumbers(html);
});

test('a page renders what a browser sent it, escaped', async () => {
  const html = await render('offer-thread', {
    thread: thread({
      listing: { ...thread().listing, title: '<img src=x onerror=alert(1)>' },
      open_offer: { ...thread().open_offer, message: 'Safe words.\n\n<script>alert(1)</script>' },
    }),
    listing: null, values: VALUES,
  });
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.equal(html.includes('<img src=x'), false);
  assert.match(html, /&lt;script&gt;/, 'the message is escaped, then its newlines become <br>');
  assert.match(html, /&lt;img src=x/);
});

// ============================================================ the offer form

test('the offer page prices itself off the asking rent and the hinted band, never the floor',
  async () => {
    const html = await render('offer', {
      listing: listingModel(),
      face: {
        can_offer: true, agreed: false, mode: 'both', asking_zar: 6500, period: 'month',
        min_lease_months: 12, max_rounds: 3, turn_hours: 24,
        suggested: { low: 5200, high: 6500 }, open: { count: 2, cap: 5 }, ...PRIVATE,
      },
      myApplication: null,
      applyGate: { ready: true, defaults: null },
      values: { rent_zar: 6500, deposit_zar: '', lease_months: '12', move_in_date: '2026-11-01', occupants: '', employment: '', monthly_income: '', message: '' },
      loginUrl: '/login',
    });
    assert.match(html, /is asking R6 500 a month/);
    assert.match(html, /usually start between\s*R5 200 and\s*R6 500/);
    assert.match(html, /A number at or above the asking price answers itself as accepted/);
    assert.match(html, /<strong>3<\/strong> offers each/);
    assert.match(html, /24 hours/);
    assert.match(html, /<strong>2 of 5<\/strong> offers open right now/);
    assert.match(html, /Sending this costs nothing/);
    assert.match(html, /takes no application fee/);
    assert.match(html, /data-endpoint="\/api\/listings\/7\/offer"/);
    assert.match(html, /action="\/listing\/7\/offer"/);
    assert.match(html, /Apply at R6 500/, 'mode both: the listed price stays one click away');
    assertNoPrivateNumbers(html);
  });

test('the form asks for exactly the fields the application keeps, under the same names',
  async () => {
    const html = await render('offer', {
      listing: listingModel(),
      face: {
        can_offer: true, agreed: false, mode: 'offer_only', asking_zar: 6500, period: 'month',
        min_lease_months: 18, max_rounds: 2, turn_hours: 48, suggested: null,
        open: { count: 0, cap: 5 }, ...PRIVATE,
      },
      myApplication: null, applyGate: null,
      values: { rent_zar: 6000, deposit_zar: '', lease_months: '18', move_in_date: '', occupants: '', employment: '', monthly_income: '', message: '' },
      loginUrl: '/login',
    });
    for (const field of ['rent_zar', 'deposit_zar', 'lease_months', 'move_in_date', 'occupants',
      'employment', 'monthly_income', 'message', 'next']) {
      assert.match(html, new RegExp(`name="${field}"`), `the offer body must be a valid apply body too: ${field}`);
    }
    assert.match(html, /min="18"/, 'the listing\'s own lease floor, from the face that was sent');
    assert.match(html, /value="6000"/, 'their last number survives the page, their deposit does not have to');
    assert.match(html, /min="2026-11-01"/, 'they cannot offer to move in before the place is free');
    assert.equal(html.includes('Apply at'), false, 'an offer-only unit has no listed-price escape');
    assertNoPrivateNumbers(html);
  });

test('a seeker with a profile gets their own sentence written for them, and no street in it',
  async () => {
    const html = await render('offer', {
      listing: listingModel(),
      face: {
        can_offer: true, agreed: false, mode: 'both', asking_zar: 6500, period: 'month',
        min_lease_months: 12, max_rounds: 3, turn_hours: 24, suggested: { low: 5200, high: 6500 },
        open: { count: 0, cap: 5 },
      },
      myApplication: { id: 90, status: 'pending', statusLabel: 'Pending', isPending: true },
      applyGate: {
        ready: true,
        defaults: {
          first_name: 'Thandi', employment: 'a nurse', monthly_income: '22000', occupants: 2,
          street_number: '22b', street_name: 'Blandford Mews', suburb: 'Woodstock', city: 'Cape Town',
        },
      },
      values: { rent_zar: '', deposit_zar: '', lease_months: '', move_in_date: '', occupants: '', employment: '', monthly_income: '', message: '' },
      loginUrl: '/login',
    });
    assert.match(html, /I am Thandi/);
    assert.match(html, /I work as a nurse/);
    assert.match(html, /Our household income is R 22000 a month/);
    assert.match(html, /We are 2 people moving in/);
    assert.equal(html.includes('Blandford Mews'), false,
      '§4: the landlord sees the area, and the street reaches them only through the disclosure');
    assert.equal(html.includes('22b'), false, 'not even the number on its own');
    assert.match(html, /You already applied for this place/);
    assert.match(html, /attached to it rather than starting a second one/);
    assert.match(html, /\/applications\/90/);
  });

test('a seeker whose income is one does not get "1 people moving in"', async () => {
  const html = await render('offer', {
    listing: listingModel(),
    face: {
      can_offer: true, agreed: false, mode: 'both', asking_zar: 6500, period: 'month',
      min_lease_months: 12, max_rounds: 3, turn_hours: 24, suggested: null, open: { count: 0, cap: 5 },
    },
    myApplication: null,
    applyGate: { ready: true, defaults: { first_name: '', employment: '', monthly_income: '', occupants: 1 } },
    values: { rent_zar: '', deposit_zar: '', lease_months: '', move_in_date: '', occupants: '', employment: '', monthly_income: '', message: '' },
    loginUrl: '/login',
  });
  assert.match(html, /We are 1 person moving in/);
  assert.equal(html.includes('I am .'), false, 'a profile with no first name says nothing about one');
  assert.equal(html.includes('Our household income'), false);
});

test('the deposit placeholder is twice the asking rent, and the listing\'s own deposit is named',
  async () => {
    const html = await render('offer', {
      listing: listingModel({ deposit_zar: '6500.00' }),
      face: {
        can_offer: true, agreed: false, mode: 'both', asking_zar: 6500, period: 'month',
        min_lease_months: 12, max_rounds: 3, turn_hours: 24, suggested: null, open: { count: 0, cap: 5 },
      },
      myApplication: null, applyGate: null,
      values: { rent_zar: '', deposit_zar: '', lease_months: '', move_in_date: '', occupants: '', employment: '', monthly_income: '', message: '' },
      loginUrl: '/login',
    });
    assert.match(html, /placeholder="e\.g\. 13000"/);
    assert.match(html, /The listing asks R6 500/);
    assert.match(html, /offering a bigger deposit is how a lower rent gets taken seriously/);
  });

test('a listing with no deposit stated says so instead of showing an empty amount', async () => {
  const html = await render('offer', {
    listing: listingModel({ deposit_zar: null }),
    face: {
      can_offer: true, agreed: false, mode: 'both', asking_zar: 6500, period: 'month',
      min_lease_months: 12, max_rounds: 3, turn_hours: 24, suggested: null, open: { count: 0, cap: 5 },
    },
    myApplication: null, applyGate: null,
    values: { rent_zar: '', deposit_zar: '', lease_months: '', move_in_date: '', occupants: '', employment: '', monthly_income: '', message: '' },
    loginUrl: '/login',
  });
  assert.match(html, /The listing asks not to specify/);
  assert.match(html, /Deposit on the listing<\/dt><dd>Not stated/);
});

// ============================================================ the list of threads

const listThread = (over = {}) => ({
  id: 41, listing_id: 7, status: 'awaiting_landlord', live: true, rounds: 1, max_rounds: 3,
  offer_count: 1,
  your_turn: false, can_counter: false, hours_left: 22, waiting_on: 'the landlord',
  seeker_area: 'Klipfontein',
  listing: { id: 7, title: 'Bright flat in Woodstock', city: 'Woodstock', rent_zar: 6500 },
  open_offer: { rent_zar: 6000, deposit_zar: 6000, lease_months: 12, move_in_date: '2026-11-01' },
  application: { id: 90, status: 'pending', agreed_rent_zar: null, quoted_rent_zar: 6500 },
  holding_fee: { amount_zar: 500, paid: false, charge_id: null },
  ...over,
});

test('the offers list distinguishes "nothing yet" from "the landlord service is not answering"',
  async () => {
    const down = await render('offers', { threads: [], open: null, unavailable: true });
    assert.match(down, /Not showing right now/);
    assert.match(down, /Nothing about them\s*has changed/);
    assert.equal(down.includes('No offers yet'), false,
      'an outage printed as an empty list tells a seeker with three offers that they have none');

    const empty = await render('offers', { threads: [], open: { count: 0, cap: 5 }, unavailable: false });
    assert.match(empty, /No offers yet/);
    assert.match(empty, /Make an offer/);
  });

test('a list says whose turn it is, what the number comes to, and how many slots are left',
  async () => {
    const html = await render('offers', {
      unavailable: false,
      open: { count: 4, cap: 5 },
      threads: [
        listThread(),
        listThread({
          id: 42, listing_id: 8, status: 'awaiting_applicant', your_turn: true, can_counter: true,
          waiting_on: 'you',
          listing: { id: 8, title: 'Room in Observatory', city: 'Observatory', rent_zar: 4200 },
          open_offer: { rent_zar: 4000, deposit_zar: null, lease_months: 6, move_in_date: null },
        }),
        listThread({
          id: 43, listing_id: 9, status: 'accepted', live: false,
          listing: { id: 9, title: 'Flat in Mowbray', city: 'Mowbray', rent_zar: 7000 },
          open_offer: null,
          application: { id: 95, status: 'pending', agreed_rent_zar: 6400, quoted_rent_zar: 7000 },
          holding_fee: { amount_zar: 500, paid: true, charge_id: 4002 },
        }),
      ],
    });
    assert.match(html, /4 of 5 open/);
    assert.match(html, /With the accommodation provider/);
    assert.match(html, /Your turn/);
    assert.match(html, /Agreed/);
    assert.match(html, /R6 400/);
    assert.match(html, /href="\/offers\/42"/);
    assert.match(html, /R4 000/);
    assertNoPrivateNumbers(html);
  });
