'use strict';

/**
 * Hybrid pricing (Phase 1): the portal fires five offer notices and payments fires a
 * holding-fee receipt through the same trigger API. The engine renders from the catalog,
 * so these tests keep each new kind's copy honest — the vars the portal guarantees show
 * up as sent (ZAR amounts arrive formatted, never re-formatted here), the bell's first
 * line survives without hype, and the copy still reads when an optional var is empty
 * (`offer.rejected` with no reason, `offer.accepted` with or without a pay_url).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { Templates } = require('../src/models/Templates');

test('offer.received tells the landlord who offered what and how long they have', () => {
  const copy = Templates.render('offer.received', {
    applicant_name: 'Thandi Nkosi', listing_title: '1-bed in Sandton',
    offer_rent: 'R6 100', round: 2, max_rounds: 3, hours_left: '23 h',
  });
  assert.equal(copy.title, 'New offer on your listing');
  assert.match(copy.body, /^Thandi Nkosi offered R6 100 for 1-bed in Sandton — round 2 of 3\./);
  assert.match(copy.body, /You have 23 h to respond\./);
  assert.ok(copy.body.includes('R6 100'), 'the formatted rent must survive untouched');
});

test('offer.countered gives the applicant both numbers', () => {
  const copy = Templates.render('offer.countered', {
    listing_title: '1-bed in Sandton', offer_rent: 'R6 100', counter_rent: 'R6 500',
    round: 2, max_rounds: 3, hours_left: '23 h',
  });
  // The shipped copy names the counterparty the way every other notice on this desk does: an "accommodation
  // provider" is the host of the listing, and a tradesperson is a "service professional" (`invitation.declined`).
  assert.equal(copy.title, 'The accommodation provider countered your offer');
  assert.match(copy.body, /came back with R6 500 against your R6 100 offer — round 2 of 3\./);
  assert.match(copy.body, /You have 23 h to respond\./);
});

test('offer.accepted names both parties and carries the pay_url as the link', () => {
  const copy = Templates.render('offer.accepted', {
    other_party_name: 'Sipho Dlamini', listing_title: '1-bed in Sandton',
    agreed_rent: 'R6 300', holding_fee: 'R2 000', pay_url: '/pay/holding/42',
  });
  assert.equal(copy.title, 'Offer accepted — pay the holding fee');
  assert.match(copy.body, /^You and Sipho Dlamini agreed on R6 300 for 1-bed in Sandton\./);
  assert.match(copy.body, /Pay the R2 000 holding fee to secure it\./);
  assert.equal(copy.link, '/pay/holding/42');
});

test('a caller-supplied link still beats vars.pay_url', () => {
  const copy = Templates.render('offer.accepted',
    { agreed_rent: 'R6 300', pay_url: '/pay/holding/42' },
    { link: 'https://pay.accofinder.test/invoices/17' });
  assert.equal(copy.link, 'https://pay.accofinder.test/invoices/17');
});

test('offer.accepted without a pay_url or fee renders clean copy and no link', () => {
  const copy = Templates.render('offer.accepted', { listing_title: '1-bed in Sandton' });
  assert.equal(copy.link, '');
  assert.ok(!copy.body.includes('holding fee'));
});

test('offer.rejected reads correctly with an empty reason', () => {
  const copy = Templates.render('offer.rejected', {
    listing_title: '1-bed in Sandton', offer_rent: 'R6 100', reason: '',
  });
  assert.equal(copy.title, 'Your offer was declined');
  assert.equal(copy.body, 'The accommodation provider declined your R6 100 offer for 1-bed in Sandton.');
  const withReason = Templates.render('offer.rejected', { offer_rent: 'R6 100', reason: 'too low' });
  assert.match(withReason.body, /They said: too low$/);
});

test('offer.expired names whose window closed', () => {
  const copy = Templates.render('offer.expired', {
    listing_title: '1-bed in Sandton', offer_rent: 'R6 100', who: 'the landlord’s window',
  });
  assert.equal(copy.title, 'Offer window closed');
  assert.match(copy.body, /^the landlord’s window ran out on the R6 100 offer for 1-bed in Sandton/);
});

test('payment.holding.paid confirms the cleared fee with the amounts as sent', () => {
  const copy = Templates.render('payment.holding.paid', {
    listing_title: '1-bed in Sandton', amount: 'R2 000', agreed_rent: 'R6 300',
  });
  assert.equal(copy.title, 'Holding fee received');
  assert.match(copy.body, /^We received your R2 000 holding fee for 1-bed in Sandton\./);
  assert.match(copy.body, /The rent was agreed at R6 300\./);
});

test('every new kind renders without vars — no undefined leaks into the bell', () => {
  for (const kind of ['offer.received', 'offer.countered', 'offer.accepted',
    'offer.rejected', 'offer.expired', 'payment.holding.paid']) {
    const copy = Templates.render(kind, {});
    assert.ok(Templates.has(kind));
    assert.ok(copy.title && !copy.title.includes('undefined'), kind);
    assert.ok(copy.body && !copy.body.includes('undefined'), kind);
    assert.ok(copy.sms.length <= Templates.SMS_MAX, `${kind} sms fits the gateway`);
  }
});

test('channel policy: deadlines and money may SMS, outcomes go email only', () => {
  for (const kind of ['offer.received', 'offer.countered', 'payment.holding.paid']) {
    assert.deepEqual(Templates.premiumFor(kind), ['email', 'sms'], kind);
  }
  for (const kind of ['offer.accepted', 'offer.rejected', 'offer.expired']) {
    assert.deepEqual(Templates.premiumFor(kind), ['email'], kind);
    assert.equal(Templates.kindAllows(kind, 'sms'), false, kind);
  }
  assert.deepEqual(Templates.channelPolicy()['offer.received'], ['inapp', 'email', 'sms']);
});
