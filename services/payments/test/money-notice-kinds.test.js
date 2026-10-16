'use strict';

/**
 * A payment confirmation is a `notify` kind, not a sentence this service wrote (§53).
 *
 * `WebhookService` used to build its notice kind by interpolation — `payments.${kind}.${target}` — and
 * hand it along with its own title and body. That slug cannot be in the engine's catalog, because the
 * catalog is a list of names and this one is assembled at runtime, so every money notice fell through
 * to `generic`: the kind's channel policy, the recipient's muted kinds, the monthly quota and the
 * transactional bypass all decided nothing, and the receipt a member read in an email was prose typed
 * into a Node file while the bell showed a different sentence written by a template.
 *
 * So this file is a contract test between two services, checked the way this repository checks a schema
 * (docs/rent-payments-brief.md, `holding-fee-kind-consistency.test.js`): read the other side's source,
 * don't import it. It calls the three builders on rows shaped like real ones and proves every kind they
 * can emit is a catalog key, that they emit facts rather than copy, and that the moves which say nothing
 * still say nothing.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { WebhookService } = require('../src/services/WebhookService');
const { Charge } = require('../src/models/Charge');
const { Payout } = require('../src/models/Payout');
const { Money } = require('../src/core/Money');

/** notify's catalog, read as text: a payments test must not require another service's module graph. */
const TEMPLATES_FILE = path.join(__dirname, '..', '..', 'notify', 'src', 'models', 'Templates.js');
const CATALOG_KEYS = (() => {
  const source = fs.readFileSync(TEMPLATES_FILE, 'utf8');
  const start = source.indexOf('static CATALOG = {');
  assert.ok(start > -1, `${path.basename(TEMPLATES_FILE)} still declares static CATALOG = {`);
  // Keys are quoted (`'payment.received': {`) except `generic`; the ICONS block's entries end in a
  // string, not a brace, so requiring the value to open an object keeps this to the catalog itself.
  return [...new Set([...source.slice(start).matchAll(/^\s+'?([a-z][a-z0-9_.]*)'?\s*:\s*\{/gm).map((m) => m[1])])];
})();

/** charge rows as the webhook sees them after a transition. */
function chargeRow(overrides = {}) {
  return {
    id: 17,
    user_id: 12,
    kind: 'rent',
    amount_zar: '6200.00',
    status: 'paid',
    listing_id: 3,
    request_id: null,
    receipt: { meta: {} },
    ...overrides,
  };
}

const NOTICES = [
  ['a paid rent charge', () => WebhookService.chargeNotice(chargeRow(), 'paid'), 'payment.received'],
  [
    'a paid holding fee',
    () => WebhookService.chargeNotice(
      chargeRow({ id: 7, kind: 'holding_fee', amount_zar: '500.00', receipt: { meta: { agreed_rent_zar: 6200 } } }),
      'paid',
    ),
    'payment.holding.paid',
  ],
  [
    'a failed card charge',
    () => WebhookService.chargeNotice(chargeRow({ kind: 'booking_fee', status: 'failed' }), 'failed', { reason: 'Card declined (stub)' }),
    'payment.failed',
  ],
  [
    'a refunded deposit',
    () => WebhookService.chargeNotice(chargeRow({ kind: 'deposit', amount_zar: '3000.00', status: 'refunded' }), 'refunded'),
    'payment.refunded',
  ],
  [
    'a provider transfer that landed',
    () => WebhookService.payoutNotice(payoutRow(), 'paid'),
    'payout.received',
  ],
  [
    'a transfer the bank handed back',
    () => WebhookService.payoutNotice(payoutRow({ status: 'reversed' }), 'reversed', { reason: 'Invalid account number' }),
    'payout.reversed',
  ],
  ['a plan charge that came due', () => WebhookService.subscriptionNotice(subscriptionRow('past_due')), 'subscription.past_due'],
  ['a plan brought back to life', () => WebhookService.subscriptionNotice(subscriptionRow('active', 'past_due')), 'subscription.renewed'],
];

function payoutRow(overrides = {}) {
  const trail = { pct: 10, gross_zar: '1850.00', platform_fee_zar: '185.00', net_zar: '1665.00' };
  return {
    id: 41,
    user_id: 8,
    amount_zar: '1850.00',
    status: 'paid',
    bank_ref: 'TRF_STUB_600041',
    gateway_ref: 'TRF_STUB_600041',
    note: Payout.noteOf({ trail, request_id: 999007 }),
    ...overrides,
  };
}

function subscriptionRow(to, from = 'active') {
  return {
    changed: true,
    from,
    to,
    row: { id: 5, user_id: 12, plan_name: 'Landlord Pro', status: to, renews_at: '2026-11-01T00:00:00.000Z' },
  };
}

test('every kind a money notice can carry is in notify’s catalog', () => {
  assert.ok(CATALOG_KEYS.length > 20, `the catalog scan found ${CATALOG_KEYS.length} keys — Templates.js changed shape`);
  const offenders = [];
  for (const [what, build, expected] of NOTICES) {
    const notice = build();
    assert.ok(notice, `${what}: emitted nothing`);
    assert.equal(notice.kind, expected, `${what}: the kind it becomes is a decision, not a coincidence`);
    if (!CATALOG_KEYS.includes(notice.kind)) offenders.push(`${what} → ${notice.kind}`);
  }
  assert.deepEqual(offenders, [], `uncatalogued kind(s): ${offenders.join(' | ')}`);
});

test('the interpolated slug is gone from the source that used to build it', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'WebhookService.js'), 'utf8');
  assert.doesNotMatch(source, /kind:\s*`payments\./, 'a kind assembled at runtime cannot be a catalog key');
  assert.doesNotMatch(source, /'payments\.subscription\./, 'the three hand-written subscription slugs went with it');
});

test('a notice carries facts, and the copy belongs to notify', () => {
  for (const [what, build] of NOTICES) {
    const notice = build();
    assert.ok(!('title' in notice), `${what}: payments still writes a title — the caller's copy wins over the catalog`);
    assert.ok(!('body' in notice), `${what}: payments still writes a body`);
    assert.equal(typeof notice.vars, 'object', `${what}: vars are the contract`);
    for (const [key, value] of Object.entries(notice.vars)) {
      const scalar = value === null || ['string', 'number', 'boolean'].includes(typeof value);
      assert.ok(scalar, `${what}: var ${key} is ${typeof value}, and notify would print [object Object]`);
    }
    assert.equal(typeof notice.recipientUserId, 'number', `${what}: notify addresses a user id`);
    assert.ok(String(notice.link).startsWith('/'), `${what}: a relative link is made absolute by NotifyClient (notice-link.test.js)`);
  }
});

test('every charge kind the ledger can hold has a receipt, a failure and a refund notice', () => {
  const missing = [];
  for (const kind of Charge.KINDS) {
    for (const target of ['paid', 'failed', 'refunded']) {
      const notice = WebhookService.chargeNotice(chargeRow({ kind, status: target }), target);
      if (!notice || !CATALOG_KEYS.includes(notice.kind)) missing.push(`${kind}.${target} → ${notice && notice.kind}`);
    }
  }
  assert.deepEqual(missing, [], `charge kinds with no catalogued notice: ${missing.join(' | ')}`);
});

test('a kind-specific receipt names itself and hands over the rent it was paid against', () => {
  const notice = WebhookService.chargeNotice(
    chargeRow({ id: 7, kind: 'holding_fee', amount_zar: '500.00', receipt: { meta: { agreed_rent_zar: 6200 } } }),
    'paid',
  );
  assert.equal(notice.kind, 'payment.holding.paid');
  assert.equal(notice.vars.agreed_rent, '6200', 'NUMERIC arrives as text; notify’s money() writes the R');
  assert.equal(notice.vars.label, 'Holding fee');
  assert.doesNotMatch(JSON.stringify(notice), /deposit/i, 'a holding fee is not a deposit and must not borrow its copy');
  assert.equal(notice.link, '/invoices/7', 'the notice points at the receipt page for this charge');
});

test('a payout notice quotes the money the bank moved, not the invoice that funded it', () => {
  const paid = WebhookService.payoutNotice(payoutRow(), 'paid');
  assert.equal(paid.vars.net, Money.format(166500));
  assert.equal(paid.vars.gross, Money.format(185000));
  assert.equal(paid.vars.fee, Money.format(18500));
  assert.equal(paid.vars.job, '999007', 'the provider reads this against a job they can open');
  assert.equal(paid.vars.reference, 'TRF_STUB_600041');

  const back = WebhookService.payoutNotice(payoutRow({ status: 'reversed' }), 'reversed', { reason: 'Invalid account number' });
  assert.equal(back.vars.amount, Money.format(166500), 'a reversal that named the gross would refund the platform fee in prose');
  assert.equal(back.vars.reason, 'Invalid account number');
});

test('a payout with no commission trail still tells the truth', () => {
  const row = { id: 42, user_id: 8, amount_zar: '900.00', status: 'paid', bank_ref: null, gateway_ref: null, note: 'peer request' };
  const notice = WebhookService.payoutNotice(row, 'paid');
  assert.equal(notice.kind, 'payout.received');
  assert.equal(notice.vars.net, Money.format(90000), 'with no split recorded, the whole amount is what moved');
  assert.equal(notice.vars.gross, '');
  assert.equal(notice.vars.fee, '');
  assert.equal(notice.vars.job, '');
  assert.equal(notice.vars.reference, '', 'no reference is honest; "null" in an email is not');
});

test('the moves that say nothing are still silent', () => {
  // A card authorisation is not money taken; a transfer that has only started is not money paid; a
  // subscription created or cancelled has its own receipt or nothing to apologise for. Each of these
  // emitted a notice once, and each one was a message the member had already been sent in truth.
  assert.equal(WebhookService.chargeNotice(chargeRow({ status: 'auth' }), 'auth'), null);
  assert.equal(WebhookService.payoutNotice(payoutRow({ status: 'in_transit' }), 'in_transit'), null);
  assert.equal(WebhookService.subscriptionNotice(subscriptionRow('active', 'canceled')), null);
  assert.equal(WebhookService.subscriptionNotice(subscriptionRow('canceled')), null);
  assert.equal(WebhookService.chargeNotice(null, 'paid'), null);
  assert.equal(WebhookService.payoutNotice({ id: 1, amount_zar: '10.00' }, 'paid'), null, 'a payout with no payee is not a notice to nobody');
});

test('a failed charge carries only what the gateway actually said', () => {
  const withWords = WebhookService.chargeNotice(chargeRow({ status: 'failed' }), 'failed', { reason: 'Insufficient funds' });
  assert.equal(withWords.vars.reason, 'Insufficient funds');
  const without = WebhookService.chargeNotice(chargeRow({ status: 'failed' }), 'failed');
  assert.equal(without.vars.reason, '', 'notify’s copy stands on its own when the gateway gives nothing');
  const long = WebhookService.chargeNotice(chargeRow({ status: 'failed' }), 'failed', { reason: 'x'.repeat(400) });
  assert.ok(long.vars.reason.length <= 160, 'a gateway blob is not an email body');
});
