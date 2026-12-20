'use strict';

/**
 * What a stored receipt is allowed to know about the person who paid.
 *
 * `charge.receipt.gateway` is a JSON column that keeps its row for the life of the ledger, so every
 * field copied into it is retained indefinitely — which makes the whitelist in
 * `PaystackAdapter.sanitise` a privacy decision rather than a formatting one. Paystack returns the
 * payer's `ip_address`, and this desk has no reader for it: nothing in the reconciliation, dispute or
 * refund path asks a question only an IP can answer, and Paystack holds their own copy for the
 * chargeback that would be the reason to look. So the value is dropped, and this test is the reason it
 * stays dropped when someone next tidies the list.
 *
 * The second case matters more than it looks. An address is also what release report F11 proved this
 * platform cannot get right on its own, so a receipt carrying `req.ip` would be worse than a privacy
 * finding — it would be a wrong fact, filed as evidence about a person.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { PaystackAdapter } = require('../src/gateways/PaystackAdapter');

/** A transaction response in the shape Paystack actually sends, address included. */
function transaction() {
  return {
    id: 9_876_543_210,
    domain: 'test',
    status: 'success',
    message: 'If you are aborted your browser, you can safely resume the transaction.',
    reference: 'CF-CHARGE-4471',
    amount: 450_000,
    currency: 'NGN',
    channel: 'card',
    ip_address: '197.234.1.17',
    paid_at: '2026-12-20T06:12:44.000Z',
    created_at: '2026-12-20T06:11:02.000Z',
    gateway: 'mastercard',
    authorization_url: 'https://checkout.paystack.com/abcdef',
    access_code: 'abcdef',
    metadata: { charge_id: 4471, kind: 'rent' },
    customer: {
      id: 5501,
      first_name: 'Thandi',
      last_name: 'Mokoena',
      email: 'thandi.qa@example.test',
      customer_code: 'CUS_5501',
      phone_number: '+27820000000',
    },
    authorization: {
      authorization_code: 'AUTH_abc123',
      last4: '4242',
      brand: 'mastercard',
      channel: 'card',
      transactor: 'account',
      pan: '5060101010101010',
      cvv: '007',
      exp_month: '11',
      exp_year: '2031',
    },
  };
}

test('the receipt keeps what reconciles a payment and drops the payer address', () => {
  const receipt = PaystackAdapter.sanitise(transaction());

  for (const key of ['reference', 'amount', 'currency', 'status', 'channel', 'paid_at', 'gateway']) {
    assert.ok(key in receipt, `${key} is what a receipt has to carry — reconciliation reads it`);
  }
  assert.equal(receipt.metadata.kind, 'rent', 'our own metadata round-trips, because it is the join back to the charge');
  assert.equal('ip_address' in receipt, false, 'the payer address is not copied, though the gateway sent it');

  const printed = JSON.stringify(receipt);
  assert.ok(!printed.includes('197.234.1.17'), 'and it does not reappear anywhere in the stored document');
});

test('the address removal did not loosen the card rule', () => {
  const receipt = PaystackAdapter.sanitise(transaction());
  const printed = JSON.stringify(receipt);

  assert.equal(receipt.authorization.authorization_code, 'AUTH_abc123',
    'the saved-card handle is kept on purpose — a mandate cannot be re-run without it');
  assert.equal(receipt.authorization.last4, '4242', 'and the last four, which is what a member recognises');
  for (const key of ['pan', 'cvv', 'exp_month', 'exp_year', 'bin', 'account_name']) {
    assert.equal(key in receipt.authorization, false, `${key} is not copied out of the authorization block`);
  }
  for (const secret of ['5060101010101010', '007', '2031']) {
    assert.ok(!printed.includes(secret), `no card value survives as a substring either — ${secret}`);
  }
  assert.ok(!('phone_number' in receipt.customer), 'the customer block is a name and an email, not the profile Paystack holds');
});

test('a transaction without an address sanitises the same, so the field is absent rather than blank', () => {
  const data = transaction();
  delete data.ip_address;
  const receipt = PaystackAdapter.sanitise(data);

  assert.equal('ip_address' in receipt, false, 'nothing invents an empty key, which would read as "no address" in a query');
  assert.equal(receipt.reference, 'CF-CHARGE-4471', 'while the rest of the receipt is unaffected by what was dropped');
});
