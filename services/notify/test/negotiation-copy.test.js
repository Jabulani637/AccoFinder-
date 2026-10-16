'use strict';

/**
 * The five offer notices of the hybrid-pricing feature (docs/hybrid-pricing-brief.md §2/§4/§7)
 * are rendered by the engine, so two promises belong to this file and to nobody else:
 *
 *   - a figure reads as South African money. Portal and payments hold a rent in a NUMERIC
 *     column (`offer.rent_zar`, `application.agreed_rent_zar`, `charge.amount_zar`), so a
 *     caller that passes the number straight through must still produce "R 6 200" rather
 *     than "6 200" in a body a seeker reads on a lock screen;
 *   - the copy carries no personal data beyond one first name and the listing title, the
 *     ceiling `application.new` works to today. Brief §4 is explicit that a landlord sees a
 *     commute AREA on the offer card, which is a thing the card shows and not a thing a
 *     push notification repeats.
 *
 * Templates only, no engine and no Postgres: `NotifyRequest.build` is here because catalog
 * membership is what lets a caller send an event instead of writing its own title.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { Templates } = require('../src/models/Templates');
const { NotifyRequest } = require('../src/models/NotifyRequest');

const OFFER_KINDS = ['offer.received', 'offer.countered', 'offer.accepted', 'offer.rejected',
  'offer.collect_closed'];

/** The vars portal holds: raw NUMERIC amounts, as the schema and the internal charge body give them. */
const NUMERIC_VARS = {
  applicant_name: 'Thandi',
  landlord_name: 'Sipho',
  listing_title: 'Garden room in Mowbray',
  offer_rent: 6000,
  counter_rent: '6200.00',
  agreed_rent: 6200,
  holding_fee: 500,
  amount: 500,
  reason: 'below the reserve',
  who: 'your window',
  hours_left: '23 h',
  window_closes: '48 h',
};

/** Every run of three or more digits that no `R` was written in front of. */
const UNFORMATTED_FIGURE = /(?<!R )(?<!R)\b\d{3,}\b/g;

test('a rent that arrives as a number still reads as money', () => {
  for (const kind of OFFER_KINDS) {
    const body = Templates.render(kind, NUMERIC_VARS).body;
    assert.match(body, /R ?\d/, `${kind} must put the R in front of the figure: ${body}`);
    assert.deepEqual(body.match(UNFORMATTED_FIGURE), null, `${kind} left a bare figure in: ${body}`);
  }
});

test('money writes the R once and never twice', () => {
  assert.equal(Templates.money(6200), 'R 6200', 'a NUMERIC amount straight off the row');
  assert.equal(Templates.money('6200.00'), 'R 6200.00');
  assert.equal(Templates.money('R6 100'), 'R6 100', 'a caller that formatted it keeps its own spacing');
  assert.equal(Templates.money('R 6 100'), 'R 6 100');
  assert.equal(Templates.money('', 'the rent'), 'the rent', 'a missing figure gives prose, not a bare R');
  assert.equal(Templates.money(null), '');
  assert.equal(Templates.money(undefined), '');
});

test('a body never says R R, whatever shape the amount arrives in', () => {
  const formatted = Templates.render('offer.accepted', {
    listing_title: 'Garden room in Mowbray', agreed_rent: 'R6 200', holding_fee: 'R500', other_party_name: 'Sipho',
  });
  assert.match(formatted.body, /agreed on R6 200/);
  assert.match(formatted.body, /Pay the R500 holding fee/);
  assert.doesNotMatch(formatted.body, /R ?R[\d\s]/, 'a formatted amount is not prefixed again');

  const numeric = Templates.render('payment.holding.paid', { listing_title: 'Garden room in Mowbray', amount: 500, agreed_rent: 6200 });
  assert.match(numeric.body, /your R 500 holding fee for Garden room in Mowbray/);
  assert.match(numeric.body, /The rent was agreed at R 6200/);
});

test('a body carries a first name and a listing title, never anything else about a person', () => {
  // Every private field portal could conceivably hand over anyway: the templates read the
  // vars they name and nothing more, so none of these can reach a bell or an inbox.
  const leaky = {
    ...NUMERIC_VARS,
    applicant_email: 'thandi.dev@example.co.za',
    applicant_phone: '+27845551234',
    landlord_email: 'sipho@dlamini-properties.co.za',
    exact_address: '12 4th Avenue, Mowbray, Johannesburg',
    suburb: 'Mowbray',
    applicant_id: 412,
    listing_id: 88,
    negotiation_id: 4,
    application_id: 12,
    id_number: '9001015000088',
    commute_area: 'Observatory',
    body: 'private message text',
  };
  const secrets = ['thandi.dev@example.co.za', '+27845551234', 'sipho@dlamini-properties.co.za',
    '12 4th Avenue', '9001015000088', 'Observatory', 'Mowbray, Johannesburg', 'private message text'];
  for (const kind of [...OFFER_KINDS, 'offer.expired', 'payment.holding.paid']) {
    const copy = Templates.render(kind, leaky);
    const text = `${copy.title} ${copy.body} ${copy.sms}`;
    for (const secret of secrets) {
      assert.ok(!text.includes(secret), `${kind} leaked "${secret}"`);
    }
  }
});

test('the offer family is in the catalog, so a caller sends an event and not copy', () => {
  for (const kind of OFFER_KINDS) {
    assert.equal(Templates.has(kind), true, kind);
    assert.notEqual(Templates.icon(kind), Templates.ICONS.generic, `${kind} has its own bell icon`);
    assert.match(Templates.icon(kind), /^i-[a-z-]+$/, `${kind} points at a sprite symbol`);
  }
  // Catalog membership IS the contract: from here a title is optional on the trigger API.
  const { request, errors } = NotifyRequest.build({
    recipient_user_id: 9, kind: 'offer.received', vars: { applicant_name: 'Thandi', offer_rent: 6000 },
  });
  assert.deepEqual(errors, {});
  assert.equal(request.rendered().title, 'New offer on your listing');
});

test('the new copy is plain text: no emoji, and SMS stays inside the gateway limit', () => {
  for (const kind of [...OFFER_KINDS, 'offer.expired', 'payment.holding.paid']) {
    const copy = Templates.render(kind, NUMERIC_VARS);
    assert.doesNotMatch(`${copy.title}${copy.body}`, /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}]/u,
      `${kind} must not ship an emoji`);
    assert.ok(copy.sms.length <= Templates.SMS_MAX, `${kind} sms fits the gateway`);
    assert.ok(!copy.body.includes('undefined'), kind);
  }
});

test('payments’ money notices are catalogued here, so the slug can no longer be invented', () => {
  // This test used to pin the opposite: `WebhookService.chargeNotice` built
  // `payments.${kind}.${target}` at runtime and wrote its own title and body, so the engine saw an
  // unknown slug, widened it to both premium channels, and printed the caller's prose. That is the
  // arrangement §53 replaced — the money kinds live in this catalog now (see test/money-notices.test.js)
  // and the interpolated form is the trap this pins against: an assembled slug has no channel policy, no
  // consent rule, no transactional bypass and no icon, because it is not a name the catalog can hold.
  const interpolated = 'payments.holding_fee.paid';
  assert.equal(Templates.has(interpolated), false);
  assert.equal(Templates.icon(interpolated), Templates.ICONS.generic, 'an invented slug renders as generic copy');
  assert.equal(Templates.render(interpolated, {}).title, Templates.CATALOG.generic.title({}),
    'and a caller that sent it would read "AccoFinder notification" in the bell');

  for (const kind of ['payment.received', 'payment.holding.paid', 'payment.failed', 'payment.refunded',
    'payout.received', 'payout.reversed', 'subscription.past_due', 'subscription.renewed']) {
    assert.equal(Templates.has(kind), true, `${kind} is the name payments sends`);
  }

  // Catalog membership IS the contract: a notice with only a kind and its facts is accepted, and speaks.
  const { request, errors } = NotifyRequest.build({
    recipient_user_id: 9, kind: 'payment.received', vars: { amount: 'R 6 200,00', label: 'Rent payment', reference: '#17' },
  });
  assert.deepEqual(errors, {});
  assert.equal(request.rendered().title, 'Payment received');
  assert.match(request.rendered().body, /^We received R 6 200,00 for Rent payment\. Receipt #17\./);
});

// ------------------------------------------------------------ §4's two clocks, in one sentence

test('an offer that landed in a collection window is told the window, not a countdown', () => {
  // Portal sends `hours_left` empty exactly while a §4 window is running: a collecting thread has
  // no turn deadline on purpose, and "You have  h to respond" / "0 h" both told the landlord they
  // had no time when they had asked for two days of it.
  const collecting = Templates.render('offer.received', {
    ...NUMERIC_VARS, hours_left: '', window_closes: '48 h',
  });
  assert.match(collecting.body, /You are collecting offers — this window closes in 48 h\./);
  assert.doesNotMatch(collecting.body, /You have/, 'and no reply deadline is invented');

  const plain = Templates.render('offer.received', { ...NUMERIC_VARS, window_closes: '' });
  assert.match(plain.body, /You have 23 h to respond\./, 'the ordinary style keeps its countdown');
  assert.doesNotMatch(plain.body, /collecting/, 'and a landlord who never asked to collect is not told they are');

  const both = Templates.render('offer.received', { ...NUMERIC_VARS, hours_left: '', window_closes: '' });
  assert.doesNotMatch(both.body, /You have|collecting/, 'with neither clock the sentence simply ends');
});

test('the bell that opens the landlord\'s turn closes the window and asks for the answer', () => {
  const closed = Templates.render('offer.collect_closed', { ...NUMERIC_VARS, hours_left: '24 h' });
  assert.equal(closed.title, 'Collection window closed — answer this offer');
  assert.match(closed.body, /The collection window on Thandi’s offer of R 6000 for Garden room in Mowbray has closed\./);
  assert.match(closed.body, /Accept, counter or decline it — you have 24 h\./, 'the countdown is real now');
  assert.doesNotMatch(closed.body, /window closes/, 'a window that has gone is not promised again');

  // Portal can only hand over a figure it has: an offer row stops being `open` the moment the thread
  // settles, so the copy must read as prose rather than "R " when the amount did not arrive.
  const noFigure = Templates.render('offer.collect_closed', { listing_title: 'Flat 3', hours_left: '' });
  assert.match(noFigure.body, /The collection window on an offer for Flat 3 has closed\./);
  assert.doesNotMatch(noFigure.body, /R\s*[.,]/, 'a missing amount is left out rather than printed as a bare R');
  assert.match(noFigure.body, /Accept, counter or decline it\./, 'and no empty countdown bracket');
});
