'use strict';

/**
 * The offer state machine of docs/hybrid-pricing-brief.md §4, run end to end against an in-memory
 * stand-in for `applications.negotiation` and `applications.offer`.
 *
 * The stand-in is written from the SQL in `NegotiationRepository`, not from its methods: it
 * reproduces the four facts the database is the only author of — one **live** thread per
 * (listing, applicant), one offer per round, a compare-and-set on the status a caller read, and the
 * `open` offer being the only number a thread answers to. That is what makes these tests worth more
 * than a recording of calls: a rule that only holds while the writes happen in the right order still
 * has to hold here.
 *
 * No Postgres (the portal convention — see `test/application-page.test.js`), and no HTTP: `notify`,
 * `chat` and `pay` are fakes that answer the way their clients do, which is a shape and never a
 * throw. The statement text itself is pinned next door in `test/negotiation-sql.test.js`.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { NegotiationService } = require('../src/services/NegotiationService');
const { HttpError } = require('../src/core/HttpError');
const { Logger } = require('../src/core/Logger');

// This file makes a great many decisions, and the machine logs every one of them.
const REAL_LOG = { info: Logger.info, warn: Logger.warn, debug: Logger.debug };
test.before(() => { Logger.info = () => {}; Logger.warn = () => {}; Logger.debug = () => {}; });
test.after(() => { Object.assign(Logger, REAL_LOG); });

const {
  HOUR, LANDLORD, SEEKER, OTHER_SEEKER, LISTING, APPLICATION,
  world, offer, openThread, appRow, threadRow,
} = require('./helpers/negotiationWorld');

// ============================================================ opening a thread

test('a seeker\u2019s first offer opens a thread on the landlord\u2019s turn and quotes its own number',
  async () => {
    const w = world();
    const result = await w.svc.open({
      listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id,
      payload: offer(), seekerArea: 'Klipfontein',
    });
    assert.equal(result.outcome, 'awaiting_landlord');
    assert.equal(result.decided_by, 'landlord');
    assert.equal(result.charge, null, 'nothing is charged before anybody agrees');

    const thread = threadRow(w, result.thread.id);
    assert.equal(thread.status, 'awaiting_landlord');
    assert.equal(thread.rounds, 1);
    assert.ok(thread.turn_expires_at instanceof Date, 'the reply clock starts at the first offer');
    assert.equal(thread.seeker_area, 'Klipfontein', 'the coarse label, never the street');

    assert.equal(w.store.offers.length, 1);
    assert.equal(w.store.offers[0].round, 1);
    assert.equal(w.store.offers[0].outcome, 'open');
    assert.equal(w.store.offers[0].author_role, 'applicant');

    const application = appRow(w);
    assert.equal(application.quoted_rent_zar, 6000, 'brief §6: what the seeker opened on is recorded');
    assert.equal(application.agreed_rent_zar, null);
    assert.equal(application.price_source, 'listed', 'and a number is not agreed until it is');

    const received = w.log.notices.filter((row) => row.kind === 'offer.received');
    assert.equal(received.length, 1, 'the landlord is told, once');
    assert.equal(received[0].recipient, LANDLORD);
    assert.match(received[0].link, /^\/negotiations\//);
    assert.equal(w.log.cards.length, 1, 'and the thread appears in the conversation they already share');
    assert.equal(w.log.cards[0].kind, 'offer');
    assert.deepEqual(w.log.events.map((row) => row.kind), ['offer.created']);
    assert.equal(w.log.events[0].payload.rent_zar, 6000);
  });

test('a bare offer files the application it hangs off rather than a thread on nothing', async () => {
  const w = world();
  const result = await w.svc.open({
    listingId: LISTING.id, applicantId: OTHER_SEEKER, payload: offer(),
  });
  assert.equal(Number(result.thread.application_id), 100);
  assert.equal(w.store.threads.length, 1);
  const created = appRow(w, 100);
  assert.equal(created.applicant_id, OTHER_SEEKER);
  assert.equal(created.status, 'pending', 'an offer is an application, and the landlord still decides it');
});

test('an offer at or above the auto-accept amount answers itself, and the fee is asked for first',
  async () => {
    const w = world({ listing: { auto_accept_zar: 6000 } });
    const result = await w.svc.open({
      listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id,
      payload: offer({ rent_zar: 6000 }),
    });
    assert.equal(result.outcome, 'accepted');
    assert.equal(result.decided_by, 'auto');
    const thread = threadRow(w, result.thread.id);
    assert.equal(thread.status, 'accepted');
    assert.ok(thread.accepted_at instanceof Date, 'brief §4: the agreement carries its own timestamp');
    assert.equal(thread.turn_expires_at, null, 'and nobody\u2019s turn is left running');

    assert.equal(w.store.offers[0].outcome, 'auto_accepted', 'the history says the rule answered it');
    const application = appRow(w);
    assert.equal(application.agreed_rent_zar, 6000, 'the auto-rule locks the price like a human would');
    assert.equal(application.price_source, 'offer');
    assert.equal(application.status, 'pending', 'brief §2: a number agreed is not a tenancy agreed');

    assert.equal(w.log.holds.length, 1, 'the holding fee is raised the moment a price is agreed');
    assert.equal(w.log.holds[0].requestId, thread.id, 'and it names the thread that raised it');
    assert.equal(w.log.holds[0].metadata.agreed_rent_zar, 6000);
    assert.equal(result.charge.url, 'http://pay.test/c/4001');

    const accepted = w.log.notices.filter((row) => row.kind === 'offer.accepted');
    assert.equal(accepted.length, 2, 'both chairs are told');
    assert.equal(accepted[0].link, 'http://pay.test/c/4001',
      'the seeker\u2019s bell goes to checkout when there is a checkout to go to');
    assert.equal(w.log.cards[0].kind, 'offer_outcome');
    assert.equal(w.log.cards[0].payload.outcome, 'auto_accepted');
    assert.equal(w.log.cards[0].senderId, SEEKER, 'the card speaks as the person who did the thing');
  });

test('no auto-accept set means the asking price is the auto-accept', async () => {
  const w = world();
  const at = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id,
    payload: offer({ rent_zar: 6500 }),
  });
  assert.equal(at.outcome, 'accepted', 'an offer at the number on the page needs no discussion');
  const below = await w.svc.open({
    listingId: LISTING.id, applicantId: OTHER_SEEKER, payload: offer({ rent_zar: 6400 }),
  });
  assert.equal(below.outcome, 'awaiting_landlord');
});

test('an offer under the private floor is refused on the spot, and the floor is never named',
  async () => {
    const w = world({ listing: { price_floor_zar: 5000, auto_accept_zar: 6200 } });
    const result = await w.svc.open({
      listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id,
      payload: offer({ rent_zar: 4800 }),
    });
    assert.equal(result.outcome, 'rejected');
    assert.equal(result.decided_by, 'auto');
    assert.equal(threadRow(w, result.thread.id).status, 'rejected');
    assert.equal(w.store.offers[0].outcome, 'auto_rejected');
    assert.equal(appRow(w).agreed_rent_zar, null, 'a refused number is not agreed');
    assert.equal(w.log.holds.length, 0, 'and it is not charged for either');

    const words = JSON.stringify(w.log.notices) + JSON.stringify(w.log.cards);
    assert.equal(words.includes('5000'), false, 'the private floor is in no sentence the platform says');
    assert.equal(/5 ?000/.test(words), false);
    const rejected = w.log.notices.find((row) => row.kind === 'offer.rejected');
    assert.equal(rejected.recipient, SEEKER, 'only the seeker is told their own number was refused');
    assert.match(rejected.vars.reason, /outside the landlord/);
    assert.match(w.log.cards[0].body, /outside the range/);
  });

test('the floor is refused before the ceiling is tried, so a low bid cannot accept itself', () => {
  const rules = { asking: 6500, floor: 5000, autoAccept: 4500, autoReject: 5000, maxRounds: 3, turnHours: 24 };
  assert.equal(NegotiationService.autoDecision(4800, rules), 'auto_rejected',
    'the schema CHECK makes this combination illegal while the columns exist, and the rule must not '
    + 'lean on a constraint');
  assert.equal(NegotiationService.autoDecision(7000, { ...rules, autoAccept: 6000 }), 'auto_accepted');
  assert.equal(NegotiationService.autoDecision(5500,
    { asking: 6500, floor: 5000, autoAccept: 6000, autoReject: null }), null);
  assert.equal(NegotiationService.autoDecision(4900,
    { asking: 6500, floor: null, autoAccept: 6000, autoReject: 5000 }), 'auto_rejected',
  'an explicit auto-reject works when no floor is set');
  assert.equal(NegotiationService.autoDecision(0, rules), null, 'a zero is a validator problem, not a rule');
});

// ============================================================ one thread per pair

test('a double press is one thread, one offer, and an apology-free answer', async () => {
  const w = world();
  const first = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  const again = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  assert.equal(w.store.threads.length, 1);
  assert.equal(w.store.offers.length, 1, 'the second press does not spend a round');
  assert.equal(again.thread.id, first.thread.id);
  assert.equal(again.duplicate, true);
  assert.equal(again.outcome, 'awaiting_landlord');
  assert.equal(w.log.notices.length, 1, 'and the landlord is told once, not twice');
});

test('an agreed pair cannot be bid on again: the thread that settled it is the answer', async () => {
  const w = world({ listing: { auto_accept_zar: 6000 } });
  const first = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id,
    payload: offer({ rent_zar: 6000 }),
  });
  assert.equal(first.outcome, 'accepted');

  await assert.rejects(() => w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id,
    payload: offer({ rent_zar: 5500 }),
  }), (err) => err.status === 409 && /already have an agreed rent/.test(err.message));

  assert.equal(w.store.threads.length, 1,
    'the partial index would have allowed this: the settled thread is not live and the application is '
    + 'deliberately still pending, so the read that stops it belongs to the machine');
  assert.equal(appRow(w).agreed_rent_zar, 6000, 'and the locked price was not rewritten by the refusal');
});

test('an application the landlord already answered is not a door back in by way of an offer',
  async () => {
    const w = world({ application: { status: 'rejected' } });
    await assert.rejects(() => w.svc.open({
      listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
    }), (err) => err.status === 409 && /already rejected/.test(err.message));
    assert.equal(w.store.threads.length, 0, 'nothing is written for a thread that can never be agreed');
  });

test('the open-offer cap is asked before anything is filed, and a thread on this unit is not counted',
  async () => {
    const w = world({
      config: { maxOpenOffers: 1 },
      otherListing: { id: 21, title: 'Room in Woodstock' },
      extraApplications: [{ id: 90, listing_id: 21 }],
      threads: [{
        id: 30, listing_id: 21, applicant_id: SEEKER, landlord_id: LANDLORD, application_id: 90,
        seeker_area: '', status: 'awaiting_landlord', rounds: 1,
        turn_expires_at: new Date(Date.now() + HOUR), holding_fee_charge_id: null,
        accepted_at: null, created_at: new Date(), updated_at: new Date(),
      }],
    });

    await assert.rejects(() => w.svc.open({
      listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
    }), (err) => err.status === 409 && /caps it at 1/.test(err.message));
    assert.equal(w.store.threads.length, 1, 'the refusal costs no thread and no application');

    const again = await w.svc.open({
      listingId: 21, applicantId: SEEKER, applicationId: 90, payload: offer(),
    });
    assert.equal(again.duplicate, true,
      'answering the thread they already have is not starting another, so the cap cannot block it');
    assert.equal(again.outcome, 'awaiting_landlord');
  });

test('a lease shorter than the unit\u2019s minimum comes back as a field on the form, not a thread',
  async () => {
    const w = world();
    await assert.rejects(() => w.svc.open({
      listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id,
      payload: offer({ lease_months: 6 }),
    }), (err) => {
      // 422 `validation_failed` is how portal sends a field error back for the form to redraw;
      // a 400 here would read to web as "the request was malformed", which has no field to show.
      assert.equal(err.status, 422);
      assert.equal(err.code, 'validation_failed');
      assert.match(err.details.lease_months, /at least 12 months/);
      return true;
    });
    assert.equal(w.store.threads.length, 0);
  });

test('an offer for a landlord outside the rollout, or a fixed-price unit, is refused where it is made',
  async () => {
    const off = world({ hybridOff: true });
    await assert.rejects(() => off.svc.open({
      listingId: LISTING.id, applicantId: SEEKER, payload: offer(),
    }), (err) => err.status === 403);

    const fixed = world({ listing: { pricing_mode: 'fixed' } });
    await assert.rejects(() => fixed.svc.open({
      listingId: LISTING.id, applicantId: SEEKER, payload: offer(),
    }), (err) => err.status === 409 && /fixed rent/.test(err.message));

    assert.equal(off.store.threads.length, 0);
    assert.equal(fixed.store.threads.length, 0);
  });

// ============================================================ whose turn is it

test('a landlord\u2019s yes locks the price on the application and still leaves the tenancy to decide',
  async () => {
    const w = world();
    const opened = await w.svc.open({
      listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id,
      payload: offer({ rent_zar: 6100 }),
    });
    const result = await w.svc.landlordDecide(LANDLORD, opened.thread.id, { action: 'accept' },
      { id: LANDLORD, role: 'landlord' });

    assert.equal(result.outcome, 'accepted');
    assert.equal(result.decided_by, 'landlord');
    const thread = threadRow(w, opened.thread.id);
    assert.equal(thread.status, 'accepted');
    assert.ok(thread.accepted_at);
    assert.equal(w.store.offers[0].outcome, 'accepted', 'the number that was on the table is closed');
    assert.equal(appRow(w).agreed_rent_zar, 6100, 'the open offer\u2019s rent, not the listing\u2019s');
    assert.equal(appRow(w).status, 'pending', 'and the landlord has agreed a price, not a person');
    assert.equal(w.log.holds.length, 1);
    assert.equal(w.log.notices.filter((row) => row.kind === 'offer.accepted').length, 2);
  });

test('a landlord\u2019s decline carries their own sentence to the seeker', async () => {
  const w = world();
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  const result = await w.svc.landlordDecide(LANDLORD, opened.thread.id,
    { action: 'decline', note: 'We are going with someone who can start sooner.' },
    { id: LANDLORD, role: 'landlord' });
  assert.equal(result.outcome, 'rejected');
  assert.equal(appRow(w).agreed_rent_zar, null);
  assert.equal(w.log.holds.length, 0);
  const rejected = w.log.notices.find((row) => row.kind === 'offer.rejected');
  assert.equal(rejected.recipient, SEEKER);
  assert.match(rejected.vars.reason, /start sooner/);
  const card = w.log.cards.find((row) => row.payload.outcome === 'rejected');
  assert.match(card.body, /declined/);
  assert.match(card.body, /start sooner/, 'the note is in the transcript too, not only in the bell');
});

test('answering the same thread twice decides once', async () => {
  const w = world();
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  await w.svc.landlordDecide(LANDLORD, opened.thread.id, { action: 'accept' },
    { id: LANDLORD, role: 'landlord' });
  await assert.rejects(() => w.svc.landlordDecide(LANDLORD, opened.thread.id, { action: 'accept' },
    { id: LANDLORD, role: 'landlord' }), (err) => err.status === 409);
  assert.equal(w.log.holds.length, 1, 'a second press would otherwise have meant a second fee');
});

test('walk away is open on either turn, and an answer is only open on one\u2019s own', async () => {
  const w = world();
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  for (const action of ['accept', 'counter']) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(() => w.svc.applicantRespond(SEEKER, opened.thread.id,
      action === 'counter' ? { action, rent_zar: 5800 } : { action }, { id: SEEKER, role: 'seeker' }),
    (err) => err.status === 409 && /waiting on the landlord/.test(err.message), action);
  }
  // But the door out is theirs whatever the turn, because the cap would otherwise be a trap.
  const withdrawn = await w.svc.applicantRespond(SEEKER, opened.thread.id, { action: 'withdraw' },
    { id: SEEKER, role: 'seeker' });
  assert.equal(withdrawn.outcome, 'withdrawn');
  assert.equal(threadRow(w, opened.thread.id).status, 'withdrawn');
  assert.equal(w.store.offers[0].outcome, 'withdrawn');
  assert.equal(appRow(w).quoted_rent_zar, 6000, 'what they opened on stays on the record');
  assert.equal(appRow(w).agreed_rent_zar, null);
  const told = w.log.notices.find((row) => row.kind === 'offer.rejected');
  assert.equal(told.recipient, LANDLORD, 'the landlord is told the number they were holding is gone');
  assert.match(told.vars.reason, /withdrew the offer/);
});

test('a landlord cannot answer a thread the seeker has not answered yet', async () => {
  const w = world();
  const id = openThread(w, { status: 'awaiting_applicant', rounds: 2, rent: 6200 });
  await assert.rejects(() => w.svc.landlordDecide(LANDLORD, id, { action: 'accept' },
    { id: LANDLORD, role: 'landlord' }),
  (err) => err.status === 409 && /waiting on the applicant/.test(err.message));
  assert.equal(threadRow(w, id).status, 'awaiting_applicant');
  assert.equal(w.log.holds.length, 0,
    'and certainly no holding fee for a number the seeker never accepted');
});

test('a thread that has closed cannot be reopened by either chair', async () => {
  const w = world();
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  await w.svc.applicantRespond(SEEKER, opened.thread.id, { action: 'withdraw' },
    { id: SEEKER, role: 'seeker' });
  const attempts = [
    ['withdraw', () => w.svc.applicantRespond(SEEKER, opened.thread.id, { action: 'withdraw' }, { id: SEEKER })],
    ['accept', () => w.svc.applicantRespond(SEEKER, opened.thread.id, { action: 'accept' }, { id: SEEKER })],
    ['landlord accept', () => w.svc.landlordDecide(LANDLORD, opened.thread.id, { action: 'accept' }, { id: LANDLORD })],
  ];
  for (const [name, run] of attempts) {
    // eslint-disable-next-line no-await-in-loop
    await assert.rejects(run, (err) => err.status === 409 && /already withdrawn/.test(err.message), name);
  }
});

// ============================================================ the counter path

test('a counter settles the number it answers and hands the turn to the other chair', async () => {
  const w = world();
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  const countered = await w.svc.landlordDecide(LANDLORD, opened.thread.id,
    { action: 'counter', rent_zar: 6200, lease_months: 12 }, { id: LANDLORD, role: 'landlord' });

  assert.equal(countered.outcome, 'awaiting_applicant');
  assert.equal(countered.decided_by, 'applicant', 'the answer is now being asked of the seeker');
  const thread = threadRow(w, opened.thread.id);
  assert.equal(thread.rounds, 2);
  assert.equal(thread.turn_expires_at > new Date(), true, 'and a fresh clock starts for the seeker');
  assert.equal(w.store.offers[0].outcome, 'countered', 'the number it answers stops being on the table');
  assert.equal(w.store.offers.length, 2);
  assert.equal(w.store.offers[1].author_role, 'landlord');
  assert.equal(appRow(w).agreed_rent_zar, null, 'a counter is a question, not an agreement');
  assert.equal(appRow(w).quoted_rent_zar, 6000, 'and it does not rewrite what the seeker opened on');

  const told = w.log.notices.find((row) => row.kind === 'offer.countered');
  assert.equal(told.recipient, SEEKER);
  assert.equal(told.vars.offer_rent, 'R6 200');
  assert.equal(told.vars.other_party_name, 'Dawn Estate Agents');

  // The seeker takes it: the number that is agreed is the landlord's counter, not the first offer.
  const accepted = await w.svc.applicantRespond(SEEKER, opened.thread.id, { action: 'accept' },
    { id: SEEKER, role: 'seeker' });
  assert.equal(accepted.outcome, 'accepted');
  assert.equal(appRow(w).agreed_rent_zar, 6200);
});

test('a seeker counter at or above the auto-accept amount is answered by the rule, not the landlord',
  async () => {
    const w = world({ listing: { auto_accept_zar: 6150 } });
    const opened = await w.svc.open({
      listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
    });
    await w.svc.landlordDecide(LANDLORD, opened.thread.id, { action: 'counter', rent_zar: 6200 },
      { id: LANDLORD, role: 'landlord' });
    const result = await w.svc.applicantRespond(SEEKER, opened.thread.id,
      { action: 'counter', rent_zar: 6150 }, { id: SEEKER, role: 'seeker' });
    assert.equal(result.outcome, 'accepted');
    assert.equal(result.decided_by, 'auto');
    assert.equal(appRow(w).agreed_rent_zar, 6150, 'the seeker\u2019s own number is the agreed one');
    assert.equal(w.log.holds.length, 1);
  });

test('a landlord\u2019s own counter is never auto-accepted, however generous it is', async () => {
  // The rule sits *above* the seeker's number on purpose: an auto-accept line the first offer
  // already cleared would close the thread before the landlord ever gets a turn, and the
  // landlord's counter would be testing nothing. So the offer at 6 000 stays open, and the
  // counter at 6 400 is the first number that crosses the line.
  const w = world({ listing: { auto_accept_zar: 6300 } });
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  assert.equal(opened.outcome, 'awaiting_landlord');
  const result = await w.svc.landlordDecide(LANDLORD, opened.thread.id,
    { action: 'counter', rent_zar: 6400 }, { id: LANDLORD, role: 'landlord' });
  assert.equal(result.outcome, 'awaiting_applicant',
    'the rule answers an offer; it does not answer the number the landlord chose to put down');
  assert.equal(w.log.holds.length, 0, 'and no fee is raised against a number nobody agreed to');
  assert.equal(appRow(w).agreed_rent_zar, null, 'the application is not locked to the landlord\u2019s own figure');
});

test('a counter under the floor is refused, and the thread keeps the round it had', async () => {
  const w = world({ listing: { price_floor_zar: 5500 } });
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  await w.svc.landlordDecide(LANDLORD, opened.thread.id, { action: 'counter', rent_zar: 6200 },
    { id: LANDLORD, role: 'landlord' });
  await assert.rejects(() => w.svc.applicantRespond(SEEKER, opened.thread.id,
    { action: 'counter', rent_zar: 5000 }, { id: SEEKER, role: 'seeker' }),
  (err) => err.status === 409 && /outside the range/.test(err.message));
  assert.equal(threadRow(w, opened.thread.id).rounds, 2, 'a refused bid does not spend a round');
  assert.equal(w.store.offers.length, 2);
  assert.equal(w.log.notices.length, 2, 'and nobody is told anything about it');
});

test('the last round can be accepted or walked away from, but not countered again', async () => {
  const w = world();
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  await w.svc.counter(opened.thread.id, 'landlord', LANDLORD, { rent_zar: 6300 });
  await w.svc.counter(opened.thread.id, 'applicant', SEEKER, { rent_zar: 6200 });
  assert.equal(threadRow(w, opened.thread.id).rounds, 3);

  await assert.rejects(() => w.svc.counter(opened.thread.id, 'landlord', LANDLORD, { rent_zar: 6250 }),
    (err) => err.status === 409 && /last round/.test(err.message) && /R6 200/.test(err.message));
  assert.equal(w.store.offers.length, 3,
    'the UNIQUE (negotiation_id, round) never gets the chance to say it in a constraint code');

  const accepted = await w.svc.landlordDecide(LANDLORD, opened.thread.id, { action: 'accept' },
    { id: LANDLORD, role: 'landlord' });
  assert.equal(accepted.outcome, 'accepted', 'the cap closes the argument, not the thread');
  assert.equal(appRow(w).agreed_rent_zar, 6200);
});

// ============================================================ the clock

test('a lapsed turn settles itself the first time anybody looks, and only that time', async () => {
  const w = world();
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  threadRow(w, opened.thread.id).turn_expires_at = new Date(Date.now() - HOUR);

  const read = await w.svc.getForLandlord(LANDLORD, opened.thread.id);
  assert.equal(read.status, 'expired');
  assert.equal(read.live, false);
  assert.equal(w.store.offers[0].outcome, 'expired');
  assert.equal(threadRow(w, opened.thread.id).turn_expires_at, null);

  const told = w.log.notices.filter((row) => row.kind === 'offer.expired');
  assert.equal(told.length, 1, 'the seeker is told once that nobody answered in time');
  assert.equal(told[0].recipient, SEEKER, 'and it is the party that was waiting, not the one that ran out');

  const again = await w.svc.getForApplicant(SEEKER, opened.thread.id);
  assert.equal(again.status, 'expired');
  assert.equal(w.log.notices.filter((row) => row.kind === 'offer.expired').length, 1,
    'expiry is evaluated on read, so the second reader must not announce it again');
  assert.equal(w.log.cards.length, 2, 'received, then expired \u2014 one card per moment');
});

test('a seeker\u2019s own lapsed counter closes the thread when they next open it', async () => {
  const w = world();
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  await w.svc.counter(opened.thread.id, 'landlord', LANDLORD, { rent_zar: 6300 });
  threadRow(w, opened.thread.id).turn_expires_at = new Date(Date.now() - 60000);

  const list = await w.svc.forApplicant(SEEKER);
  assert.equal(list[0].status, 'expired');
  const told = w.log.notices.find((row) => row.kind === 'offer.expired');
  assert.equal(told.recipient, LANDLORD, 'the landlord was the one still waiting to be answered');
});

test('an expiry on a list page settles every thread it shows, so a badge can never be a lie',
  async () => {
    const w = world({
      threads: [{
        id: 60, listing_id: LISTING.id, applicant_id: SEEKER, landlord_id: LANDLORD,
        application_id: APPLICATION.id, seeker_area: '', status: 'awaiting_applicant', rounds: 2,
        turn_expires_at: new Date(Date.now() - 1000), holding_fee_charge_id: null,
        accepted_at: null, created_at: new Date(), updated_at: new Date(),
      }, {
        id: 61, listing_id: LISTING.id, applicant_id: OTHER_SEEKER, landlord_id: LANDLORD,
        application_id: APPLICATION.id, seeker_area: '', status: 'awaiting_landlord', rounds: 1,
        turn_expires_at: new Date(Date.now() + 24 * HOUR), holding_fee_charge_id: null,
        accepted_at: null, created_at: new Date(), updated_at: new Date(),
      }],
    });
    const rows = await w.svc.forLandlord(LANDLORD);
    assert.deepEqual(rows.map((row) => [String(row.id), row.status]),
      [['60', 'expired'], ['61', 'awaiting_landlord']]);
    assert.equal(w.log.notices.filter((row) => row.kind === 'offer.expired').length, 1);
  });

test('a thread with no deadline is never expired, whoever reads it', async () => {
  const w = world();
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  threadRow(w, opened.thread.id).turn_expires_at = null;
  const read = await w.svc.getForLandlord(LANDLORD, opened.thread.id);
  assert.equal(read.status, 'awaiting_landlord');
  assert.equal(read.expired, false);
  assert.equal(read.hours_left, 0, 'and the page says nothing about a clock that does not exist');
});

// ============================================================ the holding fee and the peers

test('a holding fee is raised once against a thread, however many times it is asked for', async () => {
  const w = world({ listing: { auto_accept_zar: 6000 } });
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id,
    payload: offer({ rent_zar: 6000 }),
  });
  const stamped = threadRow(w, opened.thread.id).holding_fee_charge_id;
  assert.equal(String(stamped), '4001', 'the charge is stamped on the thread that raised it');

  const again = await w.svc.chargeHoldingFee(opened.thread.id);
  assert.equal(w.log.holds.length, 1, 'a seeker must never be asked to pay for the same weekend twice');
  assert.equal(again.charge.reused, true);
  assert.equal(again.charge.id, String(stamped));
});

test('a thread stays agreed when payments is not answering', async () => {
  const w = world({ payMode: 'down' });
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  const result = await w.svc.landlordDecide(LANDLORD, opened.thread.id, { action: 'accept' },
    { id: LANDLORD, role: 'landlord' });
  assert.equal(result.outcome, 'accepted', 'the agreement is the landlord\u2019s answer, not a payment');
  assert.equal(result.charge, null);
  assert.equal(threadRow(w, opened.thread.id).holding_fee_charge_id, null);

  const told = w.log.notices.find((row) => row.kind === 'offer.accepted' && row.recipient === SEEKER);
  assert.match(told.link, /^http:\/\/accofinder\.test\/negotiations\//,
    'the bell then goes to the thread page, which says the fee is unavailable, rather than to a '
    + 'checkout that was never made');
});

test('a peer that is not wired at all costs the fee and nothing else', async () => {
  const w = world({ pay: null });
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  const result = await w.svc.landlordDecide(LANDLORD, opened.thread.id, { action: 'accept' },
    { id: LANDLORD, role: 'landlord' });
  assert.equal(result.outcome, 'accepted');
  assert.equal(result.thread.holding_fee.paid, false);
  assert.equal(result.thread.holding_fee.amount_zar, 500, 'the page can still name the fee it cannot raise');
});

test('a notification engine that is down does not turn a decision into a 502', async () => {
  const w = world({ notifyMode: 'down', chatMode: 'no_conversation' });
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  const result = await w.svc.landlordDecide(LANDLORD, opened.thread.id, { action: 'accept' },
    { id: LANDLORD, role: 'landlord' });
  assert.equal(result.outcome, 'accepted');
  assert.equal(threadRow(w, opened.thread.id).status, 'accepted');
  assert.equal(w.log.notices.length, 0);
  assert.equal(w.log.cards.length, 0);
});

test('a first offer with no conversation yet simply has nowhere to be put', async () => {
  const w = world({ chatMode: 'no_conversation' });
  const result = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  assert.equal(result.outcome, 'awaiting_landlord');
  assert.equal(w.log.notices.length, 1, 'the bell still goes: chat owns that route, not this service');
});

test('names come from the identity service, and a silent one does not lose the notice', async () => {
  const w = world({ identityDown: true });
  const result = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  assert.equal(result.thread.applicant.name, `User #${SEEKER}`, 'the fallback is a label, not a blank');
  assert.match(w.log.cards[0].body, new RegExp(`User #${SEEKER} offered R6 000`));
});

// ============================================================ what each chair is shown

test('the seeker\u2019s shape has no private numbers, the landlord\u2019s has all three', async () => {
  const w = world({ listing: { price_floor_zar: 5000, auto_accept_zar: 6200, auto_reject_zar: 5100 } });
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id,
    payload: offer(), seekerArea: 'Klipfontein',
  });
  const seekerView = await w.svc.getForApplicant(SEEKER, opened.thread.id);
  assert.equal(seekerView.listing.price_floor_zar, undefined,
    'a seeker who can read the floor knows exactly how low to bid');
  assert.equal(seekerView.listing.auto_accept_zar, undefined);
  assert.equal(seekerView.listing.auto_reject_zar, undefined);
  assert.equal(JSON.stringify(seekerView).includes('5000'), false);
  assert.equal(seekerView.listing.rent_zar, 6500, 'the asking price is theirs to see');
  assert.equal(seekerView.your_turn, false);
  assert.equal(seekerView.can_accept, false);
  assert.equal(seekerView.can_counter, false);
  assert.equal(seekerView.waiting_on, 'the landlord');

  const landlordView = await w.svc.getForLandlord(LANDLORD, opened.thread.id);
  assert.equal(landlordView.listing.price_floor_zar, 5000);
  assert.equal(landlordView.listing.auto_accept_zar, 6200);
  assert.equal(landlordView.your_turn, true);
  assert.equal(landlordView.can_counter, true);
  assert.equal(landlordView.rounds_left, 2);
  assert.equal(landlordView.open_offer.rent_zar, 6000);
  assert.equal(landlordView.seeker_area, 'Klipfontein', 'the suburb, and no street anywhere on the row');
});

test('a closed thread reads the agreed number off the application, because it has no open offer',
  async () => {
    const w = world({ listing: { auto_accept_zar: 6000 } });
    const opened = await w.svc.open({
      listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id,
      payload: offer({ rent_zar: 6000 }),
    });
    const view = await w.svc.getForApplicant(SEEKER, opened.thread.id);
    assert.equal(view.open_offer, null,
      'the offer stopped being open inside the transaction that agreed it');
    assert.equal(view.application.agreed_rent_zar, 6000);
    assert.equal(view.application.quoted_rent_zar, 6000);
    assert.equal(view.offers.length, 1);
    assert.equal(view.offers[0].outcome, 'auto_accepted', 'brief §4: an agreed price shows its history');
    assert.equal(view.hours_left, 0);
    assert.equal(view.can_accept, false);
    assert.ok(view.accepted_at, 'and the moment it was agreed is on the row');
  });

test('another seeker\u2019s thread is not readable, from either chair', async () => {
  const w = world();
  const opened = await w.svc.open({
    listingId: LISTING.id, applicantId: SEEKER, applicationId: APPLICATION.id, payload: offer(),
  });
  await assert.rejects(() => w.svc.getForApplicant(OTHER_SEEKER, opened.thread.id),
    (err) => err.status === 404);
  await assert.rejects(() => w.svc.getForLandlord(99, opened.thread.id), (err) => err.status === 404);
  const outsider = await w.svc.forApplicant(OTHER_SEEKER);
  assert.deepEqual(outsider, [], 'and a list never shows a thread that is not the reader\u2019s');
});

test('the suggested band is built from the asking price, and only for a unit that can be offered on',
  () => {
    const w = world();
    const negotiable = w.svc.pricingFor({ ...LISTING, pricing_mode: 'negotiable' });
    assert.equal(negotiable.can_offer, true);
    assert.deepEqual(negotiable.suggested, { low: 6200, high: 6500 },
      'the tier\u2019s own window off the asking price, rounded to a number a person would type');
    assert.equal(negotiable.price_floor_zar, undefined, 'and no private column rides out on the hint');

    const budget = w.svc.pricingFor({ ...LISTING, pricing_mode: 'negotiable', pricing_tier: 'budget' });
    assert.deepEqual(budget.suggested, { low: 5200, high: 6500 },
      'and the hint is the tier\u2019s: a 20%-window Budget unit is hinted from further back');

    const both = w.svc.pricingFor({ ...LISTING, pricing_mode: 'both' });
    assert.equal(both.can_offer, true, 'brief §2: both means a seeker is offered Apply and Make an offer');
    const fixed = w.svc.pricingFor({ ...LISTING, pricing_mode: 'fixed' });
    assert.equal(fixed.can_offer, false);
    assert.equal(fixed.suggested, null);

    assert.equal(w.svc.pricingFor({ ...LISTING, landlord_id: 99 }).can_offer, false,
      'the flag on its own is not a rollout: the allowlist is the landlord');
    assert.equal(NegotiationService.suggestedFloor(1200), 1150,
      'no tier on the row is the schema\u2019s own default tier, not a sixth window');
    assert.equal(NegotiationService.suggestedFloor(1200, 'flexible'), 900);
    assert.equal(NegotiationService.suggestedFloor(30), 50, 'a hint never rounds down to nothing');
    assert.equal(NegotiationService.suggestedFloor(0), 0);
  });

// ============================================================ the pricing screen

test('a pricing save for a landlord off the rollout is written back as a fixed rent', async () => {
  const w = world({ hybridOff: true });
  await w.svc.savePricing(99, LISTING.id, { pricing_mode: 'negotiable', price_floor_zar: 5000 });
  assert.equal(w.log.saved.body.pricing_mode, 'fixed',
    'a listing nobody will answer cannot ask for offers, even from its own landlord\u2019s screen');
});

test('a section save carries the rest of the unit with it, and leaves the fields silence keeps safe',
  async () => {
    const w = world();
    await w.svc.savePricing(LANDLORD, LISTING.id, {
      pricing_mode: 'negotiable', auto_accept_zar: 6200, max_offer_rounds: 2,
    });
    const body = w.log.saved.body;
    for (const field of NegotiationService.CARRY_FIELDS) {
      assert.ok(field in body,
        `${field} has to travel with a section save or the validator writes nothing over it`);
    }
    assert.equal(body.title, LISTING.title);
    assert.equal(body.rent_zar, 6500, 'the asking price travels so the floor rule has something to measure');
    for (const silent of ['available_from', 'property_id', 'approval_channels', 'amenities',
      'photos', 'status']) {
      assert.equal(silent in body, false,
        `${silent} is deliberately not reposted by a pricing screen`);
    }
    assert.equal(body.pricing_mode, 'negotiable');
    assert.equal(body.max_offer_rounds, 2);
    assert.equal(w.log.saved.options.mode, 'draft', 'one section, not the whole listing form');
  });

test('a pricing screen without the listing module says so instead of half-saving', async () => {
  const w = world({ listingService: false });
  await assert.rejects(() => w.svc.savePricing(LANDLORD, LISTING.id, { pricing_mode: 'negotiable' }),
    (err) => err.status === 409 && /not wired/.test(err.message));
});
