'use strict';

/**
 * 13-track's headline, which is a sentence about the application and not the page's name.
 *
 * The mock prints the step the seeker is on as the `h1` ("Application received") with the
 * reference and the status chip on a line above it. `apply-success.ejs` builds that heading
 * out of the same three steps it draws the rail from, so the two can never disagree — and the
 * chip is printed only when it adds a word the heading does not already have. A declined row is
 * where that suppression bites; an accepted one has a fourth step ("Confirm you are moving in",
 * then "Move-in confirmed") that is the member's own, so the heading and the chip say different
 * true things and both are drawn.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const Template = require('../src/core/Template');
const Application = require('../src/models/Application');
const Listing = require('../src/models/Listing');

const template = new Template({ viewsDir: path.join(__dirname, '..', 'views') });
const render = (application) => template.renderView('apply-success',
  Template.locals({ application, justApplied: false }));

const listingRow = () => Listing.fromRow({
  id: 7, title: 'Studio in Observatory', description: 'One room, own entrance.',
  city: 'Cape Town', suburb: 'Observatory', rent_zar: '6500.00', deposit_zar: '6500.00',
  period: 'month', min_lease_months: 12, available_from: '2026-11-01', type_id: 2,
  landlord_id: 3, pricing_mode: 'negotiable',
});

const row = (over = {}) => Application.fromRow({
  id: 41, listing_id: 7, applicant_id: 7, status: 'pending',
  message: 'I work two streets away.', move_in_date: '2026-12-01', occupants: 2,
  monthly_income: '18000.00', employment: 'Contracted', created_at: '2026-10-14T09:00:00Z',
  ...over,
}, { listing: listingRow() });

test('a pending tracker is headed by the step that is live', async () => {
  const html = await render(row());
  assert.match(html, /<h1>Accommodation Provider reviewing<\/h1>/);
  assert.match(html, /<span class="cf-status cf-status-pending">Pending<\/span>/,
    'the chip still reads the stored state, so it is not the heading\'s duplicate');
  assert.equal(html.includes('Track application'), false);
});

test('a declined tracker does not print the decision word twice', async () => {
  const html = await render(row({ status: 'declined', decided_at: '2026-10-20T09:00:00Z' }));
  assert.match(html, /<h1>Declined<\/h1>/);
  assert.equal(html.includes('cf-status-declined'), false, 'no chip beside a heading that already says it');
});

test('an accepted tracker heads with the member\'s own step, so the chip still earns its place', async () => {
  /*
   * `applications.application.confirmed_at` gave an accepted application a step that is the member's to
   * answer, so the live step is no longer the landlord's word. The rule the view holds — print the chip only
   * when the heading does not already say it — now puts the chip back rather than dropping it, and that is the
   * point of the test: a seeker whose heading reads "Confirm you are moving in" would otherwise lose the fact
   * that the application was approved.
   */
  const html = await render(row({ status: 'accepted', decided_at: '2026-10-20T09:00:00Z' }));
  assert.match(html, /<h1>Confirm you are moving in<\/h1>/);
  assert.match(html, /<span class="cf-status cf-status-accepted">Approved<\/span>/,
    'the decision is a fact the heading no longer carries, so the chip carries it');
  assert.match(html, /class="cf-tl-step is-now"[\s\S]*?Confirm you are moving in/,
    'the live dot is the fourth step, not the decision');
});

test('a confirmed tracker stops at the member\'s own step', async () => {
  const html = await render(row({
    status: 'accepted', decided_at: '2026-10-20T09:00:00Z', confirmed_at: '2026-12-18T09:00:00Z',
  }));
  assert.match(html, /<h1>Move-in confirmed<\/h1>/);
  assert.equal(html.includes('is-now'), false, 'nothing is waiting on anybody, so no dot is live');
  assert.equal((html.match(/class="cf-tl-step/g) || []).length, 4);
});

test('the rail stops at the three steps the applications row can prove', async () => {
  const html = await render(row());
  assert.equal((html.match(/class="cf-tl-step/g) || []).length, 3);
  assert.equal(html.includes('Viewing confirmed'), false, 'no column records a viewing, so no dot waits for one');
});
