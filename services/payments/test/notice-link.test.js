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
  await client.paymentNotice({ recipientUserId: 9, title: 'Plan payment failed', body: 'Past due.', link: '/' });
  assert.equal(sent[0].payload.link, 'http://pay.accofinder.localhost/');
});

test('a link that already names an origin is left alone', async () => {
  const { sent, client } = capture();
  await client.paymentNotice({ recipientUserId: 9, title: 'Refund processed', body: 'R 500,00.', link: 'https://example.test/receipts/3' });
  assert.equal(sent[0].payload.link, 'https://example.test/receipts/3');
  assert.equal(client.absoluteLink('/invoices/2'), 'http://pay.accofinder.localhost/invoices/2');
});
