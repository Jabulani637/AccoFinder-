'use strict';

/**
 * 13-track's headline, which is a sentence about the application and not the page's name.
 *
 * The mock prints the step the seeker is on as the `h1` ("Application received") with the
 * reference and the status chip on a line above it. `apply-success.ejs` builds that heading
 * out of the same three steps it draws the rail from, so the two can never disagree — but the
 * derivation has one edge the view has to answer: once the landlord has decided, the last step
 * *is* the status word, and a heading of "Approved" under a chip reading "Approved" says the
 * same thing twice. So the chip is printed only when it adds a word the heading does not have.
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

test('a decided tracker does not print the decision word twice', async () => {
  const html = await render(row({ status: 'accepted', decided_at: '2026-10-20T09:00:00Z' }));
  assert.match(html, /<h1>Approved<\/h1>/);
  assert.equal(html.includes('cf-status-accepted'), false, 'no chip beside a heading that already says it');
});

test('the rail stops at the three steps the applications row can prove', async () => {
  const html = await render(row());
  assert.equal((html.match(/class="cf-tl-step/g) || []).length, 3);
  assert.equal(html.includes('Viewing confirmed'), false, 'no column records a viewing, so no dot waits for one');
});
