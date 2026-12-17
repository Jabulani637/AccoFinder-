'use strict';

/**
 * The money desk's access decisions, asked of grants rather than of `account.users.role` (#59, brief §3 + §11.4).
 *
 * Four decisions live on this service:
 *   · `Config.isStaffRole`    — refunds and plan configuration (mounted as `Router.staffGuard`);
 *   · `BillingService.roleLens` — which ledger a member is shown, and therefore which of their own money they can see;
 *   · `ChargeService/SubscriptionService.actorOf` — how an entry in `payments.money_history` is attributed (§6: an
 *     audit row has to say whether a person moved their own money or staff moved somebody else's);
 *   · `SubscriptionService.change` — who may buy a landlord plan.
 *
 * They are driven here without a database or an Express app because every one of them is a function of the identity
 * payload, which is exactly the thing the role mirror can get wrong.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { IdentityClient } = require('../src/core/IdentityClient');
const { BillingService } = require('../src/services/BillingService');
const { ChargeService } = require('../src/services/ChargeService');
const { SubscriptionService } = require('../src/services/SubscriptionService');

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

test('the staff answer this desk gives is the fold, in one place', () => {
  const config = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'Config.js'), 'utf8');
  assert.match(config, /isStaffRole\(user\)\s*\{\s*\n\s*return IdentityClient\.holds\(user, 'staff', 'admin'\)/,
    'Config.isStaffRole delegates to the capability fold instead of comparing staffRoles against the mirror');
  assert.equal(IdentityClient.holds({ role: 'staff' }, 'staff', 'admin'), true, 'the word still opens it: no column backs staff');
  assert.equal(IdentityClient.holds({ role: 'admin', capabilities: [] }, 'staff', 'admin'), true,
    'same caveat as ops/test/grants.test.js — demoting platform staff is a set-role write, not a grant write');
  assert.equal(IdentityClient.holds({ role: 'manager', capabilities: ['ops'] }, 'staff', 'admin'), false);
  assert.equal(IdentityClient.holds(null, 'staff'), false);
});

test('a refund button is printed for the accounts the route will honour', () => {
  const { Charge } = require('../src/models/Charge');
  const { CheckoutController } = require('../src/controllers/CheckoutController');
  // CONTRACTS §5 says paid → refunded, and the button exists only because that edge does. Assert it rather than
  // skipping the gate when it is missing: a silent `return` here would pin nothing.
  assert.equal(Charge.machine.allows('paid', 'refunded'), true, 'the state walk the refund button depends on');
  const paid = { can_pay: false, status: 'paid' };
  assert.deepEqual(CheckoutController.outcomesFor({ role: 'admin' }, paid), ['refund']);
  assert.deepEqual(CheckoutController.outcomesFor({ role: 'manager', capabilities: ['ops', 'staff'] }, paid), ['refund'],
    'a reviewer granted the staff token is staff here, whatever the mirror says');
  assert.deepEqual(CheckoutController.outcomesFor({ role: 'landlord', can_host: true }, paid), [],
    'a host may pay their own money, not refund somebody else’s');
  assert.deepEqual(CheckoutController.outcomesFor(null, paid), []);
});

test('the ledger a member is shown follows their grants, not the label', () => {
  // The mirror still says `seeker` for a member approved to host after sign-up (§3): they are owed rent.
  assert.equal(BillingService.roleLens({ role: 'seeker', can_host: true, capabilities: ['host'] }).show_rent, true);
  assert.equal(BillingService.roleLens({ role: 'seeker', can_host: true, capabilities: ['host'] }).rent_as, 'collected');

  // Host and provider at once is the multi-role case §1 is about: neither desk answers for the other, so the
  // landlord's framing carries the payout rail too instead of choosing one.
  const both = BillingService.roleLens({ role: 'provider', can_host: true, can_provider: true, capabilities: ['provider', 'host'] });
  assert.equal(both.show_payouts, true, 'their earnings');
  assert.equal(both.rent_as, 'collected', 'and their rent, on the same page');

  // Revoked host, stale word: the protected view goes with the grant (§4 asks for exactly this).
  const revoked = BillingService.roleLens({ role: 'landlord', can_host: false, capabilities: [] });
  assert.equal(revoked.show_rent, false);
  assert.equal(revoked.rent_as, null);

  // A plain account is unchanged, and so is an unrecognised word: no rent, no payouts, no plans.
  assert.equal(BillingService.roleLens({ role: 'seeker', capabilities: [] }).show_payouts, false);
  assert.equal(BillingService.roleLens({ role: 'no_such_role' }).show_rent, false);
  assert.equal(BillingService.roleLens(null).show_rent, false, 'a caller with nobody signed in gets the plain view');
});

test('a landlord plan is bought by the host desk or by staff, not by a role word', async () => {
  const svc = new SubscriptionService({
    db: {}, config: {}, logger: quiet, subscriptions: {}, plans: {}, ledger: {}, charges: {},
  });
  const wanted = { plan_code: 'landlord_plus' };
  await assert.rejects(
    () => svc.change({ id: 9, role: 'landlord', can_host: false, capabilities: [] }, wanted),
    (err) => err.status === 403 && /landlord accounts/i.test(err.message),
    'the withdrawal removes the purchase with it, even though the row still reads landlord',
  );
  // The other two cases would need the plan and charge rails, which this file has none of: what is pinned here is
  // that the gate itself no longer consults `role` — asserted directly against the source, since it is the rule.
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'SubscriptionService.js'), 'utf8');
  assert.match(src, /if \(!IdentityClient\.holds\(user, 'host', 'staff', 'admin'\)\)/);
});

test('an audit actor is prefixed by the grant that makes them staff', () => {
  assert.equal(ChargeService.actorOf({ id: 7, role: 'staff' }), 'staff:7');
  assert.equal(ChargeService.actorOf({ id: 7, role: 'manager', capabilities: ['ops', 'admin'] }), 'staff:7',
    'an administrator whose row still reads manager is recorded as the staff action they performed');
  assert.equal(ChargeService.actorOf({ id: 7, role: 'admin', capabilities: [] }), 'staff:7',
    'the word is the grant for staff/admin — there is no column to withdraw, as the fold documents');
  assert.equal(SubscriptionService.actorOf({ id: 7, role: 'landlord', can_host: true }), 'user:7',
    'a host paying their own plan is a member, not platform staff');
  assert.equal(SubscriptionService.actorOf(null), 'system');
  assert.equal(SubscriptionService.actorOf('scheduler'), 'scheduler');
});
