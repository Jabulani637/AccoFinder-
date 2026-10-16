'use strict';

/**
 * Phase 4 §8's first line — *"Auto-accept rules"* — applied to the one thing Phases 1 and 2/3 left
 * unfinished. Brief §4 lets a landlord choose the style *"collect offers for 48 hours and **choose
 * the best**"*, and what was built was the collecting half: each thread's window closed and its own
 * single number met the automatic rules, so "the best" was a phrase the platform never answered.
 *
 * What this file pins is the decision moving from the row to the *unit*, and the safety that has to
 * come with it:
 *
 *   - the winner is the highest number on the table, and the order is the machine's rather than the
 *     page's: `dueForListing`'s SQL and `NegotiationService.bestFirst` are the same three keys (the
 *     rent, then the offer that has waited longest, then the id) and are asserted against each other
 *     over the same rows below;
 *   - exactly one agreement per unit. Nothing in the schema stops two accepted threads on one
 *     listing — `negotiation_one_live_per_pair` blocks a second *live* thread for the same *pair* and
 *     says nothing about another seeker — so `agreedForListing` is the only guard a cross-thread
 *     accept has, and the later tests take away a *better* second offer to prove it holds;
 *   - the losers are answered through the existing `#close`, so the price lock, the holding fee, the
 *     event and the notices remain one implementation, and no loser raises a fee;
 *   - nothing a loser is told names the winner: not their rent, not their name, not the floor;
 *   - a sweep never starts a clock on a thread still inside its own window, and a single offer on a
 *     unit is answered exactly as Phase 2/3 left it — no comparison language about a comparison that
 *     never happened;
 *   - the desk says what was compared, because a rule that weighed three threads and printed one line
 *     about each leaves the landlord with an unexplained refusal.
 *
 * The racing readers are the point of the phase, so they are raced for real: `Promise.all` over every
 * page that reads the queue, against a fake whose compare-and-set is the same predicate the database
 * uses (`COLLECT_DUE_SQL`). No Postgres and no HTTP — `test/helpers/negotiationWorld.js` — and a
 * window is still passed by moving the stored timestamp into the past, which is the only way to prove
 * the read is the thing that decides.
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

/** A third seeker, for the case a two-thread world cannot reach: three offers, one winner. */
const THIRD = 8;

const COLLECTING = { offer_collect_hours: 48 };

/** One seeker's first offer on the default listing, in their own application row. */
async function bid(w, { applicant, rent, applicationId = null }) {
  const result = await w.svc.open({
    listingId: LISTING.id, applicantId: applicant, applicationId,
    payload: offer({ rent_zar: rent }), seekerArea: 'Klipfontein',
  });
  return Number(result.thread.id);
}

/**
 * Three seekers, three numbers, all standing at the same closed window. Ascending by default, so a
 * test can name the winner `high` without re-deriving it.
 */
async function threeOffers(w, [lowRent, midRent, highRent] = [6000, 7200, 7500]) {
  const low = await bid(w, { applicant: SEEKER, rent: lowRent, applicationId: APPLICATION.id });
  const mid = await bid(w, { applicant: OTHER_SEEKER, rent: midRent });
  const high = await bid(w, { applicant: THIRD, rent: highRent });
  for (const id of [low, mid, high]) threadRow(w, id).collect_until = new Date(Date.now() - HOUR);
  return { low, mid, high };
}

const noticesOf = (w, kind) => w.log.notices.filter((row) => row.kind === kind);
const appOf = (w, id) => appRow(w, threadRow(w, id).application_id);
const byId = (rows) => new Map(rows.map((row) => [String(row.id), row]));

// ============================================================ the order is the decision

test('the desk\'s ranking and the sweep\'s winner are the same three keys', async () => {
  const w = world({ listing: COLLECTING });
  const { low, mid, high } = await threeOffers(w);

  const due = await w.negotiations.dueForListing(LISTING.id);
  assert.deepEqual(due.map((row) => Number(row.id)), [high, mid, low],
    'the queue comes back best first, because the order is the decision and not a presentation');

  // The same rows through the shape the landlord reads, sorted by the comparator the page uses: two
  // languages for one choice, and a desk that ranked them differently would contradict the rule.
  const shaped = due.map((row) => w.svc.toApi(row, { forRole: 'landlord' }));
  assert.deepEqual([...shaped].sort(NegotiationService.bestFirst).map((t) => Number(t.id)),
    [high, mid, low], 'SQL and JS answer "which is the best offer" with the same row');

  // The two keys a same-instant read cannot show: a tie on the number goes to whoever has been
  // waiting longest, and a thread with no number at all goes last rather than winning by NULL.
  const now = Date.now();
  const tied = [
    { id: '21', open_offer: { rent_zar: 7500, created_at: new Date(now) } },
    { id: '22', open_offer: { rent_zar: 7500, created_at: new Date(now - 60 * 60000) } },
    { id: '23', open_offer: null },
  ];
  assert.deepEqual([...tied].sort(NegotiationService.bestFirst).map((t) => t.id), ['22', '21', '23'],
    'a tie is settled by waiting time, and an offer that does not exist stays at the bottom');

  // The desk's own fallback, which the sweep never reaches: a thread that has already been answered
  // has no offer on the table, but §6 still remembers the number it stood on, and a queue with a hole
  // where the declined offer used to be reads as a thread that was never there. `dueForListing` sorts
  // on the open offer alone because a thread that is due an answer always owns one — every path that
  // settles an offer moves the thread's status in the same write — so the two orders agree on
  // everything the machine is allowed to decide and differ only on rows it cannot touch.
  const remembered = [
    { id: '31', open_offer: null, application: { agreed_rent_zar: 7000 } },
    { id: '32', open_offer: null, application: { agreed_rent_zar: null, quoted_rent_zar: 6000 } },
    { id: '33', open_offer: { rent_zar: 5000, created_at: new Date(now) } },
  ];
  assert.deepEqual([...remembered].sort(NegotiationService.bestFirst).map((t) => t.id), ['31', '32', '33'],
    'a settled thread is ranked by the number it reached, not dropped out of the queue');
});

// ============================================================ the best offer wins, once

test('one closed window answers a unit\'s three offers with one agreement', async () => {
  // Floor R5 000, auto-accept R7 000: the two numbers that must not reach a seeker's inbox.
  const w = world({ listing: { ...COLLECTING, auto_accept_zar: 7000, price_floor_zar: 5000 } });
  const { low, mid, high } = await threeOffers(w);

  const { groups } = await w.svc.groupedForLandlord(LANDLORD);
  const threads = byId(groups[0].threads);
  assert.equal(groups.length, 1, 'one unit');
  assert.equal(groups[0].threads.length, 3, 'three threads');
  assert.equal(threads.get(String(high)).status, 'accepted', 'the highest number is the one taken');
  assert.equal(threads.get(String(mid)).status, 'rejected');
  assert.equal(threads.get(String(low)).status, 'rejected');

  assert.equal(w.log.holds.length, 1,
    'one holding fee for one agreement — three windows closing together used to be three chances at it');
  assert.equal(Number(w.log.holds[0].requestId), high, 'and it belongs to the thread that was agreed');

  assert.equal(Number(appOf(w, high).agreed_rent_zar), 7500,
    '§6 locks the winner\'s own number, not the listing\'s asking price');
  assert.equal(appOf(w, high).price_source, 'offer');
  assert.equal(appOf(w, mid).agreed_rent_zar, null, 'a declined comparison prices nothing');
  assert.equal(appOf(w, low).agreed_rent_zar, null);
  assert.equal(w.store.offers.filter((row) => row.outcome === 'auto_accepted').length, 1,
    'and only one offer row is settled by the rule');

  assert.equal(noticesOf(w, 'offer.accepted').length, 2, 'both chairs, as for a human yes');
  const declined = noticesOf(w, 'offer.rejected');
  assert.equal(declined.length, 2, 'each loser hears about their own offer, once');
  assert.deepEqual(declined.map((row) => String(row.recipient)).sort(),
    [String(SEEKER), String(OTHER_SEEKER)].sort(), 'the seeker whose offer won is not also declined');
  for (const row of declined) {
    assert.equal(row.vars.reason, NegotiationService.NOT_BEST_NOTE);
    assert.equal(JSON.stringify(row).includes('7 500'), false, 'the winner\'s rent is not in it');
    assert.equal(JSON.stringify(row).includes('5 000'), false, 'nor is the floor');
  }
  assert.equal(JSON.stringify(w.log.events).includes('5 000'), false,
    'the floor does not reach the log either — only the number that won');

  const accepted = w.log.events.filter((entry) => entry.kind === 'offer.accepted');
  assert.equal(accepted.length, 1, 'one agreement in the trail, however many threads were weighed');
  assert.equal(accepted[0].payload.by, 'auto');
  assert.equal(accepted[0].payload.note, 'the best of 3 collected offers on this unit',
    'and the trail says the rule compared, rather than answering one offer at the door');

  // The desk still shows the whole comparison after the sweep has emptied it of open offers: the
  // winner's number is the agreed rent and the losers' are the figures they opened on.
  const comparison = groups[0].comparison;
  assert.equal(comparison.waiting, 0, 'nothing is waiting now');
  assert.equal(comparison.offers, 3);
  assert.equal(Number(comparison.agreed_rent_zar), 7500);
  assert.deepEqual(comparison.ranked.map((row) => Number(row.rent_zar)), [7500, 7200, 6000],
    'ranked in the order they were weighed, not the order the threads were touched');
  assert.match(comparison.sentence, /3 offers were collected on this unit\. R7 500 is the highest/);
  assert.equal(comparison.sentence,
    '3 offers were collected on this unit. R7 500 is the highest, and it has already been agreed.',
    'the winner and the agreement are one row, so the figure is said once — a sentence that names '
    + 'R7 500 twice reads like two numbers were weighed');
});

test('the sweep settles once however many pages arrive at the same instant', async () => {
  const w = world({ listing: { ...COLLECTING, auto_accept_zar: 7000 } });
  await threeOffers(w);

  // Four readers on three deadlined threads: both desks and two detail pages, each of which settles
  // the clocks it is about to render. Every one of them names the same winner, so every one of them
  // races for the same row, and that row\'s claim is what turns four sweeps into one decision.
  const reads = await Promise.all([
    w.svc.forLandlord(LANDLORD),
    w.svc.forApplicant(SEEKER),
    w.svc.groupedForLandlord(LANDLORD),
    w.svc.forApplicant(OTHER_SEEKER),
  ]);
  assert.ok(reads.length === 4, 'all four readers came back');
  assert.equal(w.log.holds.length, 1, 'one fee, not one per reader — the failure the claim exists for');
  assert.equal(noticesOf(w, 'offer.accepted').length, 2, 'one pair of notices');
  assert.equal(noticesOf(w, 'offer.rejected').length, 2, 'and one decline per loser, not one per reader');
  assert.equal(w.log.events.filter((entry) => entry.kind === 'offer.accepted').length, 1);

  // A reader that lost the race converges rather than contradicting: the next read is the answer.
  const after = await w.svc.groupedForLandlord(LANDLORD);
  const statuses = after.groups[0].threads.map((thread) => thread.status).sort();
  assert.deepEqual(statuses, ['accepted', 'rejected', 'rejected']);
  assert.equal(w.log.holds.length, 1, 'converging does not charge again');
});

// ============================================================ when the best is not good enough

test('a best offer under the refuse line declines the whole queue in the same words', async () => {
  // Nothing here clears R9 000 and every number is under R6 500, so the rule\'s answer is a refusal —
  // and the refusal belongs to the comparison, not to the one thread whose window a reader noticed.
  const w = world({ listing: { ...COLLECTING, auto_reject_zar: 6500, auto_accept_zar: 9000 } });
  const { low, mid, high } = await threeOffers(w, [6100, 6200, 6300]);

  const rows = await w.svc.forLandlord(LANDLORD);
  assert.equal(rows.length, 3);
  for (const id of [low, mid, high]) {
    assert.equal(threadRow(w, id).status, 'rejected',
      'the best on the table missed the line, so nothing under it can have met it');
    assert.equal(appOf(w, id).agreed_rent_zar, null);
  }
  assert.equal(w.log.holds.length, 0, 'a refusal raises no fee for anybody');
  assert.equal(noticesOf(w, 'offer.accepted').length, 0);

  const declined = noticesOf(w, 'offer.rejected');
  assert.equal(declined.length, 3, 'each seeker hears about their own number');
  for (const row of declined) {
    assert.equal(row.vars.reason, 'outside the landlord\u2019s range',
      '§4\'s existing refusal, not a new sentence about a comparison');
    assert.ok(Number(row.vars.offer_rent.replace(/\D/g, '')) >= 6100, 'still about their own offer');
  }
  const words = JSON.stringify(declined);
  assert.equal(words.includes('6 500'), false, 'nothing says where the landlord drew the line');
  assert.equal(words.includes('9 000'), false, 'nor the auto-accept it never reached');
});

// ============================================================ the landlord still choosing

test('three in-range offers all become the landlord\'s turn, each asked once', async () => {
  // Auto-accept is out of reach at R9 000, so no rule speaks on any of the three numbers.
  const w = world({ listing: { ...COLLECTING, price_floor_zar: 5000, auto_accept_zar: 9000 } });
  const { low, mid, high } = await threeOffers(w);

  const { groups } = await w.svc.groupedForLandlord(LANDLORD);
  const threads = byId(groups[0].threads);
  for (const id of [low, mid, high]) {
    assert.equal(threads.get(String(id)).status, 'awaiting_landlord', 'no rule spoke on any of them');
    assert.equal(threads.get(String(id)).collecting, false, 'and the window is over on all three');
    assert.equal(threads.get(String(id)).your_turn, true, 'the buttons are the landlord\'s');
    assert.ok(threadRow(w, id).turn_expires_at instanceof Date,
      'each thread owns the ordinary 24-hour answer clock now');
  }
  assert.equal(noticesOf(w, 'offer.collect_closed').length, 3,
    'one bell per window that closed, because the windows were the threads\' own');
  assert.equal(noticesOf(w, 'offer.accepted').length, 0);
  assert.equal(w.log.holds.length, 0);
  assert.deepEqual(noticesOf(w, 'offer.collect_closed').map((row) => row.vars.hours_left),
    ['24 h', '24 h', '24 h']);

  await w.svc.forLandlord(LANDLORD);
  assert.equal(noticesOf(w, 'offer.collect_closed').length, 3, 'evaluated once each, per thread');

  // And the landlord can still answer the one they prefer, which is the style they chose.
  const decided = await w.svc.landlordDecide(LANDLORD, low, { action: 'accept' }, { id: LANDLORD });
  assert.equal(decided.outcome, 'accepted');
  assert.equal(Number(appOf(w, low).agreed_rent_zar), 6000,
    'a human taking the lowest number is allowed to, and that is the number §6 locks');
  assert.equal(w.log.holds.length, 1, 'and the fee follows the one agreement');
});

test('the desk says what was compared and marks the row the rule took', async () => {
  const w = world({ listing: { ...COLLECTING, price_floor_zar: 5000, auto_accept_zar: 9000 } });
  const { low, mid, high } = await threeOffers(w);
  const { groups } = await w.svc.groupedForLandlord(LANDLORD);

  const comparison = groups[0].comparison;
  assert.ok(comparison, 'a landlord who chose "choose the best" is shown the best');
  assert.equal(comparison.waiting, 3);
  assert.equal(comparison.offers, 3);
  assert.equal(comparison.threads, 3);
  assert.equal(String(comparison.best_negotiation_id), String(high));
  assert.equal(Number(comparison.best_rent_zar), 7500);
  assert.equal(comparison.agreed_rent_zar, null, 'nothing is agreed yet, and the copy must not imply it');
  assert.match(comparison.sentence,
    /^3 of 3 offers on this unit are still waiting on an answer\. R7 500 is the highest\.$/);

  const threads = byId(groups[0].threads);
  assert.equal(threads.get(String(high)).is_best_offer, true);
  assert.equal(threads.get(String(mid)).is_best_offer, false);
  assert.equal(threads.get(String(low)).is_best_offer, false);

  const words = JSON.stringify(comparison);
  assert.equal(words.includes('5 000'), false, 'the private floor is not in the desk\'s copy');
  assert.equal(words.includes('9 000'), false, 'nor the auto-accept line it is being weighed against');
  assert.deepEqual(comparison.ranked.map((row) => row.status),
    ['awaiting_landlord', 'awaiting_landlord', 'awaiting_landlord'],
    'and the ranking is a label on the queue, not a decision the page has taken');
});

test('a single offer on a unit is answered exactly as Phase 2/3 left it', async () => {
  const w = world({ listing: { ...COLLECTING, auto_accept_zar: 6000 } });
  const only = await bid(w, { applicant: SEEKER, rent: 6000, applicationId: APPLICATION.id });
  threadRow(w, only).collect_until = new Date(Date.now() - HOUR);

  const thread = await w.svc.getForLandlord(LANDLORD, only);
  assert.equal(thread.status, 'accepted', 'one offer is still a comparison of one');
  assert.equal(w.log.holds.length, 1);
  assert.equal(noticesOf(w, 'offer.accepted').length, 2);
  assert.equal(noticesOf(w, 'offer.rejected').length, 0, 'and nobody is declined for missing');

  const event = w.log.events.find((entry) => entry.kind === 'offer.accepted');
  assert.equal(event.payload.note, null,
    'the trail carries no comparison language about a comparison that never happened, which is what '
    + 'lets a staff read tell a single-offer yes apart from a cross-thread one');

  const { groups } = await w.svc.groupedForLandlord(LANDLORD);
  assert.equal(groups[0].comparison, null, 'and the desk says nothing about what was weighed');
  assert.equal(groups[0].threads.every((row) => row.is_best_offer === undefined), true,
    'no ranking is stamped on a thread that was never in one');
});

// ============================================================ one unit, one agreement

test('a second window on an already-agreed unit declines instead of agreeing twice', async () => {
  const w = world({ listing: { ...COLLECTING, auto_accept_zar: 6000 } });
  const first = await bid(w, { applicant: SEEKER, rent: 6000, applicationId: APPLICATION.id });
  threadRow(w, first).collect_until = new Date(Date.now() - HOUR);
  await w.svc.getForLandlord(LANDLORD, first);
  assert.equal(threadRow(w, first).status, 'accepted');
  assert.equal(w.log.holds.length, 1, 'the first agreement, and its fee');

  // The second seeker arrived later, so their 48 hours ran out after the unit was let — and their
  // number is higher, which is exactly the case a per-thread rule would have happily accepted.
  const second = await bid(w, { applicant: OTHER_SEEKER, rent: 8000 });
  threadRow(w, second).collect_until = new Date(Date.now() - HOUR);
  const cardsBefore = w.log.cards.length;

  const thread = await w.svc.getForLandlord(LANDLORD, second);
  assert.equal(thread.status, 'rejected', 'a unit has one price and one seeker');
  assert.equal(w.log.holds.length, 1, 'no second holding fee for one room');
  assert.equal(appOf(w, second).agreed_rent_zar, null, 'and the loser\'s application is not priced');
  assert.equal(Number(appOf(w, first).agreed_rent_zar), 6000,
    'the first agreement is not rewritten by a later, better offer');

  const declined = noticesOf(w, 'offer.rejected');
  assert.equal(declined.length, 1);
  assert.equal(String(declined[0].recipient), String(OTHER_SEEKER));
  assert.equal(declined[0].vars.reason, NegotiationService.TAKEN_NOTE);
  const words = JSON.stringify({ declined, cards: w.log.cards.slice(cardsBefore) });
  assert.equal(words.includes('6 000'), false, 'the rent the other seeker agreed at is not in it');
  assert.equal(words.includes('Naledi'), false, 'and neither is the other seeker\'s name');
});

test('the sweep leaves a thread still inside its own window completely alone', async () => {
  const w = world({ listing: { ...COLLECTING, auto_accept_zar: 6000 } });
  const dueNow = await bid(w, { applicant: SEEKER, rent: 6000, applicationId: APPLICATION.id });
  const still = await bid(w, { applicant: OTHER_SEEKER, rent: 9000 });
  threadRow(w, dueNow).collect_until = new Date(Date.now() - HOUR);

  await w.svc.forLandlord(LANDLORD);
  const row = threadRow(w, still);
  assert.equal(threadRow(w, dueNow).status, 'accepted', 'the one that was due is answered');
  assert.equal(row.status, 'awaiting_landlord');
  assert.equal(row.turn_expires_at, null,
    'no clock is started on an offer the seeker was told would be looked at in 48 hours — the claim\'s'
    + ' own WHERE is what refuses it, not a check the sweep remembers');
  assert.ok(new Date(row.collect_until) > new Date(), 'its window is still the promise it was');
  assert.equal(w.store.offers.filter((offerRow) => offerRow.negotiation_id === still
    && offerRow.outcome === 'open').length, 1, 'and its number is still on the table');

  // When that window does close, the unit is already let: the 9 000 that would have beaten everything
  // is declined rather than becoming a second agreement.
  threadRow(w, still).collect_until = new Date(Date.now() - HOUR);
  const late = await w.svc.getForApplicant(OTHER_SEEKER, still);
  assert.equal(late.status, 'rejected');
  assert.equal(w.log.holds.length, 1, 'still one fee, on one thread, for one unit');
});

// ============================================================ the shape of the guard

test('a comparison note is only ever written about a real comparison', () => {
  assert.equal(NegotiationService.bestOfNote(1), '');
  assert.equal(NegotiationService.bestOfNote(0), '');
  assert.equal(NegotiationService.bestOfNote(null), '');
  assert.equal(NegotiationService.bestOfNote('3'), 'the best of 3 collected offers on this unit',
    'and a count that arrives as text still reads as a number');
  assert.equal(NegotiationService.offerNumber({ open_offer: null, application: {} }), null,
    'a thread with no number anywhere is no number, not a zero the ranking would put on top');
});

test('a loser answered while the sweep was deciding is skipped, not fatal', async () => {
  const w = world({ listing: { ...COLLECTING, auto_accept_zar: 7000 } });
  const { low, mid, high } = await threeOffers(w);

  // Somebody else gets to `mid` first — a landlord clicking decline as the page loads. `#close`
  // answers that with a 409, and a sweep that let it escape would 409 the whole desk and leave `low`
  // undecided behind a thread that had already moved on.
  const realAdvance = w.negotiations.advance;
  let stolen = false;
  w.negotiations.advance = async (id, change, client) => {
    if (!stolen && String(id) === String(mid)) {
      stolen = true;
      threadRow(w, mid).status = 'rejected';
      threadRow(w, mid).updated_at = new Date();
      return { row: null, settled: false };
    }
    return realAdvance(id, change, client);
  };

  const { groups } = await w.svc.groupedForLandlord(LANDLORD);
  w.negotiations.advance = realAdvance;
  const threads = byId(groups[0].threads);
  assert.equal(stolen, true, 'the race was really taken');
  assert.equal(threads.get(String(high)).status, 'accepted', 'the winner is still agreed');
  assert.equal(threads.get(String(low)).status, 'rejected', 'and the other loser is still declined');
  assert.equal(w.log.holds.length, 1);
  assert.equal(noticesOf(w, 'offer.rejected').length, 1,
    'the thread somebody else answered is not told about twice');
});

test('anything that is not a lost race still fails the request', async () => {
  const w = world({ listing: { ...COLLECTING, auto_accept_zar: 7000 } });
  const { mid } = await threeOffers(w);

  // A broken pool is not mistaken for a thread that moved on: the sweep has to keep failing, or the
  // notices stop being sent and nothing anywhere says so.
  const realOpenOffer = w.negotiations.openOffer;
  w.negotiations.openOffer = async (id, client) => {
    if (String(id) === String(mid)) throw new Error('the pool is down');
    return realOpenOffer(id, client);
  };
  await assert.rejects(() => w.svc.forLandlord(LANDLORD), /pool is down/);
  w.negotiations.openOffer = realOpenOffer;
  assert.equal(threadRow(w, mid).status, 'awaiting_landlord',
    'and the sweep did not mark a thread it never answered as one it had');
});

test('an under-floor offer cannot win a comparison it would have lost at the door', async () => {
  const w = world({ listing: { ...COLLECTING, auto_accept_zar: 6000, price_floor_zar: 6800 } });
  const under = await bid(w, { applicant: SEEKER, rent: 6500, applicationId: APPLICATION.id });
  const over = await bid(w, { applicant: OTHER_SEEKER, rent: 6900 });
  for (const id of [under, over]) threadRow(w, id).collect_until = new Date(Date.now() - HOUR);

  await w.svc.forLandlord(LANDLORD);
  assert.equal(threadRow(w, over).status, 'accepted', 'the number above the floor is the one taken');
  assert.equal(threadRow(w, under).status, 'rejected');
  assert.equal(Number(appOf(w, over).agreed_rent_zar), 6900);
  assert.equal(w.log.holds.length, 1);

  const declined = noticesOf(w, 'offer.rejected');
  assert.equal(declined.length, 1);
  assert.equal(declined[0].vars.reason, NegotiationService.NOT_BEST_NOTE,
    'the loser is told it lost the comparison, which is true, rather than being told what the '
    + 'landlord\'s private limit was');
  assert.equal(JSON.stringify(declined).includes('6 800'), false, 'and the floor stays private');
});
