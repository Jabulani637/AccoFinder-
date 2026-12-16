'use strict';

/**
 * The landlord's two offer pages, rendered for real, for §4's collection window.
 *
 * A mocked render is the reason this needed writing: the page that tells a landlord "this offer has
 * 0 h left" beside a window that has two days to run is not a crash, it is a plausible sentence about
 * a clock that does not exist. A collecting thread has `turn_expires_at IS NULL` on purpose (the
 * deadline is the window, and the ordinary 24-hour answer clock only starts when the window closes),
 * so every `hours_left` on these pages is 0 while the window is open — and 0 is exactly the number
 * that reads as "out of time".
 *
 * The rows come from the service, not from a hand-written fixture: `test/helpers/negotiationWorld.js`
 * stands in for the repository, `toApi` shapes the thread, and `ejs.render` with the portal's own
 * `App.formatters()` turns that into the HTML a landlord reads. The window is passed by moving the
 * stored timestamp, the same way `test/collect-window.test.js` does it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ejs = require('ejs');

const { App } = require('../src/core/App');
const { Logger } = require('../src/core/Logger');
const { NegotiationController } = require('../src/controllers/NegotiationController');

const REAL_LOG = { info: Logger.info, warn: Logger.warn, debug: Logger.debug };
test.before(() => { Logger.info = () => {}; Logger.warn = () => {}; Logger.debug = () => {}; });
test.after(() => { Object.assign(Logger, REAL_LOG); });

const {
  HOUR, LANDLORD, SEEKER, OTHER_SEEKER, LISTING, APPLICATION,
  world, offer, threadRow,
} = require('./helpers/negotiationWorld');

const VIEWS = path.join(__dirname, '..', 'src', 'views');
const COLLECTING = { offer_collect_hours: 48 };

function baseLocals(over = {}) {
  return {
    fmt: App.formatters(),
    me: { id: String(LANDLORD), full_name: 'Host Person', email: 'host@example.com', role: 'landlord' },
    selfUrl: 'http://portal.accofinder.test',
    accountUrl: 'http://account.accofinder.test',
    chatWebUrl: 'http://chat.accofinder.test',
    opsUrl: 'http://ops.accofinder.test',
    webUrl: 'http://accofinder.test',
    flashes: [],
    active: 'offers',
    hybrid: true,
    holdingFeeZar: 500,
    ...over,
  };
}

function render(view, locals) {
  const file = path.join(VIEWS, view);
  return ejs.render(fs.readFileSync(file, 'utf8'), baseLocals(locals), { filename: file });
}

async function openCollecting(w, { applicant = SEEKER, rent = 6000, applicationId = APPLICATION.id } = {}) {
  const result = await w.svc.open({
    listingId: LISTING.id, applicantId: applicant, applicationId,
    payload: offer({ rent_zar: rent }), seekerArea: 'Klipfontein',
  });
  return Number(result.thread.id);
}

const passWindow = (w, id, { ago = 48 } = {}) => {
  threadRow(w, id).collect_until = new Date(Date.now() - ago * HOUR);
};

/**
 * Collapse the whitespace HTML introduces, so a sentence can be matched as one string. en-ZA money
 * groups thousands with a non-breaking space (U+00A0), which is spelled out here rather than pasted:
 * an invisible byte in a source file is how a green assertion comes to prove nothing.
 */
const GROUP = String.fromCharCode(0x00a0);
const text = (html) => html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').split(GROUP).join(' ');

// ============================================================ one thread

test('the thread page says which clock is running, and never a 0-hour deadline', async () => {
  const w = world({ listing: { ...COLLECTING, price_floor_zar: 5000 } });
  const id = await openCollecting(w);
  const thread = await w.svc.getForLandlord(LANDLORD, id);

  const html = text(render('negotiation.ejs', { title: 'Offer', thread }));
  assert.match(html, /collecting · 48 h left/, 'the chip counts the window, not a turn');
  assert.match(html, /This listing is collecting offers/, 'and the page explains which style it is in');
  assert.match(html, /The window closes in 48 hour\(s\)/, 'the window is the countdown it prints');
  assert.match(html, /your automatic rules run when it closes/, 'and says when the rules get their look');
  assert.doesNotMatch(html, /0 h left|within 0 h|0 hours left/, 'and the absent turn clock is not shown as spent');
  assert.doesNotMatch(html, /past its deadline|This turn closes/, 'a number in a live window has no turn yet');
});

test('when the window closes on a number in range, the same page starts counting a real deadline',
  async () => {
    const w = world({ listing: { ...COLLECTING, price_floor_zar: 5000 } });
    const id = await openCollecting(w);
    passWindow(w, id);
    const thread = await w.svc.getForLandlord(LANDLORD, id);

    assert.equal(thread.collecting, false, 'the read that ran the window also closed it');
    assert.equal(thread.your_turn, true, 'and left the answer with the landlord');

    const html = text(render('negotiation.ejs', { title: 'Offer', thread }));
    assert.doesNotMatch(html, /collecting/, 'the window sentences go when the window does');
    assert.match(html, /the landlord · 24 h/, 'the chip is back to counting a turn');
    assert.match(html, /This turn closes in 24 hour\(s\)/, 'and what replaces the window is a deadline that is now true');
  });

// ============================================================ the desk

test('the offers desk separates what waits on the landlord from what is still arriving', async () => {
  const w = world({ listing: { ...COLLECTING, auto_accept_zar: 6000, price_floor_zar: 5000 } });
  const closed = await openCollecting(w, { rent: 5600 });
  passWindow(w, closed);
  const arriving = await openCollecting(w, { applicant: OTHER_SEEKER, rent: 5800, applicationId: null });

  // One read of the desk is what evaluates the deadlined thread — there is no job to do it.
  const { groups } = await w.svc.groupedForLandlord(LANDLORD);
  const counts = await w.svc.pendingSummary(LANDLORD);
  assert.equal(groups.length, 1);
  assert.equal(counts.collecting, 1, 'one thread still inside its window');
  // Both are `awaiting_landlord` in the data — a window is a landlord's own choice of when to look,
  // not a different state — so the honest count is 2 waiting and 1 of them still arriving. The page
  // has to say it that way rather than presenting 2 as 2 pieces of work.
  assert.equal(counts.awaiting_landlord, 2, 'a collecting thread really is waiting on them, eventually');

  const html = text(render('negotiations.ejs', {
    title: 'Offers', groups, total: 2, counts, status: 'all', listingFilter: 'all',
    statuses: NegotiationController.THREAD_STATUSES,
  }));
  assert.match(html, /2 waiting on you · 0 waiting on the applicant/);
  assert.match(html, /1 of the ones waiting on you are still collecting offers/, 'the headline does not count it twice');
  assert.match(html, /2 offer\(s\) on this listing/);
  assert.match(html, /1 waiting on you/, 'ready means a number a rule has already looked at');
  assert.match(html, /1 still inside their collection window/, 'the desk says which is which');
  assert.match(html, /next closes/, 'and when the next one is due');
  assert.match(html, /collecting until/, 'per thread, not just per desk');
  assert.doesNotMatch(html, /0 h left/, 'no thread on this page reads as out of time');

  // Time travel the second one too, then the desk has nothing arriving and the sentence must go.
  passWindow(w, arriving);
  const after = await w.svc.groupedForLandlord(LANDLORD);
  const afterCounts = await w.svc.pendingSummary(LANDLORD);
  assert.equal(afterCounts.collecting, 0);
  const htmlAfter = text(render('negotiations.ejs', {
    title: 'Offers', groups: after.groups, total: 2, counts: afterCounts, status: 'all',
    listingFilter: 'all', statuses: NegotiationController.THREAD_STATUSES,
  }));
  assert.doesNotMatch(htmlAfter, /collection window/, 'the desk stops promising a queue that has ended');
});

test('a 0-hour landlord\'s desk looks exactly as it did before this phase', async () => {
  const w = world({ listing: { price_floor_zar: 5000 } });
  const id = await openCollecting(w, { rent: 5600 });
  const { groups } = await w.svc.groupedForLandlord(LANDLORD);
  const counts = await w.svc.pendingSummary(LANDLORD);

  const html = text(render('negotiations.ejs', {
    title: 'Offers', groups, total: 1, counts, status: 'all', listingFilter: 'all',
    statuses: NegotiationController.THREAD_STATUSES,
  }));
  assert.doesNotMatch(html, /collecting/i, 'the window never appears for a landlord who did not ask for one');
  assert.match(html, /Flat 3, Klipfontein Court/, 'while the ordinary desk still renders');

  const page = text(render('negotiation.ejs', {
    title: 'Offer', thread: await w.svc.getForLandlord(LANDLORD, id),
  }));
  assert.match(page, /24 h/, 'and the thread page keeps its answer deadline');
});

// ============================================================ Phase 4: what the desk weighed

/** A third seeker, for the three-offer case a two-seeker desk cannot reach. */
const THIRD = 8;

/** Three bids on the default listing, all standing at the same closed window. */
async function threeBids(w, rents) {
  const ids = [];
  const chairs = [SEEKER, OTHER_SEEKER, THIRD];
  for (const [index, rent] of rents.entries()) {
    ids.push(await openCollecting(w, {
      applicant: chairs[index], rent, applicationId: index === 0 ? APPLICATION.id : null,
    }));
  }
  for (const id of ids) threadRow(w, id).collect_until = new Date(Date.now() - HOUR);
  return ids;
}

/** The rendered desk, both as text (for sentences) and raw (for the markers a test must count). */
async function desk(w, total) {
  const { groups } = await w.svc.groupedForLandlord(LANDLORD);
  const counts = await w.svc.pendingSummary(LANDLORD);
  const locals = {
    title: 'Offers', groups, total: total ?? groups.reduce((n, g) => n + g.threads.length, 0),
    counts, status: 'all', listingFilter: 'all',
    statuses: NegotiationController.THREAD_STATUSES,
  };
  const raw = render('negotiations.ejs', locals);
  return { groups, html: text(raw), raw };
}

test('the desk says what was weighed, and puts the marker on the row the rule took', async () => {
  // Floor R5 000 and auto-accept R7 000: the two private numbers, and the one figure the winner chose.
  const w = world({ listing: { ...COLLECTING, price_floor_zar: 5000, auto_accept_zar: 7000 } });
  const [low, mid, high] = await threeBids(w, [6000, 7200, 7500]);
  const { groups, html, raw } = await desk(w);

  assert.equal(html.includes('3 offers were collected on this unit. R7 500 is the highest, '
    + 'and it has already been agreed.'), true,
    'the landlord is told the comparison in the machine\'s own words, not left to click three pages');

  // One marker, on the row that won — a "highest" on a declined thread is a page that contradicts the
  // rule, and a marker on two rows means the desk ranked them differently from the sweep.
  assert.equal((raw.match(/cf-chip-best/g) || []).length, 1, 'exactly one row is tagged');
  assert.match(raw, new RegExp(`data-negotiation-id="${high}"[^>]*data-best-offer="true"`),
    'and it is the one the sweep agreed');
  assert.equal((raw.match(/data-best-offer="true"/g) || []).length, 1);
  assert.ok(String(groups[0].comparison.best_negotiation_id) === String(high));
  assert.match(raw, new RegExp(`data-best-negotiation="${high}"`),
    'the sentence and the row agree because they carry the same id, not because a test hopes so');

  // What a landlord must not learn from a comparison: another seeker's name, the floor, the ceiling,
  // or the fee. The sentence is composed from offer numbers only, and the tags are ids.
  const block = raw.match(/<div class="small cf-offer-compare"[\s\S]*?<\/div>/);
  assert.ok(block, 'the comparison is its own line, so a test can read just it');
  const said = text(block[0]);
  assert.equal(said.includes('5 000'), false, 'the floor is not in it');
  assert.equal(said.includes('7 000'), false, 'nor is the auto-accept figure');
  assert.equal(said.includes('Dawn'), false, 'nor is another seeker\'s name');
  assert.equal(said.includes('Naledi'), false, 'not even the winner\'s');
  assert.match(said, /R7 500/, 'only the number that won');

  // And the ordinary desk line still counts what is what, without naming a winner of its own.
  assert.match(html, /3 offer\(s\) on this listing/);
  assert.doesNotMatch(html, /best is R/, 'the page no longer keeps a second answer to "which is best"');
  for (const id of [low, mid, high]) {
    assert.match(raw, new RegExp(`data-negotiation-id="${id}"`), `thread ${id} is on the desk`);
  }
});

test('a hand-answered thread and the best offer are two different sentences', async () => {
  // Nothing clears auto-accept: R9 000 is above every offer, so all three become the landlord's turn.
  const w = world({ listing: { ...COLLECTING, price_floor_zar: 5000, auto_accept_zar: 9000 } });
  const [low] = await threeBids(w, [6000, 7200, 7500]);
  await w.svc.landlordDecide(LANDLORD, low, { action: 'accept' }, { id: LANDLORD });

  const { html } = await desk(w);
  assert.match(html, /R7 500 is the highest, and R6 000 has already been agreed/,
    'the desk names both figures when the landlord picked a different row — that is the difference '
    + 'between a queue and an unexplained refusal');
});

test('one offer on a unit gets no comparison, and no marker', async () => {
  const w = world({ listing: { ...COLLECTING, price_floor_zar: 5000 } });
  await openCollecting(w, { rent: 5600 });
  const { groups, html, raw } = await desk(w);

  assert.equal(groups[0].comparison, null, 'there is nothing to compare');
  assert.doesNotMatch(raw, /cf-offer-compare/, 'and the page prints no sentence about a weighing');
  assert.doesNotMatch(raw, /data-best-offer/, 'no row is marked as the best of one');
  assert.match(html, /Flat 3, Klipfontein Court/, 'while the ordinary desk still renders');
});
