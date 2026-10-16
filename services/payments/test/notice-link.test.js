'use strict';

/**
 * A payment notice's link is a receipt on the billing site, so it has to leave payments
 * carrying that origin. Sent relative, the notification engine prefixes the apex website
 * in an email, and the website's own bell prefixes it in the navbar — and `/invoices/17`
 * is not a page there, so the member chasing a charge lands on a 404.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { NotifyClient } = require('../src/core/NotifyClient');

const config = {
  publicUrl: 'http://pay.accofinder.localhost',
  notifyUrl: 'http://127.0.0.1:3400',
  internalSecret: 'test-secret',
};

/** The engine's POST body, captured instead of sent. */
function capture() {
  const sent = [];
  const http = {
    post: async (path, payload) => { sent.push({ path, payload }); return { ok: true, status: 200, body: { notification_id: 44 } }; },
  };
  return { sent, client: new NotifyClient({ config, logger: null, http }) };
}

test('a relative notice link is sent with the billing origin on it', async () => {
  const { sent, client } = capture();
  await client.paymentNotice({
    recipientUserId: 9, kind: 'payment.holding.paid', title: 'Payment received',
    body: 'We have your payment of R 199,00.', link: '/invoices/17',
  });
  assert.equal(sent[0].path, '/api/notify');
  assert.equal(sent[0].payload.link, 'http://pay.accofinder.localhost/invoices/17');
});

test('the billing page itself is the destination for a notice with no path', async () => {
  const { sent, client } = capture();
  await client.paymentNotice({ recipientUserId: 9, kind: 'subscription.past_due', vars: { plan: 'Landlord Pro' }, link: '/' });
  assert.equal(sent[0].payload.link, 'http://pay.accofinder.localhost/');
});

test('a link that already names an origin is left alone', async () => {
  const { sent, client } = capture();
  await client.paymentNotice({ recipientUserId: 9, kind: 'payment.refunded', vars: { amount: 'R 500,00' }, link: 'https://example.test/receipts/3' });
  assert.equal(sent[0].payload.link, 'https://example.test/receipts/3');
  assert.equal(client.absoluteLink('/invoices/2'), 'http://pay.accofinder.localhost/invoices/2');
});

test('a notice with no copy of its own sends the kind and the facts, nothing else', async () => {
  // §53: payments names the event and hands over vars. A `title` or `body` key sent empty would be
  // ignored by the engine, and sent as a default it would win over the catalog every time — so the
  // keys are only present when a caller actually wrote the wording.
  const { sent, client } = capture();
  await client.paymentNotice({ recipientUserId: 9, kind: 'payment.received', vars: { amount: 'R 6 200,00', reference: '#17' } });
  assert.equal(Object.prototype.hasOwnProperty.call(sent[0].payload, 'title'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(sent[0].payload, 'body'), false);
  assert.deepEqual(sent[0].payload.vars, { amount: 'R 6 200,00', reference: '#17' });
  assert.deepEqual(sent[0].payload.channels, ['inapp', 'email', 'sms'], 'DeliveryPolicy decides, so all three are asked');
  assert.equal(sent[0].payload.owner_user_id, 9, 'a notice about somebody’s own money is metered to nobody (§52)');
});

test('a notice with no kind is refused before it reaches the engine', async () => {
  const { sent, client } = capture();
  const result = await client.paymentNotice({ recipientUserId: 9, vars: { amount: 'R 100,00' } });
  assert.equal(result.ok, false);
  assert.equal(result.problem, 'no notice kind');
  assert.deepEqual(sent, [], 'an uncatalogued notice would render as generic copy, so it does not go out at all');
});
