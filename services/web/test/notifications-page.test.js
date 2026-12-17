'use strict';

/**
 * Hi-fi 14 — the notification page, and the one rule it is built on: the page may only show
 * what the notification engine can actually produce.
 *
 * `services/notify/src/models/Templates.js` is the whole catalogue of kinds the engine can render,
 * and `notify.notification` holds a recipient, a kind, a title, a body and a link — no dismissed
 * flag, no deleted column, no per-row control of any kind. So the page's bands are derived from
 * those slugs (`NotificationService.GROUPS`), the mock's per-row dismiss is not built because
 * there is no route that would answer it, and four of the mock's rows are absent because no
 * service on this platform could ever have sent them: a community reply (there is no posts table),
 * a saved-search match (no saved-search table), a confirmed viewing (no application column for
 * one), and a reference number nobody issued.
 *
 * The feed also comes from the same call the bell makes, so the unread count on this page and the
 * badge over the bell cannot disagree — that is the pair the last test below pins.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const Config = require('../src/core/Config');
const UrlBuilder = require('../src/core/UrlBuilder');
const Template = require('../src/core/Template');
const NotificationService = require('../src/services/NotificationService');

const config = new Config({
  CF_ENV: 'development',
  CF_PUBLIC_URL: 'http://accofinder.test',
  CF_PAY_URL: 'http://pay.accofinder.test',
  CF_NOTIFY_PUBLIC: 'http://notify.accofinder.test',
});

const template = new Template({ viewsDir: path.join(__dirname, '..', 'views') });
const render = (locals) => template.renderView('notifications', Template.locals(locals));

/** An engine row, spelled the way InboxService.shape() hands it out. */
const row = (id, kind, over = {}) => ({
  id, kind, icon: 'i-bell', title: `Notice ${id}`, body: `Body of notice ${id}`,
  link: '/applications', ago_text: '2 hours ago', created_at: '2026-10-25T08:00:00Z',
  unread: false, ...over,
});

const service = (rows, unread = 0) => new NotificationService({
  config,
  logger: null,
  notify: { inbox: async () => ({ ok: true, items: rows, unread }), markRead: async () => ({ ok: true, updated: 0, unread }) },
});

/* ---- the bands ----------------------------------------------------------------------------- */

test('every band is a family of kinds the catalogue holds', () => {
  const slugs = NotificationService.GROUPS.map((g) => g.slug);
  assert.deepEqual(slugs, ['applications', 'offers', 'listings', 'questions', 'maintenance', 'messages', 'money', 'account']);
  assert.equal(NotificationService.groupOf('application.decision'), 'applications');
  assert.equal(NotificationService.groupOf('question.reply'), 'questions');
  assert.equal(NotificationService.groupOf('offer.collect_closed'), 'offers');
  assert.equal(NotificationService.groupOf('listing.status'), 'listings');
  assert.equal(NotificationService.groupOf('job.assigned'), 'maintenance');
  assert.equal(NotificationService.groupOf('request.approved'), 'maintenance');
  assert.equal(NotificationService.groupOf('message.new'), 'messages');
  assert.equal(NotificationService.groupOf('collection.failed'), 'money');
  assert.equal(NotificationService.groupOf('mandate.granted'), 'money');
  assert.equal(NotificationService.groupOf('provider.verified'), 'account');
});

test('a kind nobody catalogued still has a band', () => {
  // Notify lets a calling service send its own slug (Templates.premiumFor), so an unknown kind is
  // a real row on a real account. It goes to the catch-all rather than off the page.
  assert.equal(NotificationService.groupOf('tenant.moved_in'), 'account');
  assert.equal(NotificationService.groupOf(''), 'account');
});

test('the page asks for the whole feed in one call, and bands what comes back', async () => {
  let asked = 0;
  const svc = new NotificationService({
    config,
    logger: null,
    notify: {
      inbox: async (user, opts) => { asked = opts.limit; return { ok: true, user, items: [
        row(5, 'message.new'), row(4, 'application.new'), row(3, 'bill.issued', { unread: true }),
        row(2, 'offer.accepted'), row(1, 'listing.status'),
      ], unread: 1 }; },
      markRead: async () => ({ ok: true, updated: 0, unread: 1 }),
    },
  });
  const feed = await svc.page({ id: 7 });
  assert.equal(asked, 50, 'the engine\'s internal route caps at 50 and the page takes the whole window');
  assert.deepEqual(feed.groups.map((g) => g.slug), ['applications', 'offers', 'listings', 'messages', 'money'],
    'band order is the table\'s, and only the bands with a row in them appear');
  assert.deepEqual(feed.groups.map((g) => g.count), [1, 1, 1, 1, 1]);
  assert.deepEqual(feed.items.map((i) => i.id), [5, 4, 3, 2, 1], 'newest first inside the feed');
  assert.equal(feed.unread, 1);
  assert.equal(feed.unreadOnPage, 1);
  assert.equal(feed.truncated, false);
});

test('a band filter reads the same rows, not a second query', async () => {
  const svc = service([row(9, 'application.new'), row(8, 'offer.received', { unread: true }), row(7, 'application.decision')], 1);
  const feed = await svc.page({ id: 7 }, { group: 'applications' });
  assert.equal(feed.active, 'applications');
  assert.deepEqual(feed.items.map((i) => i.id), [9, 7]);
  assert.equal(feed.total, 3, 'the other bands are still counted, so the chips stay on the page');
  assert.equal(feed.unreadOnPage, 0, 'the unread offer is not in this band');
  assert.equal(feed.unread, 1, 'and the engine still says one row is unread overall');
});

test('a filter that matches nothing on the page falls back to everything', async () => {
  const svc = service([row(9, 'application.new')]);
  const feed = await svc.page({ id: 7 }, { group: 'money' });
  assert.equal(feed.active, '', 'an absent band is not a page of nothing');
  assert.equal(feed.items.length, 1);
});

test('a full window is admitted rather than presented as the whole story', async () => {
  const svc = service(Array.from({ length: 50 }, (_, i) => row(i + 1, 'application.new')));
  const feed = await svc.page({ id: 7 });
  assert.equal(feed.truncated, true);
});

test('an engine that will not answer empties the page and says so', async () => {
  const svc = new NotificationService({ config, logger: null, notify: { inbox: async () => ({ ok: false, problem: 'notify down' }) } });
  const feed = await svc.page({ id: 7 });
  assert.equal(feed.problem, 'notify down');
  assert.deepEqual(feed.groups, []);
  assert.equal(feed.items.length, 0);
});

test('a signed-out visitor gets an empty feed, not a crash', async () => {
  const feed = await service([row(1, 'application.new')]).page(null);
  assert.equal(feed.items.length, 0);
  assert.equal(feed.problem, null);
});

/* ---- the page ------------------------------------------------------------------------------ */

const feedOf = async (rows, unread = 0, group = '') => {
  const feed = await service(rows, unread).page({ id: 7 }, { group });
  return feed;
};

test('a band is drawn only when it has a row, and its label is the house word for it', async () => {
  const html = await render({ feed: await feedOf([row(4, 'application.new'), row(3, 'bill.issued')]) });
  assert.match(html, /<h2 class="cf-notif-group">Application updates<\/h2>/);
  assert.match(html, /<h2 class="cf-notif-group">Payments<\/h2>/);
  assert.equal(html.includes('>Offers<'), false, 'no empty band is offered');
  assert.equal((html.match(/class="cf-notif-row/g) || []).length, 2);
});

test('a row with nothing unread is not tinted, and an unread one is', async () => {
  const html = await render({ feed: await feedOf([row(4, 'offer.received', { unread: true }), row(3, 'offer.rejected')], 1) });
  assert.match(html, /class="cf-notif-row is-unread"/);
  assert.ok(html.includes('class="cf-notif-row" href'), 'the read row keeps the plain row');
  assert.match(html, /<span class="cf-notif-ago">2 hours ago<\/span>/);
});

test('the dismiss the mock draws is not built', async () => {
  const html = await render({ feed: await feedOf([row(4, 'payment.received')]) });
  assert.equal(html.includes('dismiss'), false);
  assert.equal(html.includes('×'), false, 'no cross control on any row');
  assert.equal(html.includes('/notifications/delete'), false, 'and no form pointing at a route the engine has no');
});

test('the page prints no row the platform could not have sent', async () => {
  const html = await render({
    feed: await feedOf([row(4, 'application.new'), row(3, 'bill.issued'), row(2, 'message.new'), row(1, 'listing.status')]),
  });
  for (const invented of ['saved search', 'Rondebosch', 'replied to your comment', 'Viewing confirmed', 'ACC-OBS']) {
    assert.equal(html.includes(invented), false, `no ${invented} row: nothing on this platform produces one`);
  }
});

test('the header writes the mark-read form over the unread rows only', async () => {
  const feed = await feedOf([row(4, 'bill.issued', { unread: true }), row(3, 'offer.received', { unread: true }), row(2, 'application.new')], 2);
  const html = await render({ feed });
  const form = /<form method="post" action="\/notifications\/read"[\s\S]*?<\/form>/.exec(html)[0];
  const ids = [...form.matchAll(/name="ids" value="(\d+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids, ['4', '3'], 'the two unread rows, and the read one is not offered for marking');
  assert.match(form, /Mark all read/, 'these are every unread row the engine counts, so the words are honest');
});

test('when the page holds only some of the unread rows it says so', async () => {
  const feed = await feedOf([row(9, 'application.new', { unread: true })], 6);
  const html = await render({ feed });
  assert.match(html, /Mark these read/);
  assert.equal(html.includes('Mark all read'), false, 'six unread elsewhere are not marked by a click here');
});

test('the band filter survives the mark-read round trip', async () => {
  const feed = await feedOf([row(9, 'application.new', { unread: true }), row(8, 'bill.issued')], 1, 'applications');
  const html = await render({ feed });
  assert.match(html, /name="group" value="applications"/);
  assert.ok(html.includes('<a class="cf-chip selected" href="/notifications?group=applications"'),
    'the filtered chip is the dark selected one, and the link still carries the band');
  const form = /<form method="post" action="\/notifications\/read"[\s\S]*?<\/form>/.exec(html)[0];
  assert.deepEqual([...form.matchAll(/name="ids" value="(\d+)"/g)].map((m) => m[1]), ['9'],
    'the read row in the other band is not offered for marking');
});

test('one band is not offered as a filter', async () => {
  const html = await render({ feed: await feedOf([row(4, 'application.new')]) });
  assert.equal(html.includes('cf-notifs-filter'), false, 'a filter with nothing to filter out is noise');
  assert.equal(html.includes('>All<'), false);
});

test('an empty account is told how to get something here', async () => {
  const html = await render({ feed: await feedOf([]) });
  assert.match(html, /<h1>Notifications<\/h1>/);
  assert.match(html, /Nothing here yet/);
  assert.equal(html.includes('/notifications/read'), false, 'nothing to mark');
});

test('a broken engine is reported instead of looking like an empty mailbox', async () => {
  const svc = new NotificationService({ config, logger: null, notify: { inbox: async () => ({ ok: false, problem: 'down' }) } });
  const html = await render({ feed: await svc.page({ id: 7 }) });
  assert.match(html, /Your notifications are unavailable/);
  assert.equal(html.includes('Nothing here yet'), false);
});

test('the page links a row where the bell would have, and nowhere else', async () => {
  const feed = await feedOf([row(4, 'bill.issued', { link: 'http://pay.accofinder.test/invoices/17' })]);
  const html = await render({ feed });
  assert.match(html, /<a class="cf-notif-row[^"]*" href="http:\/\/pay\.accofinder\.test\/invoices\/17"/);
});

/* ---- the bell's way in ---------------------------------------------------------------------- */

/** The browser's own attribute-to-camelCase translation, the way rent-link.test.js does it. */
function datasetOf(html) {
  const tag = /<div id="cf-nav"[^>]*>/.exec(html);
  const dataset = {};
  for (const [, name, value] of tag[0].matchAll(/data-([a-z0-9-]+)="([^"]*)"/g)) {
    dataset[name.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())] = value;
  }
  return dataset;
}

test('web hands the bell the page so its head can offer it', async () => {
  const html = await template.renderView('partials/nav', Template.locals({
    urls: new UrlBuilder({ config }), user: { id: 7, role: 'seeker' },
  }));
  assert.equal(datasetOf(html).notificationsPage, '/notifications',
    'the mount spells it the way shared/ui/navbar.js reads it');
});
