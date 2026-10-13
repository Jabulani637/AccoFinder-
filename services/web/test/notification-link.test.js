'use strict';

/**
 * The navbar bell only follows links to origins this site has a relationship with, so the
 * billing host has to be one of them: a payment notice that arrives naming
 * pay.accofinder.localhost is the correct destination, and rewriting it to the notification
 * centre would drop the member on a page that lists the row instead of the receipt.
 *
 * The second half is landlord P2: an `application.new` notice used to point at /applications, a
 * list. A landlord taps a notification about a person who has just applied to *this* unit, so it
 * now carries that application's id and opens L7 with the calendar line under it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const Config = require('../src/core/Config');
const NotificationService = require('../src/services/NotificationService');

const config = new Config({
  CF_ENV: 'development',
  CF_PUBLIC_URL: 'http://accofinder.test',
  CF_PORTAL: 'http://portal.accofinder.test',
  CF_PAYMENTS: 'http://pay.accofinder.test',
  CF_NOTIFY_PUBLIC: 'http://notify.accofinder.test',
});

test('the billing origin is a configured service the bell knows', () => {
  assert.equal(config.paymentsUrl, 'http://pay.accofinder.test');
});

test('a receipt link is followed exactly as the engine stored it', () => {
  const link = 'http://pay.accofinder.test/invoices/17';
  assert.equal(NotificationService.safeLink(link, config), link);
});

test('a website path still becomes a website link', () => {
  assert.equal(NotificationService.safeLink('/applications/12', config), 'http://accofinder.test/applications/12');
});

test('an origin nobody configured is not walked into', () => {
  assert.equal(
    NotificationService.safeLink('http://somewhere-else.test/invoices/17', config),
    'http://notify.accofinder.test/'
  );
});

/* ---- landlord P2: the notification a landlord taps on -------------------------------------- */

const ApplicationService = require('../src/services/ApplicationService');

/** The one thing this exercise is about: what link goes out when an application arrives. */
function recorder() {
  const sent = [];
  const service = new ApplicationService({
    applicationRepo: {},
    listingService: {},
    eventRepo: { record: async (type, actor, payload) => ({ type, actor, payload }) },
    notify: { send: async (notice) => { sent.push(notice); return { id: 1 }; } },
    config,
    logger: null,
  });
  return { service, sent };
}

test('a landlord is sent to the application, not to a list of them', async () => {
  const { service, sent } = recorder();
  await service.publishCreated({
    application: { id: 41, status: 'pending' },
    listing: { id: 9, title: 'Flat 3, Klipfontein Court', landlordId: 3 },
    user: { id: 5, fullName: 'Demo Nkosi' },
  });

  assert.equal(sent.length, 1, 'one notice, to the landlord');
  assert.equal(sent[0].recipient, 3);
  assert.equal(sent[0].kind, 'application.new');
  assert.equal(sent[0].link, 'http://portal.accofinder.test/applications/41',
    'L7 opens with the applicant in front of the landlord, calendar line and all');
  assert.equal(NotificationService.safeLink(sent[0].link, config), sent[0].link,
    'the portal is an origin the bell is willing to follow');
  assert.deepEqual(sent[0].vars, { applicant_name: 'Demo Nkosi', listing_title: 'Flat 3, Klipfontein Court' },
    'Templates.js copy is unchanged, and no contact detail travels in a notification');
});

test('a landlord with no id on the listing gets no notice, and the event is still recorded', async () => {
  const { service, sent } = recorder();
  const event = await service.publishCreated({
    application: { id: 42, status: 'pending' },
    listing: { id: 9, title: 'Unclaimed unit', landlordId: null },
    user: { id: 5, fullName: 'Demo Nkosi' },
  });
  assert.deepEqual(sent, [], 'there is nobody to tell');
  assert.equal(event.payload.application_id, 42, 'the platform event is the audit trail either way');
});
