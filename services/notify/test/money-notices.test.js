'use strict';

/**
 * The money family (§52/§53): receipts, bills, mandates, payouts and their failures — every notice that
 * records the recipient's OWN money moving. Two services have to agree on it, and the two halves of that
 * agreement belong here and nowhere else:
 *
 *   - the copy is written once, in this catalog, so the same fact reads the same in an email, the bell
 *     and an SMS, and still reads when a caller supplied none of the optional vars;
 *   - the bypass is decided by one flag, `transactional`, which `DeliveryPolicy` honours and
 *     `NotifyService` refuses to meter. A guest who paid their rent on time must not lose their receipt
 *     because the person who owns the flat does not subscribe to landlord_pro — and a landlord whose
 *     allowance is spent must not be able to bill a guest's receipt to that allowance.
 *
 * Consent is the gate the flag does NOT open, and the last tests here are the ones that keep it shut.
 *
 * Templates, DeliveryPolicy and its three collaborators only: no engine, no Postgres, no gateway.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { Templates } = require('../src/models/Templates');
const { DeliveryPolicy } = require('../src/models/DeliveryPolicy');
const { Entitlement } = require('../src/models/Entitlement');
const { Preferences } = require('../src/models/Preferences');
const { Quota } = require('../src/models/Quota');

/** The kinds that bypass the plan gate and the monthly allowance. */
const TRANSACTIONAL = [
  'payment.received', 'payment.holding.paid', 'payment.failed', 'payment.refunded',
  'payout.received', 'payout.reversed',
  'bill.issued', 'bill.paid', 'bill.partial',
  'mandate.granted', 'mandate.cancelled', 'collection.failed',
];

/** The perk-status notices, which stay behind the gate (see the comment on them in the catalog). */
const NOT_TRANSACTIONAL = ['subscription.past_due', 'subscription.renewed'];

/** Every var each kind may be given, filled the way its caller actually holds it. */
const FULL_VARS = {
  'payment.received': { amount: 'R 6 200,00', label: 'Rent payment', reference: '#17', detail: 'Paid by card ending 4084.' },
  'payment.holding.paid': { amount: 'R 500,00', listing_title: 'Garden room in Mowbray', agreed_rent: 'R 6 200,00', reference: '#7' },
  'payment.failed': { amount: 'R 6 200,00', label: 'Rent payment', reason: 'Card declined' },
  'payment.refunded': { amount: 'R 3 000,00', label: 'Security deposit', reference: '#22' },
  'payout.received': { net: 'R 1 665,00', gross: 'R 1 850,00', fee: 'R 185,00', job: '999007', reference: 'TRF_STUB_600041' },
  'payout.reversed': { amount: 'R 1 665,00', reference: 'TRF_STUB_600041', reason: 'Invalid account number' },
  'bill.issued': { period: 'October 2026', amount: 'R 6 200,00', due_date: '2026-10-01', listing_title: 'Garden room in Mowbray' },
  'bill.paid': { amount: 'R 6 200,00', period: 'October 2026', listing_title: 'Garden room in Mowbray' },
  'bill.partial': { amount: 'R 2 000,00', period: 'October 2026', listing_title: 'Garden room in Mowbray', balance: 'R 4 200,00' },
  'mandate.granted': { amount: 'R 6 200,00', day: 1, listing_title: 'Garden room in Mowbray', reference: 'DBO-4471' },
  'mandate.cancelled': { listing_title: 'Garden room in Mowbray', by: 'the debit order was stopped at your bank' },
  'collection.failed': { amount: 'R 6 200,00', period: 'October 2026', date: '2026-10-01', reason: 'Insufficient funds', balance: 'R 6 200,00' },
  'subscription.past_due': { plan: 'Landlord Pro', detail: 'the card on file expired' },
  'subscription.renewed': { plan: 'Landlord Pro', until: '2026-11-01' },
};

const ALL_MONEY = [...TRANSACTIONAL, ...NOT_TRANSACTIONAL];

/** The gate as a real owner would meet it: no plan, an allowance spent, and an address on file. */
function policyFor(kind, { entitlement, preferences, quota, usage, targets } = {}) {
  return new DeliveryPolicy({
    kind,
    entitlement: entitlement === undefined
      ? new Entitlement({ ownerUserId: 3, emailEnabled: false, smsEnabled: false })
      : entitlement,
    preferences: preferences === undefined ? Preferences.defaults(9) : preferences,
    quota: quota === undefined ? new Quota({ email: 100, sms: 20 }) : quota,
    usage: usage || { email: 0, sms: 0 },
    targets: targets === undefined ? { email: 'guest@example.test', sms: '+27820000000' } : targets,
  });
}

test('the money family is catalogued, and the receipts carry the transactional flag', () => {
  for (const kind of TRANSACTIONAL) {
    assert.equal(Templates.has(kind), true, `${kind} is in the catalog`);
    assert.equal(Templates.transactional(kind), true, `${kind} is the recipient’s own money record`);
    assert.notEqual(Templates.icon(kind), Templates.ICONS.generic, `${kind} has its own bell icon`);
    assert.match(Templates.icon(kind), /^i-[a-z-]+$/, `${kind} points at a sprite symbol that exists`);
  }
  for (const kind of NOT_TRANSACTIONAL) {
    assert.equal(Templates.has(kind), true, kind);
    assert.equal(Templates.transactional(kind), false, `${kind} is a perk state, not a receipt`);
  }
  // An unknown slug is still not transactional: the bypass is a property of the catalog, so a caller
  // cannot get past an entitlement gate by naming its own kind.
  assert.equal(Templates.transactional('payments.holding_fee.paid'), false);
  assert.equal(Templates.transactional('offer.accepted'), false);
});

test('each notice says the money fact its caller paid for it to say', () => {
  const receipt = Templates.render('payment.received', FULL_VARS['payment.received']);
  assert.equal(receipt.title, 'Payment received');
  assert.equal(receipt.body, 'We received R 6 200,00 for Rent payment. Receipt #17. Paid by card ending 4084.');

  const holding = Templates.render('payment.holding.paid', FULL_VARS['payment.holding.paid']);
  assert.match(holding.body, /^We received your R 500,00 holding fee for Garden room in Mowbray\./);
  assert.match(holding.body, /The rent was agreed at R 6 200,00\./);
  assert.doesNotMatch(`${holding.title}${holding.body}`, /deposit/i, 'a holding fee never borrows a deposit’s copy');

  const bill = Templates.render('bill.issued', FULL_VARS['bill.issued']);
  assert.equal(bill.title, 'Bill for October 2026');
  assert.match(bill.body, /^Your bill for October 2026 on Garden room in Mowbray is R 6 200,00, due 2026-10-01\./);

  const cancelled = Templates.render('mandate.cancelled', FULL_VARS['mandate.cancelled']);
  assert.match(cancelled.body, /^Direct debit for Garden room in Mowbray is cancelled: the debit order was stopped at your bank\./);
  assert.match(cancelled.body, /Bills for Garden room in Mowbray will need to be paid from your AccoFinder billing page\.$/);

  const payout = Templates.render('payout.received', FULL_VARS['payout.received']);
  assert.match(payout.body, /^R 1 665,00 is in your account for job 999007\./);
  assert.match(payout.body, /R 1 850,00 was billed and R 185,00 was kept as the AccoFinder fee\./);
  assert.match(payout.body, /Bank reference TRF_STUB_600041\./);

  const reversal = Templates.render('payout.reversed', FULL_VARS['payout.reversed']);
  assert.match(reversal.body, /The bank returned your R 1 665,00 \(reference TRF_STUB_600041\): Invalid account number\./);

  const arrears = Templates.render('collection.failed', FULL_VARS['collection.failed']);
  assert.equal(arrears.title, 'The bank did not take the rent');
  assert.match(arrears.body, /We could not collect R 6 200,00 for October 2026 on 2026-10-01: Insufficient funds\./);
  assert.match(arrears.body, /R 6 200,00 is still owing\./);
  assert.match(arrears.body, /Pay it from your billing page, or fix your debit order/);

  const mandate = Templates.render('mandate.granted', FULL_VARS['mandate.granted']);
  assert.match(mandate.body, /^Direct debit is now active for Garden room in Mowbray: R 6 200,00 on day 1 of each month\./);
  assert.match(mandate.body, /You can stop it any time/);

  const partial = Templates.render('bill.partial', FULL_VARS['bill.partial']);
  assert.match(partial.body, /R 2 000,00 arrived towards the bill for October 2026/);
  assert.match(partial.body, /R 4 200,00 is still owing\./);

  const settled = Templates.render('bill.paid', FULL_VARS['bill.paid']);
  assert.match(settled.body, /^R 6 200,00 settled the bill for October 2026 on Garden room in Mowbray\./);
  assert.match(settled.body, /Nothing is owed for that period\./);
});

test('every money notice still reads when the caller gave no vars at all', () => {
  for (const kind of ALL_MONEY) {
    const copy = Templates.render(kind, {});
    assert.ok(copy.title.length > 3, `${kind} has a title with nothing to work from`);
    assert.ok(copy.body.length > 10, `${kind} has a body with nothing to work from`);
    assert.ok(!copy.body.includes('undefined'), `${kind} printed an undefined var`);
    assert.ok(!copy.body.includes('null'), `${kind} printed a null var`);
    assert.ok(!/R\s*[.,]/.test(copy.body), `${kind} quoted an amount it was not given`);
    assert.ok(!/\s\.\s|\.\.| ,|\s,/.test(`${copy.title}|${copy.body}`), `${kind} has a hole where an optional var was: ${copy.body}`);
  }
});

test('a figure is written by the side that holds it, and the catalog leaves it alone', () => {
  // Portal and payments hold money in NUMERIC columns and format it once (`Money.format`), so a body
  // must not re-format it — and a bare amount, which is what a NUMERIC column gives, still reads as R.
  assert.match(Templates.render('payment.received', { amount: 'R 6 200,00' }).body, /^We received R 6 200,00/);
  assert.match(Templates.render('payment.received', { amount: 6200 }).body, /^We received R 6200/);
  assert.match(Templates.render('bill.issued', { amount: '6200.00', period: 'October' }).body, /is R 6200\.00/);
  assert.equal(Templates.render('payment.received', {}).body, 'We received a payment.');
});

test('a money notice carries no personal data beyond a listing title and a reference', () => {
  const leaky = {
    ...FULL_VARS['payment.received'],
    applicant_name: 'Thandi Nkosi', id_number: '9001015000088', address: '12 4th Avenue',
    banking: 'ABSA 1234567890', body: 'private message text', message: 'private message text',
  };
  const secrets = ['Thandi Nkosi', '9001015000088', '12 4th Avenue', 'ABSA 1234567890', 'private message text'];
  for (const kind of ALL_MONEY) {
    const copy = Templates.render(kind, { ...leaky, ...FULL_VARS[kind] });
    const text = `${copy.title} ${copy.body} ${copy.sms}`;
    for (const secret of secrets) {
      assert.ok(!text.includes(secret), `${kind} leaked "${secret}" into a notice that has no business repeating it`);
    }
  }
});

test('money copy is a sequence of finished sentences, with or without every var', () => {
  // The class of defect this catalog produces: an optional clause is spliced between two sentences, and
  // the writer remembers the full stop on one side of it only. Two of these templates shipped that bug
  // while §53 was being written (`payout.reversed` with a gateway reason, `mandate.cancelled` with the
  // who-cancelled clause), and both read as a member's receipt running into a instruction. A body is
  // allowed to be one or more sentences; each has to end, and the next has to start with a capital.
  const sentences = /^([A-Z0-9][^.!?]*[.!?])( [A-Z0-9(][^.!?]*[.!?])*$/;
  for (const kind of ALL_MONEY) {
    for (const vars of [FULL_VARS[kind], {}]) {
      const copy = Templates.render(kind, vars);
      assert.match(copy.body, sentences, `${kind} with ${Object.keys(vars).length ? 'full' : 'no'} vars: ${copy.body}`);
      assert.ok(!copy.body.includes('  '), `${kind} left a double space where an optional clause was empty`);
    }
  }
});

test('the copy is plain text and SMS stays inside the gateway limit', () => {
  for (const kind of ALL_MONEY) {
    const copy = Templates.render(kind, FULL_VARS[kind]);
    assert.doesNotMatch(`${copy.title}${copy.body}`, /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{2190}-\u{21FF}]/u,
      `${kind} must not ship an emoji`);
    assert.ok(copy.sms.length <= Templates.SMS_MAX, `${kind} sms fits the gateway (${copy.sms.length})`);
    assert.match(copy.sms, new RegExp(Templates.clip(copy.title, 140).slice(0, 12)), `${kind} sms starts with the title`);
  }
  // The longest body in the family is a payout that names all four figures and a reference.
  const long = Templates.render('payout.received', {
    net: 'R 1 665,00', gross: 'R 1 850,00', fee: 'R 185,00', job: '999007',
    reference: 'PAYSTACK-TRANSFER-CODE-THAT-IS-QUITE-LONG-600041',
  });
  assert.ok(long.body.length > 150 && long.sms.length <= Templates.SMS_MAX);
});

test('a receipt gets past the plan gate that would refuse the same email for a perk', () => {
  const noPlan = new Entitlement({ ownerUserId: 3, emailEnabled: false, smsEnabled: false });
  for (const kind of TRANSACTIONAL) {
    if (!Templates.premiumFor(kind).includes('email')) continue;
    const decision = policyFor(kind, { entitlement: noPlan }).decide('email');
    assert.equal(decision.status, 'queued', `${kind} reached a guest whose landlord has no plan: ${JSON.stringify(decision)}`);
  }
  // …and the flag is what let it through, not a hole in the gate.
  assert.equal(policyFor('subscription.past_due', { entitlement: noPlan }).decide('email').skipped, 'no_entitlement');
  assert.equal(policyFor('offer.accepted', { entitlement: noPlan }).decide('email').skipped, 'no_entitlement');
});

test('a spent allowance does not stop a receipt, and meters nobody for it', () => {
  const exhausted = { email: 100, sms: 20 };
  const quota = new Quota({ email: 100, sms: 20 });
  // An owner WITH a plan, so the refusal this test is about is the allowance and not the entitlement —
  // the two gates are separate decisions and the order between them is documented on DeliveryPolicy.
  const plan = new Entitlement({ ownerUserId: 3, emailEnabled: true, smsEnabled: true, premiumAvailable: true });
  const receipt = policyFor('payment.received', { entitlement: plan, quota, usage: exhausted }).decide('email');
  assert.equal(receipt.status, 'queued');
  assert.equal(receipt.quota, null, 'a transactional decision reports no allowance, so the page cannot imply this send was billed');
  const perk = policyFor('subscription.renewed', { entitlement: plan, quota, usage: exhausted }).decide('email');
  assert.equal(perk.skipped, 'quota_exceeded');
});

test('consent outranks the bypass: a muted recipient gets no email however transactional the kind', () => {
  const optedOut = Preferences.fromRow({ recipient_user_id: 9, email_enabled: false, sms_enabled: true, muted_kinds: [] });
  const decision = policyFor('payment.received', { preferences: optedOut }).decide('email');
  assert.equal(decision.status, 'skipped');
  assert.equal(decision.skipped, 'recipient_optout');
  assert.equal(policyFor('payment.received', {
    preferences: Preferences.fromRow({ recipient_user_id: 9, email_enabled: true, sms_enabled: true, muted_kinds: ['payment.received'] }),
  }).decide('email').skipped, 'kind_muted');
  // In-app is not a channel anybody pays for, so the notice always reaches the bell.
  assert.equal(policyFor('payment.received', { preferences: optedOut }).decide('inapp').status, 'delivered');
});

test('the remaining two gates apply to money exactly as they apply to anything else', () => {
  // No address on file is not the platform's to invent, and a kind that allows email but not SMS does
  // not gain SMS because a payment raised it.
  assert.equal(policyFor('payment.received', { targets: { email: '', sms: '+27820000000' } }).decide('email').skipped, 'no_channel_target');
  assert.equal(policyFor('payment.refunded', { targets: { email: 'g@example.test', sms: '+27820000000' } }).decide('sms').skipped, 'kind_policy');
  assert.equal(policyFor('collection.failed').decide('sms').status, 'queued', 'an arrears warning is worth the SMS the kind allows');
});

test('the channel policy a billing page promises is the one the catalog holds', () => {
  const policy = Templates.channelPolicy();
  assert.deepEqual(policy['payment.received'], ['inapp', 'email', 'sms']);
  assert.deepEqual(policy['payment.refunded'], ['inapp', 'email'], 'a refund has nothing to text about');
  assert.deepEqual(policy['bill.paid'], ['inapp', 'email']);
  assert.deepEqual(policy['mandate.granted'], ['inapp', 'email', 'sms'], 'a debit order is the one billing fact worth a ping');
});
