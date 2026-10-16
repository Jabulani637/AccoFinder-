'use strict';

/**
 * Brief §4's other reply style: *"Landlords choose a style: reply as offers arrive, or collect offers
 * for 48 hours and choose the best."* (docs/hybrid-pricing-brief.md.)
 *
 * What this file pins is the part a scheduler would have owned on a bigger platform: nothing here
 * runs on a timer, because a B1 App Service sleeps between requests. The window's end is a fact the
 * data answers (`collecting` / `collect_due`, both derived from Postgres's clock in
 * `NegotiationRepository.SELECT_SQL`), the first read after it passes is what evaluates the queue,
 * and the claim that lets exactly one of those readers do it is the compare-and-set in
 * `startTurnAfterCollection`. So the assertions below are mostly about *when* a rule is allowed to
 * speak and how many times it may speak:
 *
 *   - an offer that clears auto-accept waits, and waits with no turn clock on it at all — a 24-hour
 *     deadline inside a 48-hour window would expire the seeker's offer while the landlord is still,
 *     correctly, waiting for more of them;
 *   - a read inside the window changes nothing;
 *   - the first read outside it runs the rules through the same `#close` a human answer takes, so the
 *     fee, the price lock, the event and both notices are §4's existing ones rather than a second
 *     implementation;
 *   - a number in the landlord's range becomes *their* turn, asked once, and the claim is what makes
 *     "once" true however many pages read the same deadlined thread;
 *   - the window is the thread's, not the listing's: two seekers an hour apart are due an answer an
 *     hour apart, and the one whose clock has not run out is untouched.
 *
 * No Postgres and no HTTP: the stand-in next door (`test/helpers/negotiationWorld.js`) reproduces the
 * repository's writes and the computed flags, and the window is passed by moving the stored timestamp
 * into the past rather than by stubbing a clock — which is the only way to prove the read is the
 * thing that decides. `test/negotiation-flow.test.js` covers everything a collection window does not
 * change; the statement text is pinned in `test/negotiation-sql.test.js`.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { NegotiationService } = require('../src/services/NegotiationService');
const { Logger } = require('../src/core/Logger');

const REAL_LOG = { info: Logger.info, warn: Logger.warn, debug: Logger.debug };
test.before(() => { Logger.info = () => {}; Logger.warn = () => {}; Logger.debug = () => {}; });
test.after(() => { Object.assign(Logger, REAL_LOG); });

const {
  HOUR, LANDLORD, SEEKER, OTHER_SEEKER, LISTING, APPLICATION,
  world, offer, appRow, threadRow,
} = require('./helpers/negotiationWorld');

/** A listing whose landlord wants the offers collected rather than answered one at a time. */
const COLLECTING = { offer_collect_hours: 48 };

/** The first thread on the default listing, opened for `applicant`. */
const openOne = async (w, { applicant = SEEKER, rent = 6000, applicationId = APPLICATION.id } = {}) => {
  const result = await w.svc.open({
    listingId: LISTING.id, applicantId: applicant, applicationId,
    payload: offer({ rent_zar: rent }), seekerArea: 'Klipfontein',
  });
  return { result, id: Number(result.thread.id) };
};

/**
 * Time travel, the honest way: the window is a column, so the test moves the column rather than
 * telling the service to believe the clock. `ago` hours in the past, 48 by default.
 */
function passWindow(w, id, { ago = 48 } = {}) {
  const row = threadRow(w, id);
  row.collect_until = new Date(Date.now() - ago * HOUR);
  return row;
}

const noticesOf = (w, kind) => w.log.notices.filter((row) => row.kind === kind);

// ============================================================ the two settings, read

test('§4\'s style is the listing\'s own hours, and 0 of them means reply as they arrive', () => {
  const w = world();
  assert.equal(w.svc.rules(LISTING).collectHours, 0, 'the default unit is a reply-as-they-arrive unit');
  assert.equal(w.svc.rules({ ...LISTING, ...COLLECTING }).collectHours, 48);
  // The schema CHECK allows 0..72 and nothing else; `rules` still has to answer for a row that never
  // set the column at all, because a database older than this phase has none.
  assert.equal(w.svc.rules({ ...LISTING, offer_collect_hours: null }).collectHours, 0);
  assert.equal(w.svc.rules({ ...LISTING, offer_collect_hours: -5 }).collectHours, 0,
    'a negative window would be a promise the moment the offer landed had already been broken');
});

test('a collection window is stamped at opening, and 0 hours promises nothing', () => {
  assert.equal(NegotiationService.collectsUntil(0), null,
    'a reply-as-they-arrive listing writes no timestamp, because a thread with one on it is a promise');
  const at = NegotiationService.collectsUntil(48);
  assert.ok(at instanceof Date);
  const hours = (at.getTime() - Date.now()) / HOUR;
  assert.ok(hours > 47.9 && hours <= 48, `the window is the listing's own 48 hours, not a rounded guess (${hours})`);
});

// ============================================================ opening, while it is still collecting

test('an offer that clears auto-accept waits its turn when the landlord is collecting', async () => {
  const w = world({ listing: { ...COLLECTING, auto_accept_zar: 6000 } });
  const { result, id } = await openOne(w, { rent: 6000 });

  assert.equal(result.outcome, 'awaiting_landlord', 'the rule was not asked, so nothing was answered');
  assert.equal(result.decided_by, 'landlord');
  assert.equal(result.charge, null, 'and no holding fee was raised for a number nobody has agreed');
  assert.equal(w.log.holds.length, 0, 'payments was not called at all');

  const thread = threadRow(w, id);
  assert.equal(thread.status, 'awaiting_landlord');
  assert.equal(thread.collect_until instanceof Date, true, 'the window is on the thread');
  assert.equal(thread.turn_expires_at, null,
    'and there is no answer deadline: a 24-hour turn inside a 48-hour collection would expire the '
    + 'offer while the landlord is still waiting for more of them');
  assert.equal(w.store.offers[0].outcome, 'open', 'the number is on the table, not settled');
  assert.equal(appRow(w).quoted_rent_zar, 6000, '§6 still records what the seeker opened on');
  assert.equal(appRow(w).agreed_rent_zar, null, 'and it is not agreed until somebody says so');

  assert.equal(noticesOf(w, 'offer.accepted').length, 0);
  const received = noticesOf(w, 'offer.received');
  assert.equal(received.length, 1, 'the landlord is still told one offer arrived');
  assert.equal(received[0].vars.hours_left, '',
    'with no countdown on it — "0 h" would have read as a deadline already missed');
  assert.equal(received[0].vars.window_closes, '48 h', 'and the window instead');

  // The event is what a staff page reads back, so it says which style the offer walked into.
  assert.equal(w.log.events[0].kind, 'offer.created');
  assert.ok(w.log.events[0].payload.collect_until, 'the log carries the window, not just the offer');
});

test('a thread inside its window says so, in the shape the seeker\'s page reads', async () => {
  const w = world({ listing: COLLECTING });
  const { result } = await openOne(w);
  assert.equal(result.thread.collecting, true);
  assert.equal(result.thread.status, 'awaiting_landlord');
  assert.equal(result.thread.hours_left, 0, 'no turn clock, so no hours left on one');
  assert.equal(result.thread.collect_hours_left, 48);
  assert.match(result.thread.collect_until, /^2\d{3}-\d{2}-\d{2}T/, 'an ISO instant, not a duration');
});

test('reading a collecting thread changes nothing about it', async () => {
  const w = world({ listing: { ...COLLECTING, auto_accept_zar: 6000 } });
  const { id } = await openOne(w, { rent: 6000 });

  const first = await w.svc.getForLandlord(LANDLORD, id);
  const second = await w.svc.forLandlord(LANDLORD);
  assert.equal(first.status, 'awaiting_landlord', 'the window has not passed, so the rules stay shut');
  assert.equal(second.length, 1);
  assert.equal(threadRow(w, id).turn_expires_at, null);
  assert.equal(w.log.holds.length, 0);
  assert.deepEqual(noticesOf(w, 'offer.collect_closed'), [], 'and nothing is announced about a window '
    + 'that is still open');
});

// ============================================================ the window passing, on read

test('the first read after the window accepts an offer the rule would have accepted at the door', async () => {
  const w = world({ listing: { ...COLLECTING, auto_accept_zar: 6000 } });
  const { id } = await openOne(w, { rent: 6000 });
  passWindow(w, id);

  const thread = await w.svc.getForLandlord(LANDLORD, id);
  assert.equal(thread.status, 'accepted', 'the deferred rule ran, on read, with no job to wait for');

  const row = threadRow(w, id);
  assert.equal(row.turn_expires_at, null, 'a thread that reached a number has no turn to expire');
  assert.ok(row.accepted_at instanceof Date);
  const application = appRow(w);
  assert.equal(application.agreed_rent_zar, 6000, '§6 locks the number the thread ended on');
  assert.equal(application.price_source, 'offer');
  assert.equal(w.store.offers[0].outcome, 'auto_accepted',
    'the offer keeps the word the answer was given under, so §4\'s trail still tells a rule apart');

  assert.equal(w.log.holds.length, 1, 'the holding fee is raised exactly once, by the reader that won');
  const accepted = noticesOf(w, 'offer.accepted');
  assert.equal(accepted.length, 2, 'both chairs are told, as they are for a landlord\'s own yes');
  assert.deepEqual(accepted.map((row2) => String(row2.recipient)).sort(), [String(LANDLORD), String(SEEKER)]);
  const event = w.log.events.find((entry) => entry.kind === 'offer.accepted');
  assert.equal(event.payload.by, 'auto', 'and the log says the rule said it, not a human');
});

test('the same deadlined window is decided once, however many pages read it', async () => {
  const w = world({ listing: { ...COLLECTING, auto_accept_zar: 6000 } });
  const { id } = await openOne(w, { rent: 6000 });
  passWindow(w, id);

  // Four readers at one instant: both detail pages and both list pages, each of which evaluates the
  // clock before it renders. Exactly one of them can win the claim and run the deferred rule.
  const reads = await Promise.all([
    w.svc.getForLandlord(LANDLORD, id),
    w.svc.getForApplicant(SEEKER, id),
    w.svc.forLandlord(LANDLORD),
    w.svc.forApplicant(SEEKER),
  ]);
  const statuses = reads.flatMap((read) => (Array.isArray(read) ? read.map((row) => row.status) : [read.status]));
  assert.ok(statuses.includes('accepted'), 'the reader that won the claim saw the rule answer');

  assert.equal(w.log.holds.length, 1, 'one fee, not one per reader — this is the failure the claim exists for');
  assert.equal(noticesOf(w, 'offer.accepted').length, 2, 'and one pair of notices, not two');
  assert.equal(w.log.events.filter((entry) => entry.kind === 'offer.accepted').length, 1);

  // A reader that lost the race is not left with a wrong answer forever: the thread converges, and
  // re-reading it charges or rings nothing again.
  for (const read of [await w.svc.getForLandlord(LANDLORD, id), await w.svc.getForApplicant(SEEKER, id)]) {
    assert.equal(read.status, 'accepted', 'every read after the decision is written says the same thing');
  }
  assert.equal(w.log.holds.length, 1, 'converging does not charge again');
  assert.equal(noticesOf(w, 'offer.accepted').length, 2, 'or ring twice');
});

test('an offer below the floor is still refused without ever naming the floor', async () => {
  const w = world({ listing: { ...COLLECTING, price_floor_zar: 5000 } });
  const { id } = await openOne(w, { rent: 4000 });
  passWindow(w, id);

  const thread = await w.svc.getForApplicant(SEEKER, id);
  assert.equal(thread.status, 'rejected');
  assert.equal(appRow(w).agreed_rent_zar, null, 'a refused offer prices nothing');

  const declined = noticesOf(w, 'offer.rejected');
  assert.equal(declined.length, 1, 'only the seeker, whose offer it was');
  assert.equal(declined[0].vars.reason, 'outside the landlord\u2019s range',
    'the answer §2 allows: a private limit stays private even after a 48-hour wait');
  const words = JSON.stringify({ declined, cards: w.log.cards });
  assert.equal(words.includes('5000'), false, 'nothing in what was sent says what the floor was');
});

test('a number in the landlord\'s range becomes their turn, asked once', async () => {
  const w = world({ listing: { ...COLLECTING, price_floor_zar: 5000 } });
  const { id } = await openOne(w, { rent: 6000 });
  passWindow(w, id);

  const thread = await w.svc.getForLandlord(LANDLORD, id);
  assert.equal(thread.status, 'awaiting_landlord', 'no rule spoke, so the thread is the landlord\'s now');
  assert.equal(thread.collecting, false, 'the window is gone');
  assert.equal(thread.your_turn, true, 'and the buttons are theirs');

  const row = threadRow(w, id);
  assert.ok(row.turn_expires_at instanceof Date, 'the claim started the ordinary answer clock');
  const hours = (row.turn_expires_at.getTime() - Date.now()) / HOUR;
  assert.ok(hours > 23 && hours <= 24, `the turn is the listing's 24 hours (${hours})`);

  const asked = noticesOf(w, 'offer.collect_closed');
  assert.equal(asked.length, 1);
  assert.equal(String(asked[0].recipient), String(LANDLORD), 'the seeker is not rung for the landlord\'s homework');
  assert.equal(asked[0].vars.hours_left, '24 h', 'the countdown is real now, so it may be printed');
  assert.deepEqual(w.log.cards.map((card) => card.payload.outcome), ['open'],
    'the only card in the chat is the offer itself, put there when it landed: a window closing is '
    + 'not something either party said, so it adds no card — the answer that follows it does');

  // Read again, twice, from both chairs: the claim is what keeps this to one bell.
  await w.svc.forLandlord(LANDLORD);
  await w.svc.getForApplicant(SEEKER, id);
  assert.equal(noticesOf(w, 'offer.collect_closed').length, 1, 'evaluated once, because the clock says it was');
  assert.equal(threadRow(w, id).turn_expires_at.getTime(), row.turn_expires_at.getTime(),
    'and the deadline the landlord was told about is not moved by a second reader');
});

test('the landlord can answer the offer the window handed them, as if it had arrived at the door', async () => {
  const w = world({ listing: { ...COLLECTING, price_floor_zar: 5000 } });
  const { id } = await openOne(w, { rent: 6000 });
  passWindow(w, id);
  await w.svc.getForLandlord(LANDLORD, id);

  const decided = await w.svc.landlordDecide(LANDLORD, id, { action: 'accept' }, { id: LANDLORD });
  assert.equal(decided.outcome, 'accepted');
  assert.equal(appRow(w).agreed_rent_zar, 6000);
  assert.equal(w.log.holds.length, 1);
});

test('a counted summary distinguishes an offer waiting on you from one you asked to collect', async () => {
  const w = world({ listing: COLLECTING });
  const { id } = await openOne(w);
  assert.equal((await w.svc.pendingSummary(LANDLORD)).collecting, 1,
    'the headline count would otherwise promise work that is not due yet');
  passWindow(w, id);
  await w.svc.getForLandlord(LANDLORD, id);
  const after = await w.svc.pendingSummary(LANDLORD);
  assert.equal(after.collecting, 0, 'once the window has been evaluated it really is waiting on them');
  assert.equal(after.awaiting_landlord, 1);
});

// ============================================================ per thread, not per listing

test('two seekers on one listing keep two windows, and only the one that ran out is answered', async () => {
  const w = world({ listing: { ...COLLECTING, auto_accept_zar: 6000 } });
  const first = await openOne(w, { rent: 6000 });
  const second = await openOne(w, {
    applicant: OTHER_SEEKER, rent: 7000, applicationId: null,
  });
  passWindow(w, first.id);

  const rows = await w.svc.forLandlord(LANDLORD);
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  assert.equal(byId.get(first.id).status, 'accepted', 'its window closed, so its rule ran');
  assert.equal(Number(byId.get(second.id).collecting), 1,
    'the other offer still has hours to arrive in (a list row carries the raw flag)');
  assert.equal(threadRow(w, second.id).turn_expires_at, null, 'and still no answer deadline');
  assert.equal(w.log.holds.length, 1, 'one fee, for the one thread that reached a number');

  // And the listing's own group is what tells the landlord which is which.
  const { groups } = await w.svc.groupedForLandlord(LANDLORD);
  assert.equal(groups.length, 1, 'one unit, both threads');
  assert.equal(groups[0].threads.filter((thread) => thread.collecting).length, 1);
  assert.equal(groups[0].threads.filter((thread) => thread.status === 'accepted').length, 1);
});

// ============================================================ the style that did not change

test('a listing that collects for 0 hours behaves exactly as it did before this phase', async () => {
  const w = world({ listing: { ...LISTING, offer_collect_hours: 0, auto_accept_zar: 6000 } });
  const { result, id } = await openOne(w, { rent: 6000 });
  assert.equal(result.outcome, 'accepted', 'the rule runs the moment the offer lands');
  assert.equal(result.thread.collecting, false);
  assert.equal(result.thread.collect_until, null, 'no window, so no promise to keep');
  assert.equal(threadRow(w, id).turn_expires_at, null, 'a settled thread has no clock');
  assert.equal(w.log.holds.length, 1);

  // Under the auto-accept figure on purpose: the point of this test is the offer that has to wait
  // for a person, and a number the rule says yes to never reaches that state.
  const waiting = await openOne(w, { applicant: OTHER_SEEKER, rent: 5800, applicationId: null });
  assert.equal(waiting.result.outcome, 'awaiting_landlord');
  assert.ok(threadRow(w, waiting.id).turn_expires_at instanceof Date,
    'and an in-range offer gets its answer deadline straight away, not in two days');
});

test('the database flags are the ones the service trusts, and a clock started ends the queue', async () => {
  const w = world({ listing: COLLECTING });
  const { id } = await openOne(w);
  const collecting = await w.negotiations.find(id);
  assert.equal(Number(collecting.collecting), 1);
  assert.equal(Number(collecting.collect_due), 0, 'not yet: the window is still running');

  passWindow(w, id);
  const due = await w.negotiations.find(id);
  assert.equal(Number(due.collecting), 0);
  assert.equal(Number(due.collect_due), 1, 'owed an answer, and the missing turn clock is how it knows');
  assert.equal(NegotiationService.collectOver(due), true, 'the JS half agrees with the SQL half');

  // Evaluate it, then re-read: the flag has to go away, or every page load would re-run the rules.
  await w.svc.getForLandlord(LANDLORD, id);
  const after = await w.negotiations.find(id);
  assert.equal(Number(after.collect_due), 0);
  assert.equal(NegotiationService.collectOver(after), false,
    'a thread that owns an answer deadline has been answered, whatever its window says');
});
