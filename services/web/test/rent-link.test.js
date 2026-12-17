'use strict';

/**
 * The guest's way to their own money (docs/rent-payments-brief.md §7).
 *
 * A lease is raised the moment a host accepts an application, and everything the guest then owes
 * lives on services/payments — not on www. So www's whole job here is to hand over a link that
 * actually arrives, and that link crosses three files that each spell the origin their own way:
 *
 *   Config reads the key → UrlBuilder puts it on the nav mount as `data-pay-url`
 *   → the browser camelcases that into `dataset.payUrl` → shared/ui/navbar.js derives the origin
 *   key `pay` from it → the `{pay}/` entry in its seeker row resolves.
 *
 * Four spelling steps, and a break in any one of them produces the same harmless-looking result: a
 * page that renders fine and links nowhere. That is why the third test below feeds the *rendered*
 * nav partial into the *real* navbar script through a fake DOM instead of restating either half —
 * it is the pairing, not the two files, that a test has to vouch for.
 *
 * No Postgres and no HTTP anywhere here, in keeping with this service's tests: the money itself is
 * proved against a live payments process by `services/portal/scripts/check-host-rent.js`.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Config = require('../src/core/Config');
const UrlBuilder = require('../src/core/UrlBuilder');
const Template = require('../src/core/Template');
const Application = require('../src/models/Application');

const PAY_ORIGIN = 'http://pay.accofinder.test';

const config = new Config({
  CF_ENV: 'development',
  CF_PUBLIC_URL: 'http://accofinder.test',
  CF_PORTAL: 'http://portal.accofinder.test',
  CF_PAY_URL: PAY_ORIGIN,
  CF_NOTIFY_PUBLIC: 'http://notify.accofinder.test',
});
const urls = new UrlBuilder({ config });
const template = new Template({ viewsDir: path.join(__dirname, '..', 'views') });
const render = (view, locals) => template.renderView(view, Template.locals(locals));

/* ---- the key an operator sets --------------------------------------------------------------- */

test('the billing origin is read from the one name the platform uses', () => {
  assert.equal(config.paymentsUrl, PAY_ORIGIN);
  assert.equal(urls.payUrl, PAY_ORIGIN, 'views reach it through UrlBuilder, which is where the nav gets it');
});

/**
 * The rename is the deploy risk, not the link: this service read `CF_PAYMENTS` first, and an App
 * Setting somebody already saved under that name has to keep working until an operator changes it.
 * A silently-ignored old key is the failure mode — the page still renders, and now points at
 * pay.accofinder.test, which is a dev origin that exists on nobody's network.
 */
test('the older spelling still answers, and the new one wins when both are set', () => {
  const legacy = new Config({ CF_PAYMENTS: 'http://old-name.test' });
  assert.equal(legacy.paymentsUrl, 'http://old-name.test');

  const both = new Config({ CF_PAY_URL: PAY_ORIGIN, CF_PAYMENTS: 'http://old-name.test' });
  assert.equal(both.paymentsUrl, PAY_ORIGIN, 'CF_PAY_URL is what docs/deploy-azure.md tells an operator to set');

  const neither = new Config({});
  assert.equal(neither.paymentsUrl, 'http://pay.accofinder.test', 'unset falls back to the dev origin, as every other peer does');
});

/* ---- the row a guest clicks on: an approved application -------------------------------------- */

const application = (id, status) => Application.fromRow({
  id, listing_id: 9, applicant_id: 7, status,
  message: 'I work two streets away and would like the place.',
  move_in_date: '2026-11-01', occupants: 2, monthly_income: '18000.00',
  created_at: '2026-10-01T09:00:00Z',
}, { listing: { id: 9, title: 'Bright flat in Woodstock', city: 'Cape Town', rent_zar: '6500.00', period: 'month', status: 'live' } });

const moneyHref = (html) => [...html.matchAll(/href="([^"]*)"[^>]*>Rent &amp; payments/g)];

test('an approved row offers the money page, and a pending one does not', async () => {
  const html = await render('applications', {
    urls, user: { id: 7, role: 'seeker' },
    applications: [application(41, 'pending'), application(42, 'accepted')],
  });

  const links = moneyHref(html);
  assert.equal(links.length, 1, 'one money link, on the row that has money behind it');
  assert.equal(links[0][1], `${PAY_ORIGIN}/`, 'absolute, because the page is not on the billing host');

  const acceptedRow = html.slice(html.indexOf('data-application-id="42"'));
  assert.ok(acceptedRow.includes('Rent &amp; payments'), 'it sits on the approved row, beside Message and Track');
  const pendingRow = html.slice(html.indexOf('data-application-id="41"'), html.indexOf('data-application-id="42"'));
  assert.ok(!pendingRow.includes('Rent &amp; payments'),
    'a pending application has no lease yet, so a money link on it would be a promise nobody kept');
});

/* ---- the same link on the account page ------------------------------------------------------- */

test('the account page hands an approved guest the same link', async () => {
  const locals = {
    urls, user: { id: 7, role: 'seeker' },
    profile: {
      initials: 'DN', fullName: 'Demo Nkosi', roleLabel: 'A tenant', id: 7, isVerified: true,
      email: 'demo@example.test', phoneLabel: '—', joinedLabel: '2026-01-04', lastLoginLabel: 'Today',
    },
    tenant: null, sections: [], refereeRows: [], refereeFields: [],
    identityEditable: false, editable: false, values: {}, errors: {}, searchQuery: '',
    applications: [application(42, 'accepted')],
  };
  const html = await render('profile', locals);
  assert.equal(moneyHref(html).length, 1, 'the history row carries it once');
  assert.equal(moneyHref(html)[0][1], `${PAY_ORIGIN}/`, 'the same absolute origin the applications row uses');

  const pending = await render('profile', { ...locals, applications: [application(43, 'pending')] });
  assert.equal(moneyHref(pending).length, 0, 'and says nothing about rent before there is a stay');
});

/* ---- the nav mount and the script that reads it ---------------------------------------------- */

const NAVBAR = path.join(__dirname, '..', '..', '..', 'shared', 'ui', 'navbar.js');

/**
 * The browser's own translation, applied to the HTML web renders: `data-pay-url` becomes
 * `dataset.payUrl`. Doing it here rather than writing `{ payUrl: … }` by hand is the point — an
 * attribute renamed on one side only breaks when the two spellings are compared, and this is the
 * comparison.
 */
function datasetFrom(html) {
  const tag = /<div id="cf-nav"[^>]*>/.exec(html);
  assert.ok(tag, `the nav mount is on the page, got: ${html.slice(0, 200)}`);
  const dataset = {};
  for (const [, name, value] of tag[0].matchAll(/data-([a-z0-9-]+)="([^"]*)"/g)) {
    dataset[name.replace(/-([a-z0-9])/g, (_, c) => c.toUpperCase())] = value;
  }
  return dataset;
}

/**
 * Runs the real shared script against a mount built from that dataset and returns the bar it
 * painted. The script only needs enough DOM to reach its synchronous `render()`; the session read
 * it fires afterwards answers 401, which is the path a page takes when the member is anonymous, and
 * it must not be the thing that changes the links.
 */
function paintBar(dataset) {
  const mount = {
    dataset, className: '', innerHTML: '',
    querySelector: () => null, querySelectorAll: () => [], appendChild: () => {},
    addEventListener: () => {},
  };
  const document = {
    getElementById: (id) => (id === 'cf-nav' ? mount : null),
    querySelector: () => null, querySelectorAll: () => [],
    createElement: () => ({ className: '', textContent: '', classList: { add() {}, remove() {} }, appendChild() {}, remove() {} }),
    addEventListener: () => {}, body: { appendChild: () => {} },
  };
  const source = fs.readFileSync(NAVBAR, 'utf8');
  new Function('document', 'location', 'window', 'fetch', 'setInterval', 'setTimeout', 'clearTimeout', source)(
    document,
    { origin: 'http://accofinder.test', pathname: '/applications', href: 'http://accofinder.test/applications' },
    { setInterval: () => 0 },
    async () => ({ ok: false, status: 401, json: async () => ({}) }),
    () => 0, () => 0, () => {},
  );
  assert.ok(mount.innerHTML, 'the script painted a bar');
  return mount.innerHTML;
}

const pills = (bar) => [...bar.matchAll(/<a class="cf-nav-link[^"]*" href="([^"]*)"[^>]*>.*?<span>([^<]*)<\/span>/g)]
  .map(([, href, label]) => ({ href, label }));

test('the bar a guest is handed has Rent, and it goes to the billing host', async () => {
  const html = await render('partials/nav', { urls, user: { id: 7, role: 'seeker' } });
  const dataset = datasetFrom(html);
  assert.equal(dataset.payUrl, PAY_ORIGIN, 'web prints the origin under the name the script looks for');

  const found = pills(paintBar(dataset));
  const rent = found.filter((p) => p.label === 'Rent');
  assert.equal(rent.length, 1, 'one Rent pill');
  assert.equal(rent[0].href, `${PAY_ORIGIN}/`, 'resolved from the mount, not guessed from a subdomain');
  assert.deepEqual(found.map((p) => p.label), ['Home', 'Find', 'Community', 'Messages', 'Applications', 'Rent'],
    'and it does not displace the pills a guest already had');
});

/** The other half of the same guard: a link with no origin is dropped, never pointed at www itself. */
test('a bar with no billing origin printed has no Rent pill rather than a wrong one', async () => {
  const html = await render('partials/nav', { urls, user: { id: 7, role: 'seeker' } });
  const dataset = datasetFrom(html);
  delete dataset.payUrl;
  const found = pills(paintBar(dataset));
  assert.ok(!found.some((p) => p.label === 'Rent'), 'the pill is absent');
  assert.ok(!found.some((p) => p.href.includes('pay.accofinder')), 'and nothing points at the dev origin either');
});

/**
 * Rent belongs to every signed-in member and to no guest.
 *
 * This test used to read the other way, and it was correct then: web's table had one row per role, so the
 * seeker's money link was by construction not a landlord's. The bar is a base row plus one arm per grant
 * now (desk-model brief §1), because an account that was approved to host still browses and applies — a
 * row chosen by role would throw half of those members' pills away. So the surviving promise is the split
 * between `member` and `anon` (shared/ui/navbar.js:66-78), not between roles: a landlord, a provider and a
 * staff member each keep the billing page, and an anonymous visitor does not have one to keep.
 */
test('the pill is every member\'s, and no guest\'s', async () => {
  for (const role of ['seeker', 'landlord', 'provider', 'staff']) {
    const html = await render('partials/nav', { urls, user: { id: 7, role } });
    const found = pills(paintBar(datasetFrom(html)));
    assert.ok(found.some((p) => p.label === 'Rent'),
      `${role} is signed in, so the billing host is on their bar: ${found.map((p) => p.label).join(', ')}`);
  }

  const guest = pills(paintBar(datasetFrom(await render('partials/nav', { urls, user: null }))));
  assert.ok(!guest.some((p) => p.label === 'Rent'),
    `anonymous sees ${guest.map((p) => p.label).join(', ')} — a rent page for a stranger has nothing to show`);
});
