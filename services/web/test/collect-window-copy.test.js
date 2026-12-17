'use strict';

/**
 * §4 gives a landlord two reply styles, and they promise a seeker two different waits: "answers
 * within 24 hours" or "collects offers for 48 hours before answering any of them". The data behind
 * the difference is one field on portal's pricing read (pinned in test/offer-face.test.js); the
 * *sentence* lives in the views, which is what a seeker actually reads before writing a number —
 * so this file pins the sentences.
 *
 * `views/listing.ejs` and `views/offer.ejs` are whole pages whose other locals belong to the
 * listing card, so this compiles the real EJS but only the branch the promise lives on: the slice is
 * a self-contained `<% if … %> … <% else … %> … <% } %>` and renders with nothing but `face`. Grepping
 * for a substring would pass on a comment; rendering the branch fails if the two sentences ever stop
 * being two branches of one condition — which is the defect this exists to catch, because the page
 * would go back to promising a 24-hour answer to somebody whose number waits two days.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ejs = require('ejs');

const VIEWS = path.join(__dirname, '..', 'views');
const CLOSE = '<% } %>';
const OPEN = '<% if (face.collect_hours > 0) { %>';

const view = (file) => fs.readFileSync(path.join(VIEWS, file), 'utf8');

/** The source of one `<% if … %>` block, opening tag to its own `<% } %>`, inclusive. */
function block(source, opening) {
  const from = source.indexOf(opening);
  assert.ok(from >= 0, `no ${opening.trim()} in this view`);
  const end = source.indexOf(CLOSE, from);
  assert.ok(end >= 0, `${opening.trim()} is not closed by a plain <% } %>`);
  return source.slice(from, end + CLOSE.length);
}

/**
 * Only the `if` half of a branch: up to the first `<% }` of any shape, so an `else` underneath
 * cannot lend its words to an assertion about the branch above it. EJS comments are dropped first —
 * a view may explain the very field a guard refuses to print, and that sentence is not markup.
 */
function ifOnly(source, opening) {
  const from = source.indexOf(opening);
  assert.ok(from >= 0, `no ${opening.trim()} in this view`);
  const end = source.indexOf('<% }', from);
  assert.ok(end >= 0, `${opening.trim()} is never closed`);
  return source.slice(from, end).replace(/<%\s*\/\*[\s\S]*?\*\/\s*%>/g, '');
}

/** That branch, as the text a seeker sees: tags gone, runs of whitespace folded. */
function renderFaceBranch(file, face) {
  const html = ejs.render(block(view(file), OPEN), { face });
  return html.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

test('the listing page promises the window a collecting landlord actually runs', () => {
  const text = renderFaceBranch('listing.ejs', { collect_hours: 48, turn_hours: 24, max_rounds: 3 });
  assert.match(text, /This accommodation provider collects offers for 48 hour\(s\) before answering any of them/);
  assert.match(text, /the thread runs for 3 offer\(s\)/);
  assert.doesNotMatch(text, /answers within 24 hour/, 'the countdown sentence is the other branch');

  const plain = renderFaceBranch('listing.ejs', { collect_hours: 0, turn_hours: 24, max_rounds: 3 });
  assert.match(plain, /The accommodation provider answers within 24 hour\(s\)/, 'a 0-hour landlord keeps the old promise');
  assert.doesNotMatch(plain, /collects/, 'and nobody is told to wait for a queue that will not form');
});

test('the offer form says the same thing, because it is the page they write the number on', () => {
  const text = renderFaceBranch('offer.ejs', { collect_hours: 48, turn_hours: 24, max_rounds: 3 });
  assert.match(text, /This accommodation provider collects offers for 48 hours before answering any of them, so yours waits with the rest\./);
  assert.match(text, /After that each turn lasts 24 hours\./, 'the countdown is named as what follows the window');
  assert.doesNotMatch(text, /Let one run out/, 'and not as a deadline on this offer');

  const plain = renderFaceBranch('offer.ejs', { collect_hours: 0, turn_hours: 24, max_rounds: 3 });
  assert.match(plain, /Each turn lasts 24 hours\. Let one run out and the thread lapses on its own\./);
});

// The thread pages read the flag portal computes per thread, never the listing's current setting:
// a landlord who shortens `offer_collect_hours` tomorrow must not shorten the window a seeker was
// told about when their offer landed.

test('a thread inside its window is drawn from the thread\'s own flag, and prints the window', () => {
  const thread = view('offer-thread.ejs');
  const offers = view('offers.ejs');
  for (const [file, text] of [['offer-thread.ejs', thread], ['offers.ejs', offers]]) {
    assert.ok(text.includes('<% if (thread.collecting) { %>'),
      `${file} asks the thread which of the two clocks is running`);
  }

  // The failure this pins: a collecting thread has `turn_expires_at IS NULL` on purpose, so its
  // `hours_left` is an honest 0 — and 0 printed beside an offer that had two days left to arrive read
  // to the seeker as a missed deadline. Nothing inside the collecting branch may say `hours_left`.
  const collecting = ifOnly(thread, '<% if (thread.collecting) { %>');
  assert.doesNotMatch(collecting, /thread\.hours_left/, 'so the window branch prints only the window');
  assert.match(collecting, /They gather offers for <%= thread\.collect_hours_left %> more hour\(s\)/);
  assert.match(offers, /Collecting offers · <%= thread\.collect_hours_left %> hour\(s\) left/);

  assert.match(thread, /While the accommodation provider collects offers/,
    'and the trail is headed with what is actually happening to the number');
});
